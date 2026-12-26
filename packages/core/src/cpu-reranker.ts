/**
 * Built-in CPU reranker for the zero-key Tier A path, plus an optional local
 * ONNX cross-encoder that upgrades the same `Reranker` contract.
 *
 * `CpuCrossFeatureReranker` is pure TypeScript: no network, no model download,
 * no native dependency. It scores genuine query↔document interactions that a
 * single BM25 or RRF arm cannot see — BM25+-floored IDF over length-normalised
 * title/body coverage, ordered bigram/phrase matches, participation-weighted
 * minimal-span proximity across the query terms, and an answer-bearing
 * prose-quality gate that demotes captions, headers and symbol soup. Long
 * documents (over 2,500 chars) are additionally scored on their best local
 * ~1,500-char window, so a tight answer buried in a long transcript is not
 * diluted by unrelated turns.
 *
 * `OnnxLocalReranker` dynamically imports `@huggingface/transformers` on first
 * use (never a mandatory dependency). Missing installs either fall back to the
 * CPU reranker (`fallbackToCpu`, default `true`) or throw one actionable
 * message. `pipelineFactory` and `loadModule` are injectable so tests run
 * hermetic with zero downloads.
 */

import type { RerankCallOptions, RerankResult, Reranker } from "./reranker.ts";
import { extractMultiWindowExcerpt } from "./excerpt.ts";
import {
  configureTransformersEnvironment,
  type OnnxQuantization,
  type OnnxTransformersEnvironment,
} from "./onnx-embedder.ts";
import {
  isLikelyGermanText,
  tokensShareCognate,
} from "./bilingual-anchor.ts";
import { alphanumericSubTokens, isRetrievalStopword, retrievalStem } from "./stopwords.ts";
import {
  detectScriptProfile,
  hasNonLatinScript,
  scoreMultilingualLexicalMatch,
  tokenizeMultilingual,
} from "./p66-multilingual-tokenizer.ts";
import {
  extractStructuredLexicalTokens,
  scoreStructuredLexicalMatch,
} from "./p59-lexical.ts";
import { scoreConversationRecall } from "./conversation.ts";
import {
  analyzeLexicalDocument,
  lexicalBm25PlusScore,
  lexicalBm25QueryTermWeight,
} from "./lexical-bm25.ts";

const TOKEN_PATTERN = /[\p{L}\p{N}]+/gu;
/** ASCII fast path: for pure-ASCII text `\p{L}` is exactly `[a-z]`. */
const ASCII_TOKEN_PATTERN = /[a-z0-9]+/g;
/** Title (heading/first-line) term frequency is weighted 2x body matches. */
const TITLE_WEIGHT = 2.0;
/** BM25F-style saturation constant; stops repeated terms from running away. */
const TF_SATURATION = 1.2;
/** Prefix hits count less than an exact stem hit. */
const PREFIX_MATCH_WEIGHT = 0.45;
/**
 * Queries longer than this are long-form passages (sentences, arguments,
 * diffs); their raw token-coverage ratio is naturally lower, so absolute
 * coverage is scaled by the query-length ratio instead of penalising them for
 * not repeating every framing word.
 */
const LONG_QUERY_TERM_LIMIT = 24;
/**
 * Minimum query-stem length for prefix matching. Short stems ("rate", "cell")
 * otherwise swallow unrelated longer stems ("rational", "cellulite"); 6+ char
 * stems are distinctive enough that a prefix hit is real evidence.
 */
const PREFIX_MATCH_MIN_STEM = 6;

/**
 * Scoring mix. Coverage dominates so a document that answers *all* query
 * concepts beats one that only repeats a partial bigram; phrase and proximity
 * break ties between documents that already cover the same concepts.
 */
const COVERAGE_WEIGHT = 0.7;
const PHRASE_WEIGHT = 0.22;
const PROXIMITY_WEIGHT = 0.17;
/** Mix of corpus IDF into the batch-local IDF when the engine supplies it. */
const EXTERNAL_IDF_MIX = 0.45;
/** Prose quality gates the lexical signal instead of adding a large free bonus. */
const QUALITY_GATE_BASE = 0.15;
const QUALITY_GATE_SCALE = 0.75;
/** Small query-independent prior so factual short answers are not buried. */
const QUALITY_PRIOR_WEIGHT = 0.05;
/**
 * Bottom of the prose range. `proseQuality` only falls below this for glyph
 * noise (letter ratio < 0.35, e.g. "@@@ ###"), never for terse real answers.
 * The gate's base floor exists for terse answers, so a non-prose document is
 * additionally collapsed toward zero instead of keeping a quarter of its
 * keyword-stuffed lexical score.
 */
const PROSE_QUALITY_FLOOR = 0.15;

/** Lexical mix shared by whole-document and best-local-window scoring. */
function lexicalScore(coverage: number, phrase: number, proximity: number): number {
  return COVERAGE_WEIGHT * coverage + PHRASE_WEIGHT * phrase + PROXIMITY_WEIGHT * proximity;
}

/** Quality gate: the mandated floor, collapsed for non-prose glyph soup. */
function qualityGate(quality: number): number {
  return (
    (QUALITY_GATE_BASE + QUALITY_GATE_SCALE * quality) * clamp01(quality / PROSE_QUALITY_FLOOR)
  );
}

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
/**
 * Term-frequency saturation inside a local window. A ~240-token passage is
 * evidence of *presence*, not of corpus frequency: one clean mention of a
 * query concept in the answer sentence is the signal, so it should not be
 * discounted to 0.45 the way a heavy document-wide TF must be.
 */
const WINDOW_TF_SATURATION = 0.8;
/** Blend of the best local window score with the whole-document score. */
const WINDOW_BLEND = 0.85;

/**
 * Wave 34 (R3 A4): per-sentence peak coverage. A tight answer sentence that
 * covers most query concepts is strong evidence the flat bag-of-words score
 * cannot see, but it must only nudge the established lexical mix: 0.12 of the
 * remaining headroom, applied monotonically so no document ever loses score.
 */
const SENTENCE_PEAK_WEIGHT = 0.12;
/** Only the first 24 sentences are considered; deterministic and bounded. */
const SENTENCE_PEAK_MAX_SENTENCES = 24;
/** Never scan more than the first 2,400 chars for sentence evidence. */
const SENTENCE_PEAK_SCAN_CHARS = 2_400;
/**
 * A "sentence" longer than this is a punctuation-free passage, not an answer
 * sentence. Skipping it keeps the feature off the hot path for padded
 * 6,000-char benchmark documents while real sentences stay well below the cap.
 */
const SENTENCE_PEAK_MAX_SENTENCE_CHARS = 600;
/**
 * A sentence is only a *peak* when it covers at least this share of the query
 * concepts. A 3-of-4 sentence is already visible to the flat coverage score;
 * the per-sentence signal exists to reward the tight answer sentence that
 * covers essentially the whole question, and the floor keeps the feature from
 * perturbing windows whose lexical heads are already near-identical.
 */
const SENTENCE_PEAK_MIN_COVERAGE = 0.8;
/**
 * Exact numeric/year/percent/unit/code match bonus. Query anchors are rare and
 * highly discriminative (`18`, `2023`, `25%`, `node-3`, `v2`, `pge2`), so a
 * verbatim match is worth up to 0.08 — bounded so it can never overpower the
 * coverage mix and capped to keep scores in `[0, 1]`.
 */
const ANCHOR_BONUS_SCALE = 0.08;
/**
 * General EN<->DE cognate-overlap lift (bounded, monotonic): a document that
 * covers more of the query's tokens through the algorithmic cognate fold and
 * compound splitter gets up to this share of its remaining headroom
 * (`gain * coverage * (1 - score)`), so an exact same-language lexical head
 * keeps its advantage while a cross-lingual passage with low surface overlap
 * can still rise.
 */
const COGNATE_OVERLAP_GAIN = 0.8;
/**
 * Conversation-turn rescue: a transcript whose best local dialogue turn/sentence
 * answers the query earns a bounded monotone lift into the document's remaining
 * headroom. Non-transcript prose pays zero, so the flat lexical score stands
 * exactly as before for abstracts and prose passages.
 */
const CONVERSATION_TURN_BLEND = 0.85;
/**
 * Bounded multilingual lexical lift: a script-aware match (CJK n-grams,
 * Arabic/Devanagari/Cyrillic/Greek folding, code-switch tokens) moves the
 * document into its remaining headroom. Monotone and additive, so an existing
 * strong lexical head keeps its advantage while a cross-script passage the
 * ASCII tokenizer missed can compete.
 */
const MULTILINGUAL_LEXICAL_BLEND = 0.55;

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
  if (NON_ASCII_PATTERN.test(text)) {
    // Non-Latin scripts (CJK/Kana, Hangul, Arabic, Devanagari, Cyrillic,
    // Greek) and code-switched lines take the multilingual tokenizer: folded
    // variants, canonicalized Arabic and overlapping CJK/Kana n-grams. Latin
    // text keeps its historical stream so English/German scores stay stable.
    if (hasNonLatinScript(text)) {
      const multilingual = tokenizeMultilingual(text);
      for (const token of multilingual) out.push(token);
      return;
    }
    const matches = text.normalize("NFKC").toLowerCase().match(TOKEN_PATTERN);
    if (!matches) return;
    for (const match of matches) out.push(match);
    return;
  }
  // `\p{L}\p{N}` in a Unicode property class is several times slower than a
  // plain ASCII range, and ASCII is the overwhelming case for rerank batches.
  const matches = text.toLowerCase().match(ASCII_TOKEN_PATTERN);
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

function isAsciiSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 11 || code === 12 || code === 13;
}

/**
 * Character classes for the two hot ASCII scanners.
 *
 * {@link ASCII_TOKEN_CLASS}: `1` = ASCII whitespace, `2` = lowercased token
 * character `[a-z0-9]`. {@link ASCII_PROSE_CLASS}: `1` = whitespace, `2` =
 * letter, `3` = sentence terminator `[.!?]`. A single table load replaces a
 * handful of range comparisons per character, and both tables are exact for
 * `code < 128` (`0` elsewhere), which is all a verified-ASCII string can hold.
 */
