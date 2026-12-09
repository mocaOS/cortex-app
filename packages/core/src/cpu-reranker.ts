/**
 * Built-in CPU reranker for the zero-key Tier A path, plus an optional local
 * ONNX cross-encoder that upgrades the same `Reranker` contract.
 *
 * `CpuCrossFeatureReranker` is pure TypeScript: no network, no model download,
 * no native dependency. It scores genuine query↔document interactions that a
 * single BM25 or RRF arm cannot see — IDF-weighted title/body coverage,
 * ordered bigram/ phrase matches, minimal-span proximity across all query
 * terms, and an answer-bearing prose-quality gate that demotes captions,
 * headers and symbol soup.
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

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function tokenize(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(TOKEN_PATTERN) ?? [];
}

function countLetters(text: string): number {
  return text.match(/\p{L}/gu)?.length ?? 0;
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
  const sentences = trimmed
    .split(/[.!?]+/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
  const words = trimmed.split(/\s+/u).filter((word) => word.length > 0).length;
  const averageSentenceWords = sentences.length > 0 ? words / sentences.length : words;
  const sentenceScore = clamp01((averageSentenceWords - 4) / 12);

  let quality = 0.6 * lengthScore + 0.3 * lettersScore + 0.1 * sentenceScore;
  if (trimmed.length < 80) quality *= 0.55;
  return clamp01(quality);
}

interface AnalyzedDocument {
  titleCounts: Map<string, number>;
  bodyCounts: Map<string, number>;
  /** Title + body tokens in reading order (used by phrase/proximity). */
  allTokens: string[];
  quality: number;
}

function stemCounts(tokens: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) {
    const stem = retrievalStem(token);
    counts.set(stem, (counts.get(stem) ?? 0) + 1);
  }
  return counts;
}

/**
 * Split a document into a title region (first non-empty line + markdown
 * headings) and a body region, then pre-compute everything the scorers need.
 */
function analyzeDocument(text: string): AnalyzedDocument {
  const lines = text.normalize("NFKC").split(/\r?\n/u);
  const titleLines: string[] = [];
  const bodyLines: string[] = [];
  let titleStarted = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const isHeading = /^#{1,6}\s+\S/u.test(trimmed);
    if (!titleStarted) {
      titleLines.push(trimmed);
      titleStarted = true;
      continue;
    }
    if (isHeading) titleLines.push(trimmed);
    else bodyLines.push(trimmed);
  }

  const titleTokens = titleLines.flatMap(tokenize);
  const bodyTokens = bodyLines.flatMap(tokenize);
  return {
    titleCounts: stemCounts(titleTokens),
    bodyCounts: stemCounts(bodyTokens),
    allTokens: [...titleTokens, ...bodyTokens],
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
    const stem = retrievalStem(token);
    if (seen.has(stem)) continue;
    seen.add(stem);
    terms.push({ stem });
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
 */
function phraseScore(terms: QueryTerm[], tokens: string[]): number {
  if (terms.length < 2) return 0;
  const stems = tokens.map((token) => retrievalStem(token));
  let matched = 0;
  let bigrams = 0;
  for (let index = 0; index + 1 < terms.length; index += 1) {
    const first = terms[index];
    const second = terms[index + 1];
    if (!first || !second) continue;
    bigrams += 1;
    let best = 0;
    for (let position = 0; position < stems.length; position += 1) {
      if (stems[position] !== first.stem) continue;
      const limit = Math.min(stems.length, position + 6);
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
 * apart.
 */
function proximityScore(terms: QueryTerm[], tokens: string[]): number {
  const positions = new Map<number, number[]>();
  const stems = tokens.map((token) => retrievalStem(token));
  for (let position = 0; position < stems.length; position += 1) {
    const stem = stems[position];
    for (let termIndex = 0; termIndex < terms.length; termIndex += 1) {
      if (terms[termIndex]?.stem !== stem) continue;
      const list = positions.get(termIndex);
      if (list) list.push(position);
      else positions.set(termIndex, [position]);
    }
  }
  const present = [...positions.entries()];
  if (present.length < 2) return 0;

  const events: Array<{ position: number; termIndex: number }> = [];
  for (const [termIndex, list] of present) {
    for (const position of list) events.push({ position, termIndex });
  }
  events.sort((a, b) => a.position - b.position || a.termIndex - b.termIndex);

  const need = present.length;
  const counts = new Map<number, number>();
  let covered = 0;
  let left = 0;
  let best = Number.POSITIVE_INFINITY;
  for (let right = 0; right < events.length; right += 1) {
    const event = events[right];
    if (!event) continue;
    const seen = (counts.get(event.termIndex) ?? 0) + 1;
    counts.set(event.termIndex, seen);
    if (seen === 1) covered += 1;
    while (covered === need) {
      const start = events[left];
      if (!start) break;
      const span = event.position - start.position + 1;
      if (span < best) best = span;
      const remaining = (counts.get(start.termIndex) ?? 0) - 1;
      counts.set(start.termIndex, remaining);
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
  const phrase = phraseScore(terms, analysis.allTokens);
  const proximity = proximityScore(terms, analysis.allTokens);
  const qualityGate = 0.15 + 0.85 * analysis.quality;
  const lexical = 0.42 * coverage + 0.24 * phrase + 0.2 * proximity;
  return lexical * qualityGate + 0.12 * analysis.quality;
}

/**
 * Zero-dependency CPU cross-feature reranker for Tier A.
 *
 * Deterministic, sub-5ms for a batch of 40 realistic passages, and never
 * touches the network. Results are sorted by `score DESC, index ASC`.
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
      const score = analysis ? scoreDocument(terms, idf, documentCount, analysis) : 0;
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
