/**
 * Built-in CPU reranker for the zero-key Tier A path, plus an optional local
 * ONNX cross-encoder that upgrades the same `Reranker` contract.
 *
 * `CpuCrossFeatureReranker` is pure TypeScript: no network, no model download,
 * no native dependency. It scores genuine query↔document interactions that a
 * single BM25 or RRF arm cannot see — IDF-weighted title/body coverage,
 * ordered bigram/ phrase matches, minimal-span proximity across all query
 * terms, and an answer-bearing prose-quality gate that demotes captions,
 * headers and symbol soup. Long documents (over 2,500 chars) are additionally
 * scored on their best local ~1,500-char window, so a tight answer buried in a
 * long transcript is not diluted by unrelated turns.
 *
 * `OnnxLocalReranker` dynamically imports `@huggingface/transformers` on first
 * use (never a mandatory dependency). Missing installs either fall back to the
 * CPU reranker (`fallbackToCpu`, default `true`) or throw one actionable
 * message. `pipelineFactory` and `loadModule` are injectable so tests run
 * hermetic with zero downloads.
 */

import type { RerankResult, Reranker } from "./reranker.ts";
import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";

const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;
/** Title (heading/first-line) term frequency is weighted 1.6x body matches. */
const TITLE_WEIGHT = 1.6;
/** BM25F-style saturation constant; stops repeated terms from running away. */
const TF_SATURATION = 1.2;
/** Prefix hits count less than an exact stem hit. */
const PREFIX_MATCH_WEIGHT = 0.6;

/**
 * Documents longer than this are also scored on their best local window
 * (multi-session transcripts and long notes), instead of letting phrase and
 * proximity evidence dilute across thousands of chars of unrelated turns.
 */
const LONG_DOCUMENT_CHARS = 2_500;
/** Sliding-window size in tokens (~1,500 chars of prose). */
const WINDOW_TOKENS = 240;
/** Default window stride in tokens (~750 chars). */
const WINDOW_STRIDE_TOKENS = 120;
/** Hard cap on windows per long document; the stride grows to stay under it. */
const MAX_WINDOWS = 24;
/**
 * A window's title context counts at half the document title weight: headings
 * help a local window without letting a title alone fake a body match.
 */
const WINDOW_TITLE_WEIGHT = 0.5 * TITLE_WEIGHT;
/** Blend of the best local window score with the whole-document score. */
const WINDOW_BLEND = 0.85;

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

const NON_ASCII_PATTERN = /[^\x00-\x7F]/u;

function tokenize(text: string): string[] {
  const tokens: string[] = [];
  tokenizeInto(text, tokens);
  return tokens;
}

/** Append the normalized tokens of `text` to `out` (one pass, no join copies). */
function tokenizeInto(text: string, out: string[]): void {
  const normalized = NON_ASCII_PATTERN.test(text)
    ? text.normalize("NFKC").toLowerCase()
    : text.toLowerCase();
  const matches = normalized.match(TOKEN_PATTERN);
  if (!matches) return;
  for (const match of matches) out.push(match);
}

/**
 * Bounded memo over {@link retrievalStem}.
 *
 * Documents repeat vocabulary heavily (Zipf), so the same few thousand tokens
 * are stemmed over and over across analysis, scoring and window scanning. The
 * stemmer is a pure function, so caching keeps results bit-identical while
 * making long-document reranking several times faster.
 */
const STEM_CACHE_LIMIT = 50_000;
const stemCache = new Map<string, string>();

function stem(token: string): string {
  const cached = stemCache.get(token);
  if (cached !== undefined) return cached;
  const value = retrievalStem(token);
  if (stemCache.size >= STEM_CACHE_LIMIT) stemCache.clear();
  stemCache.set(token, value);
  return value;
}

const LETTER_PATTERN = /\p{L}/gu;

function countLetters(text: string): number {
  if (NON_ASCII_PATTERN.test(text)) return text.match(LETTER_PATTERN)?.length ?? 0;
  // ASCII fast path: `\p{L}` is exactly A-Z/a-z here, counted without a match array.
  let letters = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) letters += 1;
  }
  return letters;
}

/**
 * Answer-bearing prose quality in `[0, 1]`.
 *
 * Rewards substantive sentences (saturating at 120 chars) with a healthy
 * letter ratio and a balanced multi-word sentence shape. Stub captions and
 * one-line headers under 80 chars are capped, and symbol soup
 * (letter ratio < 0.35) collapses to near zero.
 */