const ASCII_TOKEN_CLASS = new Uint8Array(256);
const ASCII_PROSE_CLASS = new Uint8Array(256);
for (let code = 0; code < 256; code += 1) {
  if (isAsciiSpace(code)) {
    ASCII_TOKEN_CLASS[code] = 1;
    ASCII_PROSE_CLASS[code] = 1;
    continue;
  }
  if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) ASCII_TOKEN_CLASS[code] = 2;
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) ASCII_PROSE_CLASS[code] = 2;
  else if (code === 46 || code === 33 || code === 63) ASCII_PROSE_CLASS[code] = 3;
}

/**
 * True when the trimmed ASCII span `[start, end)` of `line` matches
 * `/^#{1,6}\s+\S/u` — one to six leading hashes, whitespace, then content.
 *
 * For verified-ASCII text `\s` is exactly {@link isAsciiSpace}, so the heading
 * test needs no regex and no trimmed copy of the line.
 */
function isAsciiHeading(line: string, start: number, end: number): boolean {
  let index = start;
  let hashes = 0;
  while (index < end && line.charCodeAt(index) === 35) {
    hashes += 1;
    index += 1;
  }
  if (hashes === 0 || hashes > 6 || index >= end) return false;
  if (!isAsciiSpace(line.charCodeAt(index))) return false;
  while (index < end && isAsciiSpace(line.charCodeAt(index))) index += 1;
  return index < end;
}

/**
 * Word and sentence counts with the original parity rules.
 *
 * The ASCII path treats a sentence terminator as a word break (`"a.b"` is two
 * words), which `split(/\s+/)` does not, so it keeps its own character loop.
 * Non-ASCII text keeps the regex path so `\s` semantics are exact.
 */
function countWordAndSentenceShape(text: string): { words: number; sentences: number } {
  if (NON_ASCII_PATTERN.test(text)) {
    let sentences = 0;
    for (const segment of text.split(/[.!?]+/u)) {
      if (segment.trim().length > 0) sentences += 1;
    }
    return { words: text.split(/\s+/u).length, sentences };
  }
  let words = 0;
  let sentences = 0;
  let inWord = false;
  let segmentHasContent = false;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 46 || code === 33 || code === 63) {
      if (segmentHasContent) sentences += 1;
      segmentHasContent = false;
      inWord = false;
      continue;
    }
    if (isAsciiSpace(code)) {
      inWord = false;
      continue;
    }
    if (!inWord) {
      words += 1;
      inWord = true;
    }
    segmentHasContent = true;
  }
  if (segmentHasContent) sentences += 1;
  return { words, sentences };
}

interface ProseShape {
  /** Letters in the trimmed region (`\p{L}` is exactly A-Z/a-z for ASCII). */
  letters: number;
  words: number;
  sentences: number;
  /** Length of the trimmed region. */
  length: number;
}

/**
 * Letter count and word/sentence shape in one pass over the trimmed region.
 *
 * `trim()` only strips ASCII whitespace when the text is pure ASCII, so the
 * trimmed bounds are found with {@link ASCII_PROSE_CLASS} and the 6,000-char
 * body is scanned once instead of twice (and without a `trim()` copy).
 */
function asciiProseShape(text: string): ProseShape {
  let start = 0;
  let stop = text.length;
  while (start < stop && ASCII_PROSE_CLASS[text.charCodeAt(start)] === 1) start += 1;
  while (stop > start && ASCII_PROSE_CLASS[text.charCodeAt(stop - 1)] === 1) stop -= 1;
  const length = stop - start;
  let letters = 0;
  let words = 0;
  let sentences = 0;
  let inWord = false;
  let segmentHasContent = false;
  for (let index = start; index < stop; index += 1) {
    const klass = ASCII_PROSE_CLASS[text.charCodeAt(index)];
    if (klass === 1) {
      inWord = false;
      continue;
    }
    if (klass === 3) {
      if (segmentHasContent) sentences += 1;
      segmentHasContent = false;
      inWord = false;
      continue;
    }
    if (klass === 2) letters += 1;
    if (!inWord) {
      words += 1;
      inWord = true;
    }
    segmentHasContent = true;
  }
  if (segmentHasContent) sentences += 1;
  return { letters, words, sentences, length };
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
  let letters: number;
  let words: number;
  let sentences: number;
  let length: number;
  if (NON_ASCII_PATTERN.test(text)) {
    const trimmed = text.trim();
    length = trimmed.length;
    if (length === 0) return 0;
    letters = trimmed.match(LETTER_PATTERN)?.length ?? 0;
    const shape = countWordAndSentenceShape(trimmed);
    words = shape.words;
    sentences = shape.sentences;
  } else {
    const shape = asciiProseShape(text);
    length = shape.length;
    if (length === 0) return 0;
    letters = shape.letters;
    words = shape.words;
    sentences = shape.sentences;
  }

  const letterRatio = letters / length;
  if (letterRatio < 0.35) return clamp01((letterRatio - 0.05) * 0.5);

  const lengthScore = Math.min(1, length / 120);
  const lettersScore = clamp01((letterRatio - 0.35) / 0.45);
  const averageSentenceWords = sentences > 0 ? words / sentences : words;
  const sentenceScore = clamp01((averageSentenceWords - 4) / 12);

  let quality = 0.6 * lengthScore + 0.3 * lettersScore + 0.1 * sentenceScore;
  if (length < 80) quality *= 0.55;
  return clamp01(quality);
}

interface AnalyzedDocument {
  /**
   * Per-region stem frequencies, restricted to the stems any query term can
   * read: the query stems themselves and the document stems that prefix-extend
   * a query stem. Every other token is invisible to the scorers, so the tables
   * stay tiny without changing any frequency.
   */
  titleCounts: Map<string, number>;
  bodyCounts: Map<string, number>;
  /** Title + body token count in reading order; window scoring slices this. */
  tokenCount: number;
  quality: number;
  /** Exact query-stem occurrence positions (ascending) per query term. */
  exactPositions: number[][];
  /** Prefix-stem occurrence positions per query term (empty for short stems). */
  prefixPositions: number[][];
  /** Document title term frequency per query term. */
  titleFrequencies: number[];
  /** Unique folded content tokens used for the general cognate bridge. */
  cognateTokens: string[];
}

/**
 * Query stems pre-indexed once per rerank call.
 *
 * Documents in a batch share the query, so the stem→term map and the
 * prefix-match table are built once and only read by each analysis pass.
 */
interface QueryStemIndex {
  termIndexOfStem: Map<string, number>;
  /** Term indices whose stem is long enough for conservative prefix matching. */
  prefixTermIndices: number[];
  /** The prefix stems, aligned with {@link prefixTermIndices}. */
  prefixStems: string[];
}

function buildQueryStemIndex(terms: QueryTerm[]): QueryStemIndex {
  const termIndexOfStem = new Map<string, number>();
  const prefixTermIndices: number[] = [];
  const prefixStems: string[] = [];
  for (let termIndex = 0; termIndex < terms.length; termIndex += 1) {
    const term = terms[termIndex];
    if (!term) continue;
    termIndexOfStem.set(term.stem, termIndex);
    if (term.stem.length >= PREFIX_MATCH_MIN_STEM) {
      prefixTermIndices.push(termIndex);
      prefixStems.push(term.stem);
    }
  }
  return { termIndexOfStem, prefixTermIndices, prefixStems };
}

/**
 * Query-relative facts about one token, cached across documents.
 *
 * Tokenisation repeats the same vocabulary over and over (Zipf), and a fresh
 * string key per token costs a hash + allocation at every occurrence. Keying a
 * fixed-size open-addressing table by the token's characters, verified
 * character by character, keeps the stem and the query-relative hit flags one
 * integer comparison away. The cache is lossy by design (misses recompute), so
 * its contents never change a score.
 */
interface TokenFacts {
  /** Lowercased token text; also the hash-table verification key. */
  token: string;
  stem: string;
  /** Query index {@link termIndex} / {@link prefixSlots} were computed for. */
  queryIndex: QueryStemIndex | undefined;
  /** Exact query-term index, or -1. */
  termIndex: number;
  /** Query terms whose stem is a proper prefix of this token's stem. */
  prefixSlots: number[];
}

const TOKEN_FACTS_SLOTS = 1 << 15;
const TOKEN_FACTS_MASK = TOKEN_FACTS_SLOTS - 1;
const TOKEN_FACTS_PROBES = 16;
const TOKEN_FACTS_STRING_LIMIT = 200_000;
const tokenFactsTable: Array<TokenFacts | undefined> = new Array(TOKEN_FACTS_SLOTS);
/** String-keyed fallback for NFKC-normalised tokens and saturated hash buckets. */
const tokenFactsByString = new Map<string, TokenFacts>();
/** FNV-1a offset basis, mixed with each lowercased token character. */
const TOKEN_HASH_SEED = 0x811c9dc5;

function createTokenFacts(token: string): TokenFacts {
  return {
    token,
    stem: stem(token),
    queryIndex: undefined,
    termIndex: -1,
    prefixSlots: [],
  };
}

/** Point a cached entry at `queryIndex`, recomputing its hit flags if stale. */
function refreshTokenFacts(facts: TokenFacts, queryIndex: QueryStemIndex): void {
  facts.queryIndex = queryIndex;
  facts.termIndex = queryIndex.termIndexOfStem.get(facts.stem) ?? -1;
  const slots = facts.prefixSlots;
  slots.length = 0;
  for (let slot = 0; slot < queryIndex.prefixTermIndices.length; slot += 1) {
    const termIndex = queryIndex.prefixTermIndices[slot];
    if (termIndex === undefined || termIndex === facts.termIndex) continue;
    if (facts.stem.startsWith(queryIndex.prefixStems[slot] ?? "")) slots.push(termIndex);
  }
}

/** Token facts for an already-normalised token string (non-ASCII path). */
function tokenFactsForString(token: string): TokenFacts {
  const cached = tokenFactsByString.get(token);
  if (cached !== undefined) return cached;
  const created = createTokenFacts(token);
  if (tokenFactsByString.size >= TOKEN_FACTS_STRING_LIMIT) tokenFactsByString.clear();
  tokenFactsByString.set(token, created);
  return created;
}

/** Token facts for the lowercased span `[start, end)` already hashed as `hash`. */
function tokenFactsForSpan(lowered: string, start: number, end: number, hash: number): TokenFacts {
  const length = end - start;
  let slot = hash & TOKEN_FACTS_MASK;
  for (let probe = 0; probe < TOKEN_FACTS_PROBES; probe += 1) {
    const facts = tokenFactsTable[slot];
    if (facts === undefined) {
      const token = lowered.slice(start, end);
      const created = createTokenFacts(token);
      tokenFactsTable[slot] = created;
      return created;
    }
    if (facts.token.length === length) {
      let matches = true;
      for (let offset = 0; offset < length; offset += 1) {
        if (facts.token.charCodeAt(offset) !== lowered.charCodeAt(start + offset)) {
          matches = false;
          break;
        }
      }
      if (matches) return facts;
    }
    slot = (slot + 1) & TOKEN_FACTS_MASK;
  }
  return tokenFactsForString(lowered.slice(start, end));
}

/**
 * Split a document into a title region (first non-empty line + markdown
 * headings) and a body region, then pre-compute everything the scorers need.
 *
 * Tokens are normalized, stemmed and matched against the query in a single pass
 * per line: the exact/prefix occurrence positions of every query stem and the
 * per-region stem frequencies are recorded there, so whole-document *and* every
 * local window read O(hits) position slices instead of re-scanning the token
 * stream. Pure-ASCII lines (the overwhelming case) are scanned by character
 * code with no per-line match array; non-ASCII lines keep the NFKC/regex path
 * so behaviour is unchanged.
 */
function analyzeDocument(
  text: string,
  terms: QueryTerm[],
  queryIndex: QueryStemIndex,
): AnalyzedDocument {
  const termCount = terms.length;
  const titleCounts = new Map<string, number>();
  const bodyCounts = new Map<string, number>();
  const exactPositions: number[][] = [];
  const prefixPositions: number[][] = [];
  const cognateTokenSet = new Set<string>();
  for (let termIndex = 0; termIndex < termCount; termIndex += 1) {
    exactPositions.push([]);
    prefixPositions.push([]);
  }

  let tokenCount = 0;
  let counts = titleCounts;

  const registerToken = (facts: TokenFacts): void => {
    if (facts.queryIndex !== queryIndex) refreshTokenFacts(facts, queryIndex);
    const exactIndex = facts.termIndex;
    const prefixSlots = facts.prefixSlots;
    // Only query stems and their prefix extensions feed coverage, so tokens
    // nothing can read from skip the count map entirely.
    if (exactIndex >= 0 || prefixSlots.length > 0) {
      const previous = counts.get(facts.stem);
      counts.set(facts.stem, previous === undefined ? 1 : previous + 1);
    }
    if (exactIndex >= 0) exactPositions[exactIndex]?.push(tokenCount);
    for (let slot = 0; slot < prefixSlots.length; slot += 1) {
      prefixPositions[prefixSlots[slot] ?? 0]?.push(tokenCount);
    }
    if (
      facts.token.length >= 3 &&
      cognateTokenSet.size < 512 &&
      !isRetrievalStopword(facts.token)
    ) {
      cognateTokenSet.add(facts.token);
    }
    tokenCount += 1;
  };

  const scratch: string[] = [];
  const collectLine = (line: string): void => {
    if (NON_ASCII_PATTERN.test(line)) {
      scratch.length = 0;
      tokenizeInto(line, scratch);
      for (const token of scratch) registerToken(tokenFactsForString(token));
      return;
    }
    // `[a-z0-9]+` over the lowercased line, walked by character code: the same
    // tokens as the ASCII regex, without materialising a match array per line.
    // The token hash is accumulated during the same walk.
    const lowered = line.toLowerCase();
    const length = lowered.length;
    let tokenStart = -1;
    let hash = TOKEN_HASH_SEED;
    for (let index = 0; index < length; index += 1) {
      const code = lowered.charCodeAt(index);
      if (ASCII_TOKEN_CLASS[code] === 2) {
        if (tokenStart < 0) {
          tokenStart = index;
          hash = TOKEN_HASH_SEED;
        }
        hash = Math.imul(hash ^ code, 0x01000193);
        continue;
      }
      if (tokenStart >= 0) {
        registerToken(tokenFactsForSpan(lowered, tokenStart, index, hash));
        tokenStart = -1;
      }
    }
    if (tokenStart >= 0) {
      registerToken(tokenFactsForSpan(lowered, tokenStart, length, hash));
    }
  };

  let titleStarted = false;
  let lineStart = 0;
  const titleLines: string[] = [];
  const bodyLines: string[] = [];
  while (lineStart <= text.length) {
    // `text.split(/\r?\n/u)` semantics, but located with the native string
    // search instead of a per-character scan of the whole document.
    const newline = text.indexOf("\n", lineStart);
    const lineStop = newline < 0 ? text.length : newline;
    let lineEnd = lineStop;
    if (lineEnd > lineStart && text.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1;
    const line = text.slice(lineStart, lineEnd);
    if (newline < 0) lineStart = text.length + 1;
    else lineStart = newline + 1;
    const isFirst = !titleStarted;
    let isHeading: boolean;
    if (NON_ASCII_PATTERN.test(line)) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      isHeading = /^#{1,6}\s+\S/u.test(trimmed);
    } else {
      // Trimmed bounds without the `trim()` copy; the blank test is exact for
      // ASCII because `trim()` only strips ASCII whitespace from ASCII text.
      let contentStart = 0;
      let contentEnd = line.length;
      while (contentStart < contentEnd && ASCII_TOKEN_CLASS[line.charCodeAt(contentStart)] === 1) {
        contentStart += 1;
      }
      while (
        contentEnd > contentStart &&
        ASCII_TOKEN_CLASS[line.charCodeAt(contentEnd - 1)] === 1
      ) {
        contentEnd -= 1;
      }
      if (contentStart === contentEnd) continue;
      isHeading = isAsciiHeading(line, contentStart, contentEnd);
    }
    if (isFirst) titleStarted = true;
    // Title-region tokens keep their existing global order: every title line
    // (first non-empty line + markdown headings) precedes the body region.
    if (isFirst || isHeading) titleLines.push(line);
    else bodyLines.push(line);
  }
  for (const line of titleLines) collectLine(line);
  counts = bodyCounts;
  for (const line of bodyLines) collectLine(line);

  const titleFrequencies = new Array<number>(termCount).fill(0);
  for (let termIndex = 0; termIndex < termCount; termIndex += 1) {
    const term = terms[termIndex];
    if (term) titleFrequencies[termIndex] = termFrequency(titleCounts, term.stem);
  }

  return {
    titleCounts,
    bodyCounts,
    tokenCount,
    quality: proseQuality(text),
    exactPositions,
    prefixPositions,
    titleFrequencies,
    cognateTokens: [...cognateTokenSet],
  };
}

interface QueryTerm {
  stem: string;
  /** Okapi BM25 query-frequency weight (1 for short queries and unique terms). */
  weight: number;
}

function queryTerms(query: string): QueryTerm[] {
  const seen = new Set<string>();
  const terms: QueryTerm[] = [];
  const frequencies = new Map<string, number>();
  for (const token of tokenize(query)) {
    if (isRetrievalStopword(token)) continue;
    // Letter-initial alphanumeric identifiers search their sub-word pieces too
    // ("Bcl2" -> bcl, 2; "FoxO3a" -> foxo, 3, a, foxo3, 3a).
    const pieces = /^\p{L}/u.test(token) ? alphanumericSubTokens(token) : [token];
    for (const piece of pieces) {
      if (isRetrievalStopword(piece)) continue;
      const stemmed = stem(piece);
      frequencies.set(stemmed, (frequencies.get(stemmed) ?? 0) + 1);
      if (seen.has(stemmed)) continue;
      seen.add(stemmed);
      terms.push({ stem: stemmed, weight: 1 });
    }
  }
  if (terms.length > LONG_QUERY_TERM_LIMIT) {
    for (const term of terms) {
      term.weight = lexicalBm25QueryTermWeight(frequencies.get(term.stem) ?? 1);
    }
  }
  return terms;
}

/** Normalise a raw weighted coverage ratio, compensating long-query dilution. */
function normalisedCoverage(
  weighted: number,
  total: number,
  termCount: number,
): number {
  if (total <= 0) return 0;
  const raw = weighted / total;
  if (termCount <= LONG_QUERY_TERM_LIMIT) return clamp01(raw);
  return clamp01(raw * (termCount / LONG_QUERY_TERM_LIMIT));
}

/** Term frequency in one region, with conservative prefix matching. */
function termFrequency(counts: Map<string, number>, stem: string): number {
  let frequency = counts.get(stem) ?? 0;
  if (stem.length >= PREFIX_MATCH_MIN_STEM) {
    for (const [documentStem, count] of counts) {
      if (documentStem === stem) continue;
      if (documentStem.startsWith(stem)) frequency += count * PREFIX_MATCH_WEIGHT;
    }
  }
  return frequency;
}

/**
 * BM25+/Lucene-smoothed IDF with a hard floor of 1.
 *
 * Reranking only ever sees a short candidate batch, so a genuine query concept
 * ("myocardial", "aspirin") appears in most of the batch and a plain IDF
 * collapses to ~0.01 while one incidental word gets ~190x its weight. The
 * `1 + 0.5 * log(...)` floor keeps every query term at least unit weight while
 * still letting discriminative rare terms earn up to ~2.5x more.
 */
function inverseDocumentFrequency(documentCount: number, documentFrequency: number): number {
  return (
    1.0 + 0.5 * Math.log(1 + (documentCount - documentFrequency + 0.5) / (documentFrequency + 0.5))
  );
}

/**
 * BM25 length-normalisation factor `b`. Reranking sees a candidate batch whose
 * hard negatives are term-rich by construction, so raw TF rewards the wrong
 * document; normalising by length relative to the batch average keeps a sparse
 * but on-topic abstract competitive with a long repeat-heavy one.
 */