function proseQuality(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) return 0;
  const letterRatio = countLetters(trimmed) / trimmed.length;
  if (letterRatio < 0.35) return clamp01((letterRatio - 0.05) * 0.5);

  const lengthScore = Math.min(1, trimmed.length / 120);
  const lettersScore = clamp01((letterRatio - 0.35) / 0.45);
  const segments = trimmed.split(/[.!?]+/u);
  let sentenceCount = 0;
  for (const segment of segments) {
    if (segment.trim().length > 0) sentenceCount += 1;
  }
  const words = trimmed.split(/\s+/u).length;
  const averageSentenceWords = sentenceCount > 0 ? words / sentenceCount : words;
  const sentenceScore = clamp01((averageSentenceWords - 4) / 12);

  let quality = 0.6 * lengthScore + 0.3 * lettersScore + 0.1 * sentenceScore;
  if (trimmed.length < 80) quality *= 0.55;
  return clamp01(quality);
}

interface AnalyzedDocument {
  titleCounts: Map<string, number>;
  bodyCounts: Map<string, number>;
  /** Title + body tokens in reading order; window scanning slices these. */
  allTokens: string[];
  /** {@link allTokens} stems, computed once so window scoring never re-stems. */
  allStems: string[];
  quality: number;
}

/** Stem every token once and build its frequency map in the same pass. */
function stemAndCount(tokens: string[]): { stems: string[]; counts: Map<string, number> } {
  const stems: string[] = new Array<string>(tokens.length);
  const counts = new Map<string, number>();
  for (let index = 0; index < tokens.length; index += 1) {
    const stemmed = stem(tokens[index] ?? "");
    stems[index] = stemmed;
    counts.set(stemmed, (counts.get(stemmed) ?? 0) + 1);
  }
  return { stems, counts };
}

/**
 * Split a document into a title region (first non-empty line + markdown
 * headings) and a body region, then pre-compute everything the scorers need.
 * Tokens are normalized, stemmed and counted in a single pass per region.
 */
function analyzeDocument(text: string): AnalyzedDocument {
  const lines = text.split(/\r?\n/u);
  const titleLines: string[] = [];
  const bodyLines: string[] = [];
  let titleStarted = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const isHeading = /^#{1,6}\s+\S/u.test(trimmed);
    if (!titleStarted) {
      titleLines.push(line);
      titleStarted = true;
      continue;
    }
    if (isHeading) titleLines.push(line);
    else bodyLines.push(line);
  }

  const titleTokens: string[] = [];
  for (const line of titleLines) tokenizeInto(line, titleTokens);
  const bodyTokens: string[] = [];
  for (const line of bodyLines) tokenizeInto(line, bodyTokens);
  const title = stemAndCount(titleTokens);
  const body = stemAndCount(bodyTokens);
  return {
    titleCounts: title.counts,
    bodyCounts: body.counts,
    allTokens: titleTokens.concat(bodyTokens),
    allStems: title.stems.concat(body.stems),
    quality: proseQuality(text),
  };
}

interface QueryTerm {
  stem: string;
}

function queryTerms(query: string): QueryTerm[] {
  const seen = new Set<string>();
  const terms: QueryTerm[] = [];
  for (const token of tokenize(query)) {
    if (isRetrievalStopword(token)) continue;
    const stemmed = stem(token);
    if (seen.has(stemmed)) continue;
    seen.add(stemmed);
    terms.push({ stem: stemmed });
  }
  return terms;
}

/** Term frequency in one region, with conservative prefix matching. */
function termFrequency(counts: Map<string, number>, stem: string): number {
  let frequency = counts.get(stem) ?? 0;
  if (stem.length >= 4) {
    for (const [documentStem, count] of counts) {
      if (documentStem === stem) continue;
      if (documentStem.startsWith(stem)) frequency += count * PREFIX_MATCH_WEIGHT;
    }
  }
  return frequency;
}

function inverseDocumentFrequency(documentCount: number, documentFrequency: number): number {
  return Math.log(1 + (documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5));
}

/**
 * IDF-weighted exact/prefix/stem coverage with length-saturated BM25F term
 * frequency, counting title matches at {@link TITLE_WEIGHT}.
 */
function coverageScore(
  terms: QueryTerm[],
  idf: Map<string, number>,
  documentCount: number,
  analysis: AnalyzedDocument,
): number {
  let weighted = 0;
  let total = 0;
  for (const term of terms) {
    const termIdf = idf.get(term.stem) ?? 0;
    total += termIdf;
    const frequency =
      TITLE_WEIGHT * termFrequency(analysis.titleCounts, term.stem) +
      termFrequency(analysis.bodyCounts, term.stem);
    if (frequency <= 0) continue;
    weighted += termIdf * (frequency / (frequency + TF_SATURATION));
  }
  if (total <= 0) return 0;
  return clamp01(weighted / total);
}

/**
 * Ordered bigram boost: consecutive query content tokens that appear adjacent
 * in the document score 1, and within three intervening words score 0.6.
 * Operates on pre-stemmed tokens so window scoring re-stems nothing.
 */
function phraseScoreStems(terms: QueryTerm[], stems: string[]): number {
  return phraseScoreRange(terms, stems, 0, stems.length);
}

/**
 * {@link phraseScoreStems} over the `[start, end)` slice of `stems`, so window
 * scoring can read the token stream in place instead of copying it.
 */
function phraseScoreRange(
  terms: QueryTerm[],
  stems: string[],
  start: number,
  end: number,
): number {
  if (terms.length < 2) return 0;
  let matched = 0;
  let bigrams = 0;
  for (let index = 0; index + 1 < terms.length; index += 1) {
    const first = terms[index];
    const second = terms[index + 1];
    if (!first || !second) continue;
    bigrams += 1;
    let best = 0;
    for (let position = start; position < end; position += 1) {
      if (stems[position] !== first.stem) continue;
      const limit = Math.min(end, position + 6);
      for (let next = position + 1; next < limit; next += 1) {
        if (stems[next] !== second.stem) continue;
        const distance = next - position;
        if (distance === 1) best = 1;
        else if (distance <= 4) best = Math.max(best, 0.6);
        break;
      }
      if (best >= 1) break;
    }
    matched += best;
  }
  return bigrams === 0 ? 0 : clamp01(matched / bigrams);
}

/**
 * Minimal-span proximity: the inverse of the shortest token window that
 * covers *all* distinct query content terms present in the document. A tight
 * sentence answering the whole question beats scattered mentions 1,500 chars
 * apart. Operates on pre-stemmed tokens.
 */
function proximityScoreStems(terms: QueryTerm[], stems: string[]): number {
  return proximityScoreRange(terms, stems, 0, stems.length);
}

/** {@link proximityScoreStems} over the `[start, end)` slice of `stems`. */
function proximityScoreRange(
  terms: QueryTerm[],
  stems: string[],
  start: number,
  end: number,
): number {
  const termCount = terms.length;
  if (termCount === 0) return 0;
  const termIndexByStem = new Map<string, number>();
  for (let termIndex = 0; termIndex < termCount; termIndex += 1) {
    const term = terms[termIndex];
    if (term) termIndexByStem.set(term.stem, termIndex);
  }

  // Events are packed as `position * termCount + termIndex`, so a plain
  // numeric sort yields the exact (position, termIndex) order the sliding
  // window needs without allocating one object per occurrence.
  const events: number[] = [];
  const present = new Set<number>();
  for (let position = start; position < end; position += 1) {
    const termIndex = termIndexByStem.get(stems[position] ?? "");
    if (termIndex === undefined) continue;
    present.add(termIndex);
    events.push(position * termCount + termIndex);
  }
  if (present.size < 2) return 0;
  events.sort((a, b) => a - b);

  const need = present.size;
  const counts = new Array<number>(termCount).fill(0);
  let covered = 0;
  let left = 0;
  let best = Number.POSITIVE_INFINITY;
  for (let right = 0; right < events.length; right += 1) {
    const event = events[right];
    if (event === undefined) continue;
    const position = Math.floor(event / termCount);
    const termIndex = event - position * termCount;
    const seen = (counts[termIndex] ?? 0) + 1;
    counts[termIndex] = seen;
    if (seen === 1) covered += 1;
    while (covered === need) {
      const leftEvent = events[left];
      if (leftEvent === undefined) break;
      const startPosition = Math.floor(leftEvent / termCount);
      const startTermIndex = leftEvent - startPosition * termCount;
      const span = position - startPosition + 1;
      if (span < best) best = span;
      const remaining = (counts[startTermIndex] ?? 0) - 1;
      counts[startTermIndex] = remaining;
      if (remaining === 0) covered -= 1;
      left += 1;
    }
  }
  if (!Number.isFinite(best)) return 0;
  const slack = Math.max(0, best - need);
  return clamp01(1 / (1 + slack / 3));
}