const COVERAGE_LENGTH_B = 0.75;

/**
 * IDF-weighted exact/prefix/stem coverage with length-normalised, saturating
 * BM25F term frequency, counting title matches at {@link TITLE_WEIGHT}.
 *
 * The per-region count tables only hold query-relevant stems, so this stays a
 * small arithmetic pass over the query terms.
 */
function coverageScore(
  terms: QueryTerm[],
  idf: Map<string, number>,
  averageLength: number,
  analysis: AnalyzedDocument,
): number {
  const documentLength = analysis.tokenCount;
  const lengthNorm =
    1 - COVERAGE_LENGTH_B + (COVERAGE_LENGTH_B * documentLength) / Math.max(1, averageLength);
  let weighted = 0;
  let total = 0;
  for (const term of terms) {
    const termIdf = (idf.get(term.stem) ?? 0) * term.weight;
    total += termIdf;
    const frequency =
      (TITLE_WEIGHT * termFrequency(analysis.titleCounts, term.stem) +
        termFrequency(analysis.bodyCounts, term.stem)) /
      lengthNorm;
    if (frequency <= 0) continue;
    weighted += termIdf * (frequency / (frequency + TF_SATURATION));
  }
  return normalisedCoverage(weighted, total, terms.length);
}

/** Shared empty position list for terms with no occurrence; never mutated. */
const EMPTY_POSITIONS: number[] = [];

/**
 * Scratch buffers for {@link proximityScoreFromPositions}. Rerank scoring is
 * single-threaded and this helper never recurses, so one set is reused across
 * every document and window instead of allocating per call.
 */
let proximityCursors = new Int32Array(8);
let proximityLimits = new Int32Array(8);
let proximityCounts = new Int32Array(8);
const proximityEvents: number[] = [];

function ensureProximityScratch(size: number): void {
  if (proximityCursors.length >= size) return;
  proximityCursors = new Int32Array(size);
  proximityLimits = new Int32Array(size);
  proximityCounts = new Int32Array(size);
}

/**
 * Ordered bigram boost from the pre-computed exact term positions.
 *
 * Equivalent to scanning every token of the range, but only visits real hit
 * positions: adjacent query stems score 1, two to four tokens apart score 0.6,
 * and five apart (the scanner's `position + 6` exclusive bound) score nothing.
 */
function phraseScoreFromPositions(
  terms: QueryTerm[],
  exactPositions: number[][],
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
    const firstPositions = exactPositions[index] ?? EMPTY_POSITIONS;
    const secondPositions = exactPositions[index + 1] ?? EMPTY_POSITIONS;
    const firstLimit = lowerBound(firstPositions, end);
    const secondLimit = lowerBound(secondPositions, end);
    let secondCursor = lowerBound(secondPositions, start);
    let best = 0;
    for (let cursor = lowerBound(firstPositions, start); cursor < firstLimit; cursor += 1) {
      const position = firstPositions[cursor] ?? 0;
      // Hits are ascending, so the first second-stem hit after `position` is
      // also the first one after every later first-stem hit: one shared cursor.
      while (secondCursor < secondLimit && (secondPositions[secondCursor] ?? 0) <= position) {
        secondCursor += 1;
      }
      if (secondCursor >= secondLimit) break;
      const distance = (secondPositions[secondCursor] ?? 0) - position;
      if (distance === 1) {
        best = 1;
        break;
      }
      if (distance <= 4) best = 0.6;
    }
    matched += best;
  }
  return bigrams === 0 ? 0 : clamp01(matched / bigrams);
}

/**
 * Minimal-span proximity from the pre-computed exact term positions.
 *
 * Builds the same `position * termCount + termIndex` event stream as the token
 * scanner — but from the real hits inside `[start, end)` — and runs the
 * identical sliding window: the shortest span covering every query term
 * present, scaled by the share of query terms the range covers at all.
 *
 * The per-term hit slices are already ascending, so a k-way merge produces the
 * scanner's event order without sorting. `terms` is the deduplicated query-term
 * list, so each stem occupies exactly one term index.
 */
function proximityScoreFromPositions(
  terms: QueryTerm[],
  exactPositions: number[][],
  start: number,
  end: number,
): number {
  const termCount = terms.length;
  if (termCount === 0) return 0;
  ensureProximityScratch(termCount);
  const cursors = proximityCursors;
  const limits = proximityLimits;
  let need = 0;
  let hitCount = 0;
  for (let termIndex = 0; termIndex < termCount; termIndex += 1) {
    const term = terms[termIndex];
    if (!term) {
      cursors[termIndex] = 0;
      limits[termIndex] = 0;
      continue;
    }
    const positions = exactPositions[termIndex] ?? EMPTY_POSITIONS;
    const begin = lowerBound(positions, start);
    const finish = lowerBound(positions, end);
    cursors[termIndex] = begin;
    limits[termIndex] = finish;
    if (finish > begin) {
      need += 1;
      hitCount += finish - begin;
    }
  }
  if (need < 2) return 0;

  const events = proximityEvents;
  events.length = 0;
  for (let emitted = 0; emitted < hitCount; emitted += 1) {
    let bestTerm = -1;
    let bestPosition = Number.POSITIVE_INFINITY;
    for (let termIndex = 0; termIndex < termCount; termIndex += 1) {
      const cursor = cursors[termIndex] ?? 0;
      if (cursor >= (limits[termIndex] ?? 0)) continue;
      const position = exactPositions[termIndex]?.[cursor] ?? 0;
      if (position < bestPosition) {
        bestPosition = position;
        bestTerm = termIndex;
      }
    }
    if (bestTerm < 0) break;
    cursors[bestTerm] = (cursors[bestTerm] ?? 0) + 1;
    events.push(bestPosition * termCount + bestTerm);
  }

  const counts = proximityCounts;
  counts.fill(0, 0, termCount);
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
  // Proximity is worth its tightness times the share of query terms the
  // document actually covers: two adjacent unrelated query words must not
  // out-score a paragraph that answers 5 of 6 concepts.
  const participation = need / termCount;
  return clamp01(participation * clamp01(1 / (1 + slack / 3)));
}

function scoreDocument(
  terms: QueryTerm[],
  idf: Map<string, number>,
  averageLength: number,
  analysis: AnalyzedDocument,
): number {
  const coverage = coverageScore(terms, idf, averageLength, analysis);
  const phrase = phraseScoreFromPositions(terms, analysis.exactPositions, 0, analysis.tokenCount);
  const proximity = proximityScoreFromPositions(
    terms,
    analysis.exactPositions,
    0,
    analysis.tokenCount,
  );
  const lexical = lexicalScore(coverage, phrase, proximity);
  return lexical * qualityGate(analysis.quality) + QUALITY_PRIOR_WEIGHT * analysis.quality;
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

/** First index in the ascending `positions` array whose value is `>= value`. */
function lowerBound(positions: ArrayLike<number>, value: number): number {
  let low = 0;
  let high = positions.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((positions[mid] ?? 0) < value) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Occurrences inside `[start, end)` of an ascending position list. */
function countInRange(positions: ArrayLike<number>, start: number, end: number): number {
  if (positions.length === 0) return 0;
  return lowerBound(positions, end) - lowerBound(positions, start);
}

/**
 * Coverage of one window: local body stem hits plus the document's title counts
 * at {@link WINDOW_TITLE_WEIGHT}, with the same prefix rules as
 * {@link coverageScore} and the window's own saturation.
 *
 * The per-window exact/prefix counts are computed once by
 * {@link bestLocalWindowScore} (two binary searches per query term on the
 * positions recorded during analysis) and shared with the phrase/proximity
 * gate, so a window never re-scans the token stream.
 */
function windowCoverageScore(
  terms: QueryTerm[],
  idf: Map<string, number>,
  exactCounts: number[],
  prefixCounts: number[],
  titleFrequencies: number[],
): number {
  let weighted = 0;
  let total = 0;
  for (let termIndex = 0; termIndex < terms.length; termIndex += 1) {
    const term = terms[termIndex];
    if (!term) continue;
    const termIdf = (idf.get(term.stem) ?? 0) * term.weight;
    total += termIdf;
    const frequency =
      WINDOW_TITLE_WEIGHT * (titleFrequencies[termIndex] ?? 0) +
      (exactCounts[termIndex] ?? 0) +
      PREFIX_MATCH_WEIGHT * (prefixCounts[termIndex] ?? 0);
    if (frequency <= 0) continue;
    weighted += termIdf * (frequency / (frequency + WINDOW_TF_SATURATION));
  }
  return normalisedCoverage(weighted, total, terms.length);
}

/**
 * Best local window score for a long document.
 *
 * Every position slice this needs was recorded once during
 * {@link analyzeDocument}, so a window costs two binary searches per query term
 * plus O(hits) phrase/proximity work — zero re-tokenization and zero
 * re-stemming. Windows with no exact query-stem hit are skipped; windows with a
 * single hit cannot form a bigram or a multi-term span, so they skip
 * phrase/proximity entirely. Surviving windows are scored with the same
 * weighted lexical mix used document-wide, against the document quality gate.
 */
function bestLocalWindowScore(
  terms: QueryTerm[],
  idf: Map<string, number>,
  analysis: AnalyzedDocument,
): number {
  const tokenCount = analysis.tokenCount;
  if (tokenCount === 0) return 0;

  const { exactPositions, prefixPositions, titleFrequencies } = analysis;
  const termCount = terms.length;
  const windowLength = Math.min(WINDOW_TOKENS, tokenCount);
  const gate = qualityGate(analysis.quality);
  const exactCounts = new Array<number>(termCount).fill(0);
  const prefixCounts = new Array<number>(termCount).fill(0);
  let best = 0;
  for (const start of windowStarts(tokenCount)) {
    const end = Math.min(tokenCount, start + windowLength);
    let hits = 0;
    for (let termIndex = 0; termIndex < termCount; termIndex += 1) {
      const exact = countInRange(exactPositions[termIndex] ?? EMPTY_POSITIONS, start, end);
      exactCounts[termIndex] = exact;
      prefixCounts[termIndex] = countInRange(
        prefixPositions[termIndex] ?? EMPTY_POSITIONS,
        start,
        end,
      );
      hits += exact;
    }
    if (hits === 0) continue;
    const coverage = windowCoverageScore(terms, idf, exactCounts, prefixCounts, titleFrequencies);
    const phrase = hits > 1 ? phraseScoreFromPositions(terms, exactPositions, start, end) : 0;
    const proximity = hits > 1 ? proximityScoreFromPositions(terms, exactPositions, start, end) : 0;
    const lexical = lexicalScore(coverage, phrase, proximity);
    const score = lexical * gate + QUALITY_PRIOR_WEIGHT * analysis.quality;
    if (score > best) best = score;
  }
  return best;
}

/**
 * Best single-sentence query-concept coverage in `[0, 1]`.
 *
 * Splits only on the documented sentence boundaries (`/[.!?\n]+/`), considers
 * the first {@link SENTENCE_PEAK_MAX_SENTENCES} non-empty sentences within the
 * first {@link SENTENCE_PEAK_SCAN_CHARS} characters, and scores each by
 * distinct query-stem coverage normalised by the query length (a one-token
 * sentence cannot claim to answer a six-concept query). This is the per-sentence
 * peak signal a flat bag-of-words coverage score cannot see.
 *
 * The scan cap, the early delimiter test and the max-sentence-length cap keep
 * the feature cheap: punctuation-free long passages pay zero second
 * tokenization, and no candidate is scanned beyond 2,400 chars.
 */
function sentencePeakCoverage(
  text: string,
  queryIndex: QueryStemIndex,
  termCount: number,
  hits: Uint8Array,
): number {
  // A single-concept query has no "one sentence answers it" gap to close.
  if (termCount < 2 || text.length === 0) return 0;
  const scanEnd = Math.min(text.length, SENTENCE_PEAK_SCAN_CHARS);
  let hasDelimiter = false;
  for (let index = 0; index < scanEnd; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 46 || code === 33 || code === 63 || code === 10) {
      hasDelimiter = true;
      break;
    }
  }
  if (!hasDelimiter) return 0;
  const scratch: string[] = [];
  let best = 0;
  let sentences = 0;
  let segmentStart = 0;
  for (let index = 0; index <= scanEnd; index += 1) {
    const atEnd = index === scanEnd;
    if (!atEnd) {
      const code = text.charCodeAt(index);
      if (code !== 46 && code !== 33 && code !== 63 && code !== 10) continue;
    }
    if (index > segmentStart) {
      const segmentLength = index - segmentStart;
      if (segmentLength <= SENTENCE_PEAK_MAX_SENTENCE_CHARS) {
        scratch.length = 0;
        tokenizeInto(text.slice(segmentStart, index), scratch);
        if (scratch.length > 0) {
          hits.fill(0, 0, termCount);
          let matched = 0;
          for (const token of scratch) {
            const termIndex = queryIndex.termIndexOfStem.get(tokenFactsForString(token).stem);
            if (termIndex === undefined || termIndex >= termCount) continue;
            if (hits[termIndex] === 0) {
              hits[termIndex] = 1;
              matched += 1;
            }
          }
          if (matched > 0) {
            const coverage = matched / termCount;
            if (coverage >= SENTENCE_PEAK_MIN_COVERAGE) {
              // Query-length normalisation: a sentence shorter than the query
              // can only cover the share of concepts it has room for.
              const lengthFactor = Math.min(1, scratch.length / Math.max(1, termCount));
              const peak = coverage * lengthFactor;
              if (peak > best) best = peak;
            }
          }
          sentences += 1;
          if (sentences >= SENTENCE_PEAK_MAX_SENTENCES) break;
        }
      } else {
        // A punctuation-free span is not a sentence; count it against the
        // 24-sentence budget but do not pay a second tokenization for it.
        sentences += 1;
        if (sentences >= SENTENCE_PEAK_MAX_SENTENCES) break;
      }
    }
    segmentStart = index + 1;
  }
  return clamp01(best);
}

/**
 * Query numeric/year/percent/code anchors.
 *
 * Numeric anchors treat letters, digits, `_` and `-` as the same word, so
 * `node-3` is one code anchor and does not also contribute a bare `3`. Code
 * anchors are letter+digit tokens (`v2`, `pge2`, `3d`), separator-joined
 * identifiers (`node-3`, dates) and all-caps acronyms (`IBP`). Order is
 * first-seen and deduplicated.
 */
export function extractQueryAnchors(query: string): string[] {
  const anchors: string[] = [];
  const seen = new Set<string>();
  const push = (value: string): void => {
    if (value.length === 0 || seen.has(value)) return;
    seen.add(value);
    anchors.push(value);
  };
  const normalized = query.normalize("NFKC").toLowerCase();
  for (const match of normalized.match(NUMERIC_ANCHOR_PATTERN) ?? []) push(match);
  for (const match of normalized.match(CODE_ANCHOR_PATTERN) ?? []) {
    if (!/\d/u.test(match)) continue;
    if (!/[\p{L}]/u.test(match) && !/[-_.]/u.test(match)) continue;
    push(match);
  }
  for (const match of query.normalize("NFKC").match(ACRONYM_ANCHOR_PATTERN) ?? []) {
    const anchor = match.toLowerCase();
    if (isRetrievalStopword(anchor)) continue;
    push(anchor);
  }
  return anchors;
}

const NUMERIC_ANCHOR_PATTERN =
  /(?<![\p{L}\p{N}_-])\d+(?:[.,]\d+)?%?(?![\p{L}\p{N}_-])/gu;
const CODE_ANCHOR_PATTERN = /[\p{L}\p{N}]+(?:[-_.][\p{L}\p{N}]+)*/gu;
const ACRONYM_ANCHOR_PATTERN = /\b[A-Z][A-Z0-9]{1,5}\b/gu;

/**
 * True when the character at `index` belongs to an identifier token
 * (letter, digit, `_` or `-`), matching the anchor extraction boundaries.
 */
function isAnchorWordChar(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const code = text.charCodeAt(index);
  if (code >= 97 && code <= 122) return true;
  if (code >= 48 && code <= 57) return true;
  if (code === 95 || code === 45) return true;
  if (code < 128) return false;
  return /[\p{L}\p{N}]/u.test(text[index] ?? "");
}

/** Verbatim, word-boundary match of one anchor inside lowercased `text`. */
function containsAnchor(text: string, anchor: string): boolean {
  let index = text.indexOf(anchor);
  while (index >= 0) {
    const before = index - 1;
    const after = index + anchor.length;
    if (!isAnchorWordChar(text, before) && !isAnchorWordChar(text, after)) return true;
    index = text.indexOf(anchor, index + 1);
  }
  return false;
}

/** Share of query anchors the candidate matches verbatim, in `[0, 1]`. */
export function anchorMatchRatio(text: string, anchors: readonly string[]): number {
  if (anchors.length === 0) return 0;
  const lowered = NON_ASCII_PATTERN.test(text)
    ? text.normalize("NFKC").toLowerCase()
    : text.toLowerCase();
  let matched = 0;
  for (const anchor of anchors) {
    if (containsAnchor(lowered, anchor)) matched += 1;
  }
  return clamp01(matched / anchors.length);
}

/**
 * Apply the Wave 34 interior evidence signals on top of the established score.
 *
 * Both additions are monotone and only use remaining headroom, so the existing
 * `max(flat, local)` floor invariant holds: a document's score can rise, never
 * fall. The anchor bonus is a bounded additive term and the final value is
 * clamped into `[0, 1]`.
 */
function applyInteriorEvidence(
  baseScore: number,
  sentencePeak: number,
  anchorRatio: number,
): number {
  const boundedBase = clamp01(baseScore);
  const headroom = Math.max(0, 1 - boundedBase);
  let score = boundedBase + SENTENCE_PEAK_WEIGHT * sentencePeak * headroom;
  if (anchorRatio > 0) score += ANCHOR_BONUS_SCALE * anchorRatio;
  return clamp01(score);
}

/**
 * Full document score for any length, plus best-local-window rescue for long
 * documents (multi-session transcripts and long notes) where the answer sits in
 * one tight passage surrounded by unrelated turns.
 *
 * Documents at or under {@link LONG_DOCUMENT_CHARS} keep the original score
 * exactly; longer ones take `max(fullScore, 0.85 * bestWindow + 0.15 * full)`.
 * The per-sentence peak and exact-anchor signals then nudge that floor upward.
 */
function scoreDocumentForText(
  terms: QueryTerm[],
  idf: Map<string, number>,
  averageLength: number,
  text: string,
  analysis: AnalyzedDocument,
  queryIndex: QueryStemIndex,
  anchors: readonly string[],
  sentenceHits: Uint8Array,
): number {
  const fullScore = scoreDocument(terms, idf, averageLength, analysis);
  let baseScore = fullScore;
  if (text.length > LONG_DOCUMENT_CHARS && analysis.tokenCount > WINDOW_TOKENS) {
    const bestWindow = bestLocalWindowScore(terms, idf, analysis);
    if (bestWindow > 0) {
      baseScore = Math.max(fullScore, WINDOW_BLEND * bestWindow + (1 - WINDOW_BLEND) * fullScore);
    }
  }
  const sentencePeak = sentencePeakCoverage(text, queryIndex, terms.length, sentenceHits);
  const anchorRatio = anchorMatchRatio(text, anchors);
  return applyInteriorEvidence(baseScore, sentencePeak, anchorRatio);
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

  async rerank(
    query: string,
    documents: string[],
    topN?: number,
    options?: RerankCallOptions,
  ): Promise<RerankResult[]> {
    if (documents.length === 0) return [];
    const terms = queryTerms(query);
    if (terms.length === 0) {
      return documents.map((_, index) => ({ index, score: 0 }));
    }
    // Wave 59 structured lexical feature: exact symbols, paths, versions,
    // dotted keys, codes, rare terms and EN/DE umlaut compounds. Scored once
    // over the shared query tokens; applied only when it can distinguish
    // documents (structured/rare tokens present), so plain bag-of-words queries
    // keep their historical scores.
    const structuredEnabled = options?.structuredLexical !== false;
    const structuredTokens = structuredEnabled
      ? (options?.structuredTokens ?? extractStructuredLexicalTokens(query))
      : [];
    const hasExactStructured = structuredTokens.some(
      (token) =>
        token.exact ||
        token.compoundParts.length > 0 ||
        token.kind === "version" ||
        token.kind === "path" ||
        token.kind === "code" ||
        token.kind === "identifier" ||
        token.kind === "dotted_key" ||
        token.kind === "acronym" ||
        /[äöüß]/iu.test(token.raw),
    );
    const structuredWeighted = hasExactStructured;
    // The query is identical for every document in the batch: index its stems
    // once so each analysis pass is a single lookup per token.
    const queryIndex = buildQueryStemIndex(terms);
    // Query anchors are shared by the whole batch (`18`, `2023`, `25%`,
    // `node-3`, `v2`, `IBP`), so extract them once.
    const anchors = extractQueryAnchors(query);
    // Per-call sentence-hit scratch: one small allocation per rerank batch,
    // never mutable module state shared across requests.
    const sentenceHits = new Uint8Array(terms.length);

    const analyses = documents.map((document) =>
      analyzeDocument(document, terms, queryIndex),
    );
    const documentCount = documents.length;
    let totalLength = 0;
    for (const analysis of analyses) totalLength += analysis.tokenCount;
    const averageLength = totalLength / Math.max(1, documentCount);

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
    const externalTermIdf = (
      options as
        | (RerankCallOptions & { termIdf?: ReadonlyMap<string, number> })
        | undefined
    )?.termIdf;
    const batchIdfByTerm = new Map<string, number>();
    for (const term of terms) {
      batchIdfByTerm.set(
        term.stem,
        inverseDocumentFrequency(documentCount, documentFrequency.get(term.stem) ?? 0),
      );
    }
    const extValues: number[] = [];
    const batchValues: number[] = [];
    for (const term of terms) {
      const external = externalTermIdf?.get(term.stem);
      if (typeof external === "number" && Number.isFinite(external) && external > 0) {
        extValues.push(external);
        batchValues.push(batchIdfByTerm.get(term.stem) ?? 1);
      }
    }
    const extMean =
      extValues.length > 0 ? extValues.reduce((a, b) => a + b, 0) / extValues.length : 1;
    const batchMean =
      batchValues.length > 0
        ? batchValues.reduce((a, b) => a + b, 0) / batchValues.length
        : 1;
    for (const term of terms) {
      const external = externalTermIdf?.get(term.stem);
      const batch = batchIdfByTerm.get(term.stem) ?? 1;
      if (typeof external === "number" && Number.isFinite(external) && external > 0) {
        const extNormalized = (external / (extMean || 1)) * batchMean;
        idf.set(term.stem, (1 - EXTERNAL_IDF_MIX) * batch + EXTERNAL_IDF_MIX * extNormalized);
      } else {
        idf.set(term.stem, batch);
      }
    }

    // General EN<->DE cognate coverage over the batch. The algorithmically
    // normalized query tokens (plus compound constituents) earn a bounded lift
    // when the document carries a cognate token but not the same surface form.
    const queryCognateTokens = [
      ...new Set(
        tokenize(query).filter((token) => !isRetrievalStopword(token) && token.length >= 3),
      ),
    ];
    const germanQuery = isLikelyGermanText(query);
    // Script-aware multilingual lexical arm: CJK/Kana n-grams, canonicalized
    // Arabic/Devanagari/Cyrillic/Greek and code-switched queries. It applies
    // only when either side carries a non-ASCII code point, so pure-ASCII
    // batches keep their historical scores byte-identically.
    const queryScriptProfile = detectScriptProfile(query);
    const multilingualScriptQuery =
      queryScriptProfile.isMixed ||
      hasNonLatinScript(query) ||
      isLikelyGermanText(query);
    let queryTermsPresentInBatch = 0;
    for (let termIndex = 0; termIndex < terms.length; termIndex += 1) {
      let present = false;
      for (const analysis of analyses) {
        if (
          (analysis?.exactPositions[termIndex]?.length ?? 0) > 0 ||
          (analysis?.prefixPositions[termIndex]?.length ?? 0) > 0
        ) {
          present = true;
          break;
        }
      }
      if (present) queryTermsPresentInBatch += 1;
    }
    const batchPresence = terms.length > 0 ? queryTermsPresentInBatch / terms.length : 1;
    const bilingualCognateEnabled = options?.bilingualCognate !== false;
    const cognateEligible =
      bilingualCognateEnabled && (germanQuery || batchPresence <= 0.5);

    const results: RerankResult[] = documents.map((_, index) => {
      const analysis = analyses[index];
      const document = documents[index];
      let score =
        analysis && document !== undefined
          ? scoreDocumentForText(
              terms,
              idf,
              averageLength,
              document,
              analysis,
              queryIndex,
              anchors,
              sentenceHits,
            )
          : 0;
      if (structuredEnabled && structuredWeighted && document !== undefined) {
        const structured = scoreStructuredLexicalMatch(structuredTokens, {
          id: String(index),
          content: document,
        });
        // Additive, bounded and non-destructive: a document whose acronym or
        // exact identifier is absent keeps its base score unchanged (never a
        // 0.72x penalty), while a matched identifier/version lifts the score
        // and an explicit contradiction (wrong version / near-name sibling /
        // wrong property) applies the scorer's own bounded penalty only.
        const baseSignal = structured.exactScore;
        score = clamp01(score + 0.16 * baseSignal - 0.24 * structured.totalPenalty);
      }
      if (analysis && cognateEligible && queryCognateTokens.length > 0) {
        let matchedCognates = 0;
        for (const queryToken of queryCognateTokens) {
          let matched = false;
          for (const documentToken of analysis.cognateTokens) {
            if (documentToken === queryToken) {
              matched = true;
              break;
            }
            if (tokensShareCognate(queryToken, documentToken)) {
              matched = true;
              break;
            }
          }
          if (matched) matchedCognates += 1;
        }
        if (matchedCognates > 0 && (germanQuery || matchedCognates >= 2)) {
          const coverage = matchedCognates / queryCognateTokens.length;
          const gate = qualityGate(analysis.quality);
          score = clamp01(
            score + COGNATE_OVERLAP_GAIN * coverage * (1 - score) * gate,
          );
        }
      }
      if (analysis && document !== undefined) {
        const conversationFormStats = options?.conversationFormStats;
        const conversation = scoreConversationRecall(
          query,
          document,
          conversationFormStats !== undefined ? { formStats: conversationFormStats } : {},
        );
        if (conversation.transcript && conversation.score > 0) {
          const bounded = clamp01(score);
          score = clamp01(
            bounded +
              CONVERSATION_TURN_BLEND *
                Math.max(0, conversation.score - bounded) *
                (1 - bounded),
          );
        }
      }
      if (document !== undefined && multilingualScriptQuery) {
        const multilingual = scoreMultilingualLexicalMatch(query, document);
        if (multilingual.score > 0) {
          const bounded = clamp01(score);
          score = clamp01(
            bounded +
              MULTILINGUAL_LEXICAL_BLEND * multilingual.score * (1 - bounded),
          );
        }
      }
      return { index, score };
    });
    const lexicalModel = options?.lexicalModel;
    if (lexicalModel !== undefined && lexicalModel.stemWeights.size > 0) {
      const lexicalScores = documents.map((document, index) => {
        if (document.length === 0) return 0;
        const extraTf = lexicalModel.documentExtraTf?.[index];
        const counts =
          lexicalModel.documentCounts?.[index] ?? analyzeLexicalDocument(document);
        return lexicalBm25PlusScore(
          counts,
          lexicalModel.stemWeights,
          lexicalModel.idf,
          lexicalModel.averageWeightedLength,
          {
            ...(extraTf !== undefined ? { extraTf } : {}),
            ...(lexicalModel.delta !== undefined ? { delta: lexicalModel.delta } : {}),
          },
        );
      });
      let maxLexical = 0;
      for (const score of lexicalScores) {
        if (Number.isFinite(score) && score > maxLexical) maxLexical = score;
      }
      if (maxLexical > 0) {
        // Declarative claim/statement queries keep a larger surface-lexical
        // share; keyword/topic queries rely more on the fielded BM25+ model.
        const lexicalBlend = 1;
        for (let index = 0; index < results.length; index += 1) {
          const entry = results[index]!;
          const normalized = Math.min(1, Math.max(0, (lexicalScores[entry.index] ?? 0) / maxLexical));
          entry.score = clamp01(
            (1 - lexicalBlend) * entry.score +
              lexicalBlend * normalized,
          );
        }
      }
    }
    results.sort((a, b) => b.score - a.score || a.index - b.index);
    return typeof topN === "number" && topN > 0 ? results.slice(0, topN) : results;
  }
}

export interface OnnxRerankerPreset {
  model: string;
  /**
   * Weight precision for this preset. A repo that ships only `onnx/model.onnx`
   * (no `model_quantized.onnx`) must pin `fp32`; the default is `q8`.
   */
  dtype?: OnnxQuantization;
  /**
   * The single-label head emits raw logits through ONNX (e.g. `-2.0`, `3.5`).
   * When set, scores outside `[0, 1]` are passed through a logistic function so
   * the reranker always returns calibrated probabilities in `[0, 1]`.
   */
  applySigmoid?: boolean;
  /**
   * Maximum tokens per `(query, document)` pair passed to the tokenizer as
   * `max_length`. Bounds CPU RAM on long documents; see the preset defaults.
   */
  maxLength?: number;
  license?: string;
  note?: string;
}

export const ONNX_RERANKER_PRESETS: Record<string, OnnxRerankerPreset> = {
  "ms-marco-minilm": {
    model: "Xenova/ms-marco-MiniLM-L-6-v2",
    // BERT-style cross-encoder; 512 tokens is the trained context bound.
    maxLength: 512,
    license: "Apache-2.0",
    note: "Compact English MS MARCO cross-encoder (sequence classification).",
  },
  "bge-reranker-base": {
    model: "Xenova/bge-reranker-base",
    maxLength: 512,
    license: "MIT",
    note: "BGE-base cross-encoder reranker (single-logit sequence classification).",
  },
  "hs-rerank-1": {
    model: "hindsight-ai/hs-rerank-1",
    // Ships `onnx/model.onnx` only — the default `q8` fetch would 404.
    dtype: "fp32",
    // The HF single-label head returns raw logits through ONNX; calibrate them.
    applySigmoid: true,
    // ModernBERT supports 8,192 ctx; 2,048 bounds CPU attention memory while
    // keeping long passages useful.
    maxLength: 2048,
    license: "MIT",
    note: "Zero-key multilingual cross-encoder: 114M ModernBERT, 8,192 ctx, 8 languages.",
  },
};

/** Default max tokens per pair for custom models without a preset bound. */
const DEFAULT_ONNX_RERANK_MAX_LENGTH = 512;
/** Documents scored per ONNX forward pass. */
const DEFAULT_ONNX_RERANK_BATCH_SIZE = 16;
/**
 * Character cap per document before pair tokenization. BERT-style 512-token
 * cross-encoders otherwise pad every batch to the longest full evidence body
 * (up to ~13k chars on long conversational sessions) even though only the first 512 tokens are
 * scored. A query-focused multi-window excerpt keeps the decisive span inside
 * the budget and bounds CPU latency.
 */
const DEFAULT_ONNX_RERANK_MAX_DOC_CHARS = 800;

export interface OnnxTokenizerPairOptions {
  text_pair: string[];
  padding: boolean;
  truncation: boolean;
  max_length?: number;
}

export interface OnnxLogitsTensor {
  readonly data: ArrayLike<number>;
  readonly dims: readonly number[];
}

export interface OnnxModelOutput {
  readonly logits?: OnnxLogitsTensor;
}

/**
 * Minimal slice of the real transformers.js `text-classification` pipeline.
 *
 * In `@huggingface/transformers@3.x` the pipeline's callable `_call` does NOT
 * support `[query, document]` text pairs (`text.replaceAll is not a function`).
 * Pair scoring therefore tokenizes explicitly with `text_pair` and invokes the
 * underlying model to read `logits` directly.
 */
export interface OnnxTextClassificationPipeline {
  tokenizer(texts: string[], options: OnnxTokenizerPairOptions): unknown;
  model(inputs: unknown): Promise<OnnxModelOutput>;
}

/** Legacy callable pipeline shape accepted from older injected fakes. */
export type OnnxLegacyTextClassificationPipeline = (
  inputs: Array<[string, string]>,
  options?: Record<string, unknown>,
) => Promise<unknown>;

export type OnnxAnyRerankerPipeline =
  | OnnxTextClassificationPipeline
  | OnnxLegacyTextClassificationPipeline;

export type OnnxRerankerPipelineFactory = (
  task: "text-classification",
  model: string,
  options: Record<string, unknown>,
) => Promise<OnnxAnyRerankerPipeline>;

export interface OnnxLocalRerankerOptions {
  /** Named preset or a custom model id. Default preset: `ms-marco-minilm`. */
  preset?: string;
  /** Custom model id (overrides the preset's model). */
  model?: string;
  device?: string;
  dtype?: string;
  /** Documents per ONNX forward pass (default 16). */
  batchSize?: number;
  /** Max tokens per pair (defaults to the preset's bound, else 512). */
  maxLength?: number;
  /** Max characters per document after query-focused excerpting (default 800). */
  maxDocChars?: number;
  /** Optional ONNX Runtime session options (e.g. intraOpNumThreads). */
  sessionOptions?: Record<string, unknown>;
  /** Injectable pipeline factory for hermetic tests. */
  pipelineFactory?: OnnxRerankerPipelineFactory;
  /** Injectable dynamic module loader for hermetic missing-dependency tests. */
  loadModule?: (specifier: string) => Promise<{
    pipeline?: OnnxRerankerPipelineFactory;
    env?: OnnxTransformersEnvironment;
  }>;
  /** Fall back to `CpuCrossFeatureReranker` when ONNX is unavailable. Default `true`. */
  fallbackToCpu?: boolean;
  /** Injectable warning sink for the one-time degraded-fallback notice. */
  logger?: { warn(message: string): void };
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

/**
 * True for a pipeline exposing explicit pair tokenization + model scoring.
 * The real transformers.js pipeline is callable *and* carries these members.
 */
function isPairTokenizerPipeline(
  pipeline: OnnxAnyRerankerPipeline,
): pipeline is OnnxTextClassificationPipeline {
  const candidate = pipeline as Partial<OnnxTextClassificationPipeline>;
  return (
    typeof candidate.tokenizer === "function" && typeof candidate.model === "function"
  );
}

/** Legacy callable-pipeline row scoring (kept for older injected fakes). */
function scoreOutputGroup(group: unknown, applySigmoid: boolean): number {
  const items = Array.isArray(group) ? group : [group];
  const rows = items.filter(isClassificationRow);
  if (rows.length === 0) return 0;
  if (applySigmoid && rows.length === 1) return calibrateScore(rows[0]?.score ?? 0, true);
  const positive = rows.find((row) => /label_1|positive|relevant|true/iu.test(row.label ?? ""));
  if (positive) return calibrateScore(positive.score ?? 0, applySigmoid);
  const negative = rows.find((row) => /label_0|negative|irrelevant|false/iu.test(row.label ?? ""));
  if (negative) {
    const score = negative.score ?? 0;
    return applySigmoid ? 1 - sigmoid(score) : clamp01(1 - score);
  }
  return calibrateScore(Math.max(...rows.map((row) => row.score ?? 0)), applySigmoid);
}

/** Logistic function; `1 / (1 + e^-x)`. */
function sigmoid(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return 1 / (1 + Math.exp(-value));
}

/**
 * Maps a legacy cross-encoder probability/logit into `[0, 1]`.
 *
 * A head that emits probabilities (no `applySigmoid`) only needs the clamp.
 * A head that emits raw logits gets the logistic applied unconditionally so
 * ordering stays monotone across the `[0, 1]` boundary.
 */
function calibrateScore(value: number, applySigmoid: boolean): number {
  return applySigmoid ? sigmoid(value) : clamp01(value);
}

/**
 * Numerically-stable softmax row probabilities.
 *
 * Subtracts the row max before `exp` so large logits cannot overflow.
 * Non-finite entries contribute zero; an all-missing row scores zero.
 */
function stableSoftmaxRow(
  data: ArrayLike<number>,
  offset: number,
  count: number,
): number[] {
  let max = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < count; index += 1) {
    const value = Number(data[offset + index]);
    if (Number.isFinite(value) && value > max) max = value;
  }
  if (!Number.isFinite(max)) return new Array<number>(count).fill(0);
  let sum = 0;
  for (let index = 0; index < count; index += 1) {
    const value = Number(data[offset + index]);
    if (Number.isFinite(value)) sum += Math.exp(value - max);
  }
  if (!Number.isFinite(sum) || sum <= 0) return new Array<number>(count).fill(0);
  const probabilities = new Array<number>(count);
  for (let index = 0; index < count; index += 1) {
    const value = Number(data[offset + index]);
    probabilities[index] = Number.isFinite(value) ? Math.exp(value - max) / sum : 0;
  }
  return probabilities;
}

/**
 * Convert one tokenizer/model call's `logits` tensor into calibrated scores.
 *
 * `logits.dims = [rows, numLabels]`:
 *   - `numLabels === 1`: `sigmoid(logit)` (single-label cross-encoders such as
 *     `hs-rerank-1` and Xenova `ms-marco-MiniLM-L-6-v2`)
 *   - `numLabels === 2`: stable softmax `P(class 1)` (positive class)
 *   - `numLabels > 2`: stable softmax max-class probability
 */
function logitsToScores(output: OnnxModelOutput | undefined, expectedRows: number): number[] {
  const tensor = output?.logits;
  if (
    tensor === undefined ||
    tensor === null ||
    typeof tensor !== "object" ||
    tensor.data === undefined ||
    tensor.data === null ||
    tensor.dims === undefined ||
    tensor.dims === null ||
    tensor.dims.length < 1
  ) {
    throw new Error("OnnxLocalReranker: model returned no logits tensor");
  }
  const rows = Number(tensor.dims[0]);
  const numLabels = tensor.dims.length >= 2 ? Number(tensor.dims[1]) : 1;
  if (rows !== expectedRows) {
    throw new Error(
      `OnnxLocalReranker: model returned ${rows} score rows for ${expectedRows} query/document pairs`,
    );
  }
  if (!Number.isInteger(numLabels) || numLabels < 1) {
    throw new Error(
      `OnnxLocalReranker: model returned invalid logits dims [${Array.from(tensor.dims).join(", ")}]`,
    );
  }
  if (tensor.data.length < rows * numLabels) {
    throw new Error(
      `OnnxLocalReranker: logits data length ${tensor.data.length} does not match dims [${Array.from(tensor.dims).join(", ")}]`,
    );
  }
  const scores: number[] = new Array<number>(rows);
  for (let row = 0; row < rows; row += 1) {
    const offset = row * numLabels;
    if (numLabels === 1) {
      scores[row] = sigmoid(Number(tensor.data[offset] ?? 0));
    } else if (numLabels === 2) {
      const probabilities = stableSoftmaxRow(tensor.data, offset, 2);
      scores[row] = clamp01(probabilities[1] ?? 0);
    } else {
      const probabilities = stableSoftmaxRow(tensor.data, offset, numLabels);
      let best = 0;
      for (const probability of probabilities) {
        if (probability > best) best = probability;
      }
      scores[row] = clamp01(best);
    }
  }
  return scores;
}

/** Concise, single-line error text for degraded state and warnings. */
function errorDetailText(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    const prefix = error.name && error.name !== "Error" ? `${error.name}: ` : "";
    return `${prefix}${typeof code === "string" ? `${code}: ` : ""}${error.message}`;
  }
  if (typeof error === "object" && error !== null) {
    const record = error as { code?: unknown; message?: unknown };
    const code = typeof record.code === "string" ? `${record.code}: ` : "";
    return `${code}${String(record.message ?? error)}`;
  }
  return String(error);
}