function scoreDocument(
  terms: QueryTerm[],
  idf: Map<string, number>,
  documentCount: number,
  analysis: AnalyzedDocument,
): number {
  const coverage = coverageScore(terms, idf, documentCount, analysis);
  const phrase = phraseScoreStems(terms, analysis.allStems);
  const proximity = proximityScoreStems(terms, analysis.allStems);
  const qualityGate = 0.15 + 0.85 * analysis.quality;
  const lexical = 0.42 * coverage + 0.24 * phrase + 0.2 * proximity;
  return lexical * qualityGate + 0.12 * analysis.quality;
}

/**
 * Sliding-window start offsets over a long token stream.
 *
 * The default stride keeps ~750-char hops; when the document is so long that
 * this would exceed {@link MAX_WINDOWS} the stride grows proportionally and
 * the last window is aligned to the tail so a late-session answer is never
 * skipped. Deterministic and allocation-light.
 */
function windowStarts(tokenCount: number): number[] {
  const windowLength = Math.min(WINDOW_TOKENS, tokenCount);
  const span = tokenCount - windowLength;
  if (span <= 0) return [0];
  let stride = WINDOW_STRIDE_TOKENS;
  if (Math.floor(span / stride) + 1 > MAX_WINDOWS) {
    stride = Math.ceil(span / (MAX_WINDOWS - 1));
  }
  const starts: number[] = [];
  for (let start = 0; start <= span; start += stride) starts.push(start);
  const last = starts[starts.length - 1];
  if (last !== undefined && last < span) {
    if (starts.length < MAX_WINDOWS) starts.push(span);
    else starts[starts.length - 1] = span;
  }
  return starts;
}

/**
 * Coverage of one window: local body stem counts plus the document's title
 * counts at {@link WINDOW_TITLE_WEIGHT}. Same saturation and prefix rules as
 * {@link coverageScore} so window and full-document numbers stay comparable.
 */
function windowCoverageScore(
  terms: QueryTerm[],
  idf: Map<string, number>,
  windowStems: string[],
  start: number,
  end: number,
  titleCounts: Map<string, number>,
  exact: number[],
  prefix: number[],
): number {
  for (let termIndex = 0; termIndex < terms.length; termIndex += 1) {
    exact[termIndex] = 0;
    prefix[termIndex] = 0;
  }
  // One pass: count exact and (conservative) prefix hits per query term,
  // mirroring `termFrequency` without materialising a per-window count map.
  for (let position = start; position < end; position += 1) {
    const documentStem = windowStems[position] ?? "";
    for (let termIndex = 0; termIndex < terms.length; termIndex += 1) {
      const term = terms[termIndex];
      if (!term) continue;
      if (documentStem === term.stem) exact[termIndex] = (exact[termIndex] ?? 0) + 1;
      else if (term.stem.length >= 4 && documentStem.startsWith(term.stem)) {
        prefix[termIndex] = (prefix[termIndex] ?? 0) + 1;
      }
    }
  }
  let weighted = 0;
  let total = 0;
  for (let termIndex = 0; termIndex < terms.length; termIndex += 1) {
    const term = terms[termIndex];
    if (!term) continue;
    const termIdf = idf.get(term.stem) ?? 0;
    total += termIdf;
    const frequency =
      WINDOW_TITLE_WEIGHT * termFrequency(titleCounts, term.stem) +
      (exact[termIndex] ?? 0) +
      PREFIX_MATCH_WEIGHT * (prefix[termIndex] ?? 0);
    if (frequency <= 0) continue;
    weighted += termIdf * (frequency / (frequency + TF_SATURATION));
  }
  if (total <= 0) return 0;
  return clamp01(weighted / total);
}