function shortErrorDetail(error: unknown, maxLength = 300): string {
  const detail = errorDetailText(error).replace(/\s+/gu, " ").trim();
  if (detail.length <= maxLength) return detail;
  return `${detail.slice(0, maxLength - 1)}…`;
}

function isMissingOptionalDependency(error: unknown): boolean {
  const detail = errorDetailText(error);
  if (detail.includes(ONNX_RERANKER_MISSING_DEPENDENCY_MESSAGE)) return true;
  return /(?:MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|Cannot find package|Cannot find module|requires the optional '@huggingface\/transformers' package)/iu.test(
    detail,
  );
}

/**
 * Optional local CPU ONNX cross-encoder.
 *
 * Stamps `id = "onnx-rerank:<model>"` and scores real `(query, document)`
 * pairs through `pipeline.tokenizer(..., { text_pair })` + `pipeline.model()`.
 * With `fallbackToCpu` (default) a missing package or runtime scoring error
 * delegates to `CpuCrossFeatureReranker`, logs one warning, and exposes honest
 * degraded state (`degraded`, `degradedReason`, `effectiveMode: "cpu"`); with
 * `fallbackToCpu: false` it throws an error that distinguishes the two causes.
 */
export class OnnxLocalReranker implements Reranker {
  readonly id: string;
  readonly model: string;
  readonly preset?: string;
  private readonly device: string;
  private readonly dtype: string;
  private readonly applySigmoid: boolean;
  private readonly batchSize: number;
  private readonly maxLength: number;
  private readonly maxDocChars: number;
  private readonly sessionOptions?: Record<string, unknown>;
  private readonly pipelineFactory?: OnnxRerankerPipelineFactory;
  private readonly loadModule?: (specifier: string) => Promise<{
    pipeline?: OnnxRerankerPipelineFactory;
    env?: OnnxTransformersEnvironment;
  }>;
  private readonly fallbackToCpu: boolean;
  private readonly logger: { warn(message: string): void };
  private readonly cpuFallback = new CpuCrossFeatureReranker();
  private pipeline?: Promise<OnnxAnyRerankerPipeline>;
  private _degraded = false;
  private _degradedReason?: string;
  private _warnedFallback = false;