/**
 * Best local window score for a long document.
 *
 * `allStems` is pre-computed once by the caller, so this performs zero
 * re-tokenization and zero re-stemming. A prefix-hit table skips windows with
 * no query stem in a single pass; windows with a single query-stem hit cannot
 * form a bigram or a multi-term span, so they skip phrase/proximity entirely.
 * Surviving windows are scored with the same weighted lexical mix used
 * document-wide, against the document quality gate.
 */
function bestLocalWindowScore(
  terms: QueryTerm[],
  idf: Map<string, number>,
  analysis: AnalyzedDocument,
  allStems: string[],
): number {
  const tokenCount = allStems.length;
  if (tokenCount === 0) return 0;

  const queryStems = new Set<string>();
  for (const term of terms) queryStems.add(term.stem);
  const hitPrefix = new Uint32Array(tokenCount + 1);
  for (let position = 0; position < tokenCount; position += 1) {
    const stem = allStems[position];
    const hit = stem !== undefined && queryStems.has(stem) ? 1 : 0;
    hitPrefix[position + 1] = (hitPrefix[position] ?? 0) + hit;
  }

  const windowLength = Math.min(WINDOW_TOKENS, tokenCount);
  const qualityGate = 0.15 + 0.85 * analysis.quality;
  const exact = new Array<number>(terms.length).fill(0);
  const prefix = new Array<number>(terms.length).fill(0);
  let best = 0;
  for (const start of windowStarts(tokenCount)) {
    const end = Math.min(tokenCount, start + windowLength);
    const hits = (hitPrefix[end] ?? 0) - (hitPrefix[start] ?? 0);
    if (hits === 0) continue;
    const coverage = windowCoverageScore(
      terms,
      idf,
      allStems,
      start,
      end,
      analysis.titleCounts,
      exact,
      prefix,
    );
    const phrase = hits > 1 ? phraseScoreRange(terms, allStems, start, end) : 0;
    const proximity = hits > 1 ? proximityScoreRange(terms, allStems, start, end) : 0;
    const lexical = 0.42 * coverage + 0.24 * phrase + 0.2 * proximity;
    const score = lexical * qualityGate + 0.12 * analysis.quality;
    if (score > best) best = score;
  }
  return best;
}

/**
 * Full document score for any length, plus best-local-window rescue for long
 * documents (multi-session transcripts and long notes) where the answer sits in
 * one tight passage surrounded by unrelated turns.
 *
 * Documents at or under {@link LONG_DOCUMENT_CHARS} keep the original score
 * exactly; longer ones take `max(fullScore, 0.85 * bestWindow + 0.15 * full)`.
 */
function scoreDocumentForText(
  terms: QueryTerm[],
  idf: Map<string, number>,
  documentCount: number,
  text: string,
  analysis: AnalyzedDocument,
): number {
  const fullScore = scoreDocument(terms, idf, documentCount, analysis);
  if (text.length <= LONG_DOCUMENT_CHARS || analysis.allStems.length <= WINDOW_TOKENS) {
    return fullScore;
  }
  const bestWindow = bestLocalWindowScore(terms, idf, analysis, analysis.allStems);
  if (bestWindow <= 0) return fullScore;
  return Math.max(fullScore, WINDOW_BLEND * bestWindow + (1 - WINDOW_BLEND) * fullScore);
}

/**
 * Zero-dependency CPU cross-feature reranker for Tier A.
 *
 * Deterministic, sub-5ms for a batch of 40 realistic short passages, and never
 * touches the network. Documents over 2,500 chars are additionally scored on
 * their best local ~1,500-char token window (zero re-tokenization), so a tight
 * answer late in a long multi-session transcript is not diluted by unrelated
 * turns. Results are sorted by `score DESC, index ASC`.
 */
export class CpuCrossFeatureReranker implements Reranker {
  readonly id = "rerank:cpu-cross-v1";
  readonly mode = "cpu" as const;

  async rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]> {
    if (documents.length === 0) return [];
    const terms = queryTerms(query);
    if (terms.length === 0) {
      return documents.map((_, index) => ({ index, score: 0 }));
    }

    const analyses = documents.map(analyzeDocument);
    const documentCount = documents.length;

    const documentFrequency = new Map<string, number>();
    for (const term of terms) {
      let frequency = 0;
      for (const analysis of analyses) {
        const titleFrequency = termFrequency(analysis.titleCounts, term.stem);
        const bodyFrequency = termFrequency(analysis.bodyCounts, term.stem);
        if (titleFrequency > 0 || bodyFrequency > 0) frequency += 1;
      }
      documentFrequency.set(term.stem, frequency);
    }
    const idf = new Map<string, number>();
    for (const term of terms) {
      idf.set(
        term.stem,
        inverseDocumentFrequency(documentCount, documentFrequency.get(term.stem) ?? 0),
      );
    }

    const results: RerankResult[] = documents.map((_, index) => {
      const analysis = analyses[index];
      const document = documents[index];
      const score =
        analysis && document !== undefined
          ? scoreDocumentForText(terms, idf, documentCount, document, analysis)
          : 0;
      return { index, score };
    });
    results.sort((a, b) => b.score - a.score || a.index - b.index);
    return typeof topN === "number" && topN > 0 ? results.slice(0, topN) : results;
  }
}

export interface OnnxRerankerPreset {
  model: string;
  license?: string;
  note?: string;
}

export const ONNX_RERANKER_PRESETS: Record<string, OnnxRerankerPreset> = {
  "ms-marco-minilm": {
    model: "Xenova/ms-marco-MiniLM-L-6-v2",
    license: "Apache-2.0",
    note: "Compact English MS MARCO cross-encoder (sequence classification).",
  },
};

/** Minimal slice of the transformers.js `text-classification` pipeline. */
export type OnnxTextClassificationPipeline = (
  inputs: Array<[string, string]>,
  options?: Record<string, unknown>,
) => Promise<unknown>;

export type OnnxRerankerPipelineFactory = (
  task: "text-classification",
  model: string,
  options: Record<string, unknown>,
) => Promise<OnnxTextClassificationPipeline>;

export interface OnnxLocalRerankerOptions {
  /** Named preset or a custom model id. Default preset: `ms-marco-minilm`. */
  preset?: string;
  /** Custom model id (overrides the preset's model). */
  model?: string;
  device?: string;
  dtype?: string;
  /** Injectable pipeline factory for hermetic tests. */
  pipelineFactory?: OnnxRerankerPipelineFactory;
  /** Injectable dynamic module loader for hermetic missing-dependency tests. */
  loadModule?: (specifier: string) => Promise<{ pipeline?: OnnxRerankerPipelineFactory }>;
  /** Fall back to `CpuCrossFeatureReranker` when ONNX is unavailable. Default `true`. */
  fallbackToCpu?: boolean;
}

export const ONNX_RERANKER_MISSING_DEPENDENCY_MESSAGE =
  "OnnxLocalReranker requires the optional '@huggingface/transformers' package. " +
  "Install it with `npm install @huggingface/transformers` (or `bun add @huggingface/transformers`), " +
  "or inject a `pipelineFactory` if you already run an ONNX pipeline.";

interface ClassificationRow {
  label?: string;
  score?: number;
}

function isClassificationRow(value: unknown): value is ClassificationRow {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof (value as { score?: unknown }).score === "number"
  );
}

function scoreOutputGroup(group: unknown): number {
  const items = Array.isArray(group) ? group : [group];
  const rows = items.filter(isClassificationRow);
  if (rows.length === 0) return 0;
  const positive = rows.find((row) => /label_1|positive|relevant|true/iu.test(row.label ?? ""));
  if (positive) return clamp01(positive.score ?? 0);
  const negative = rows.find((row) => /label_0|negative|irrelevant|false/iu.test(row.label ?? ""));
  if (negative) return clamp01(1 - (negative.score ?? 0));
  return clamp01(Math.max(...rows.map((row) => row.score ?? 0)));
}

/**
 * Optional local CPU ONNX cross-encoder.
 *
 * Stamps `id = "onnx-rerank:<model>"`. With `fallbackToCpu` (default) a
 * missing `@huggingface/transformers` install silently delegates to
 * `CpuCrossFeatureReranker`; with `fallbackToCpu: false` it throws one
 * actionable error instead.
 */
export class OnnxLocalReranker implements Reranker {
  readonly id: string;
  readonly mode = "onnx" as const;
  readonly model: string;
  readonly preset?: string;
  private readonly device: string;
  private readonly dtype: string;
  private readonly pipelineFactory?: OnnxRerankerPipelineFactory;
  private readonly loadModule?: (specifier: string) => Promise<{ pipeline?: OnnxRerankerPipelineFactory }>;
  private readonly fallbackToCpu: boolean;
  private readonly cpuFallback = new CpuCrossFeatureReranker();
  private pipeline?: Promise<OnnxTextClassificationPipeline>;