  constructor(options: OnnxLocalRerankerOptions = {}) {
    const presetName =
      options.preset && ONNX_RERANKER_PRESETS[options.preset] ? options.preset : undefined;
    const preset = presetName ? ONNX_RERANKER_PRESETS[presetName] : undefined;
    const model = options.model ?? preset?.model;
    if (!model) throw new Error("OnnxLocalReranker: a preset or model id is required");
    this.model = model;
    if (presetName) this.preset = presetName;
    this.device = options.device ?? "cpu";
    // A preset that ships only `onnx/model.onnx` pins fp32; every preset
    // without an explicit dtype keeps the historical `q8` default.
    this.dtype = preset?.dtype ?? options.dtype ?? "q8";
    this.applySigmoid = preset?.applySigmoid ?? false;
    this.batchSize =
      typeof options.batchSize === "number" &&
      Number.isFinite(options.batchSize) &&
      options.batchSize >= 1
        ? Math.floor(options.batchSize)
        : DEFAULT_ONNX_RERANK_BATCH_SIZE;
    const requestedMaxLength = options.maxLength ?? preset?.maxLength;
    this.maxLength =
      typeof requestedMaxLength === "number" &&
      Number.isFinite(requestedMaxLength) &&
      requestedMaxLength >= 1
        ? Math.floor(requestedMaxLength)
        : DEFAULT_ONNX_RERANK_MAX_LENGTH;
    const requestedMaxDocChars = options.maxDocChars;
    this.maxDocChars =
      typeof requestedMaxDocChars === "number" &&
      Number.isFinite(requestedMaxDocChars) &&
      requestedMaxDocChars >= 1
        ? Math.floor(requestedMaxDocChars)
        : DEFAULT_ONNX_RERANK_MAX_DOC_CHARS;
    this.sessionOptions = options.sessionOptions;
    this.pipelineFactory = options.pipelineFactory;
    this.loadModule = options.loadModule;
    this.fallbackToCpu = options.fallbackToCpu ?? true;
    this.logger = options.logger ?? {
      warn: (message: string) => console.warn(message),
    };
    this.id = `onnx-rerank:${this.model}`;
  }