  constructor(options: OnnxLocalRerankerOptions = {}) {
    const presetName =
      options.preset && ONNX_RERANKER_PRESETS[options.preset] ? options.preset : undefined;
    const preset = presetName ? ONNX_RERANKER_PRESETS[presetName] : undefined;
    const model = options.model ?? preset?.model;
    if (!model) throw new Error("OnnxLocalReranker: a preset or model id is required");
    this.model = model;
    if (presetName) this.preset = presetName;
    this.device = options.device ?? "cpu";
    this.dtype = options.dtype ?? "q8";
    this.pipelineFactory = options.pipelineFactory;
    this.loadModule = options.loadModule;
    this.fallbackToCpu = options.fallbackToCpu ?? true;
    this.id = `onnx-rerank:${this.model}`;
  }

  private async loadPipeline(): Promise<OnnxTextClassificationPipeline> {
    if (!this.pipeline) {
      const factory =
        this.pipelineFactory ?? (await loadTransformersPipelineFactory(this.loadModule));
      this.pipeline = factory("text-classification", this.model, {
        device: this.device,
        dtype: this.dtype,
      });
    }
    return this.pipeline;
  }

  private normalizeOutput(output: unknown, expected: number): number[] {
    let groups: unknown[];
    if (expected === 1 && Array.isArray(output) && output.every(isClassificationRow)) {
      groups = [output];
    } else if (Array.isArray(output) && output.length === expected) {
      groups = output;
    } else if (Array.isArray(output) && output.length === 0) {
      groups = [];
    } else {
      groups = Array.from({ length: expected }, () => output);
    }
    if (groups.length !== expected) {
      throw new Error(
        `OnnxLocalReranker: pipeline returned ${groups.length} scores for ${expected} query/document pairs`,
      );
    }
    return groups.map(scoreOutputGroup);
  }

  private async scoreDocuments(query: string, documents: string[]): Promise<number[]> {
    const pipeline = await this.loadPipeline();
    const pairs: Array<[string, string]> = documents.map((document) => [query, document]);
    const output = await pipeline(pairs, { top_k: undefined });
    return this.normalizeOutput(output, pairs.length);
  }

  async rerank(query: string, documents: string[], topN?: number): Promise<RerankResult[]> {
    if (documents.length === 0) return [];
    let scores: number[];
    try {
      scores = await this.scoreDocuments(query, documents);
    } catch (error) {
      if (!this.fallbackToCpu) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `OnnxLocalReranker: local ONNX reranking is unavailable (${detail}). ` +
            "Install the optional '@huggingface/transformers' package or inject a " +
            "`pipelineFactory`; set `fallbackToCpu: true` to use the built-in CPU reranker.",
        );
      }
      return this.cpuFallback.rerank(query, documents, topN);
    }

    const results: RerankResult[] = scores.map((score, index) => ({ index, score }));
    results.sort((a, b) => b.score - a.score || a.index - b.index);
    return typeof topN === "number" && topN > 0 ? results.slice(0, topN) : results;
  }
}

async function loadTransformersPipelineFactory(
  loader?: (specifier: string) => Promise<{ pipeline?: OnnxRerankerPipelineFactory }>,
): Promise<OnnxRerankerPipelineFactory> {
  const moduleName = "@huggingface/transformers";
  try {
    const dynamicImport =
      loader ??
      (new Function("specifier", "return import(specifier)") as (
        specifier: string,
      ) => Promise<{ pipeline?: OnnxRerankerPipelineFactory }>);
    const module = await dynamicImport(moduleName);
    if (typeof module.pipeline !== "function") {
      throw new Error("module has no `pipeline` export");
    }
    return module.pipeline;
  } catch {
    throw new Error(ONNX_RERANKER_MISSING_DEPENDENCY_MESSAGE);
  }
}

/** True for the IDs of rerankers that run locally on CPU (built-in or ONNX). */
export function isCpuRerankerId(id: string | null | undefined): boolean {
  if (!id) return false;
  return id.startsWith("rerank:cpu-") || id.startsWith("onnx-rerank:");
}