  /** Active execution mode: `"cpu"` once ONNX has fallen back, else `"onnx"`. */
  get effectiveMode(): "cpu" | "onnx" {
    return this._degraded ? "cpu" : "onnx";
  }

  /** Mode advertised to fusion trust; matches `effectiveMode`. */
  get mode(): "cpu" | "onnx" {
    return this.effectiveMode;
  }

  /** True after ONNX scoring failed and the CPU fallback took over. */
  get degraded(): boolean {
    return this._degraded;
  }

  /** Concise reason for the degraded state, when degraded. */
  get degradedReason(): string | undefined {
    return this._degradedReason;
  }

  private async loadPipeline(): Promise<OnnxAnyRerankerPipeline> {
    if (!this.pipeline) {
      const factory =
        this.pipelineFactory ?? (await loadTransformersPipelineFactory(this.loadModule));
      this.pipeline = factory("text-classification", this.model, {
        device: this.device,
        dtype: this.dtype,
        ...(this.sessionOptions ? { session_options: this.sessionOptions } : {}),
      });
    }
    return this.pipeline;
  }

  /** Legacy callable pipeline output normaliser. */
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
    return groups.map((group) => scoreOutputGroup(group, this.applySigmoid));
  }

  private async scoreDocuments(query: string, documents: string[]): Promise<number[]> {
    const pipeline = await this.loadPipeline();
    // The real transformers.js pipeline is a *callable object* that also
    // exposes tokenizer()/model(). Its callable `_call` does not support
    // [query, document] text pairs, so prefer explicit pair tokenization when
    // both members exist and keep the callable path for legacy injected fakes.
    if (isPairTokenizerPipeline(pipeline)) {
      const scores: number[] = [];
      for (let start = 0; start < documents.length; start += this.batchSize) {
        const batch = documents.slice(start, start + this.batchSize);
        const inputs = pipeline.tokenizer(
          batch.map(() => query),
          {
            text_pair: batch,
            padding: true,
            truncation: true,
            max_length: this.maxLength,
          },
        );
        const output = await pipeline.model(inputs);
        scores.push(...logitsToScores(output, batch.length));
      }
      return scores;
    }
    if (typeof pipeline === "function") {
      const pairs: Array<[string, string]> = documents.map((document) => [query, document]);
      const output = await pipeline(pairs, { top_k: undefined });
      return this.normalizeOutput(output, pairs.length);
    }
    throw new Error(
      "OnnxLocalReranker: pipeline does not expose tokenizer()/model() for pair scoring",
    );
  }

  private errorMessage(error: unknown): string {
    const missing = isMissingOptionalDependency(error);
    const detail = shortErrorDetail(error);
    if (missing) {
      if (detail.includes("Install it with")) {
        return (
          `OnnxLocalReranker: local ONNX reranking is unavailable (${detail}) ` +
          "Set `fallbackToCpu: true` to use the built-in CPU reranker."
        );
      }
      return (
        `OnnxLocalReranker: local ONNX reranking is unavailable (${detail}). ` +
        `${ONNX_RERANKER_MISSING_DEPENDENCY_MESSAGE} ` +
        "Set `fallbackToCpu: true` to use the built-in CPU reranker."
      );
    }
    return (
      `OnnxLocalReranker: local ONNX reranking failed (${detail}). ` +
      "Set `fallbackToCpu: true` to use the built-in CPU reranker."
    );
  }

  async rerank(
    query: string,
    documents: string[],
    topN?: number,
    options?: RerankCallOptions,
  ): Promise<RerankResult[]> {
    if (documents.length === 0) return [];
    let scores: number[];
    try {
      const prepared = documents.map((document, index) =>
        extractMultiWindowExcerpt(query, document, this.maxDocChars, {
          quotes: options?.quotes?.[index],
        }),
      );
      scores = await this.scoreDocuments(query, prepared);
      // A later success clears the degraded latch so callers see honest state.
      this._degraded = false;
      this._degradedReason = undefined;
    } catch (error) {
      if (!this.fallbackToCpu) {
        throw new Error(this.errorMessage(error));
      }
      this._degraded = true;
      this._degradedReason = shortErrorDetail(error);
      if (!this._warnedFallback) {
        this._warnedFallback = true;
        this.logger.warn(
          `OnnxLocalReranker: ONNX scoring for ${this.model} failed (${this._degradedReason}); ` +
            "falling back to CpuCrossFeatureReranker (effectiveMode=cpu).",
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
  loader?: (specifier: string) => Promise<{
    pipeline?: OnnxRerankerPipelineFactory;
    env?: OnnxTransformersEnvironment;
  }>,
): Promise<OnnxRerankerPipelineFactory> {
  const moduleName = "@huggingface/transformers";
  try {
    const dynamicImport =
      loader ??
      (new Function("specifier", "return import(specifier)") as (
        specifier: string,
      ) => Promise<{
        pipeline?: OnnxRerankerPipelineFactory;
        env?: OnnxTransformersEnvironment;
      }>);
    const module = await dynamicImport(moduleName);
    if (typeof module.pipeline !== "function") {
      throw new Error("module has no `pipeline` export");
    }
    configureTransformersEnvironment(module);
    return module.pipeline;
  } catch (error) {
    if (isMissingOptionalDependency(error)) {
      throw new Error(ONNX_RERANKER_MISSING_DEPENDENCY_MESSAGE);
    }
    const detail = shortErrorDetail(error);
    throw new Error(
      `OnnxLocalReranker: failed to load '@huggingface/transformers' (${detail}). ` +
        "The package is installed but could not be initialised.",
    );
  }
}

/** True for the IDs of rerankers that run locally on CPU (built-in or ONNX). */
export function isCpuRerankerId(id: string | null | undefined): boolean {
  if (!id) return false;
  return id.startsWith("rerank:cpu-") || id.startsWith("onnx-rerank:");
}
