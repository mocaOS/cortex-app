/**
 * IDF-aware selective BM25 query terms and gated RM3 pseudo-relevance feedback.
 *
 * Two query-side lifts, both pure and deterministic:
 *
 * 1. **Selective BM25 token weighting** (`arXiv:2603.11008`). BM25 weights a
 *    term by its inverse document frequency, but the *query* still contributes
 *    every token it contains: on a small or repetitive scope, three of the
 *    five query tokens can be high-frequency phrases that every document
 *    contains, so the score difference is driven by the least discriminative
 *    part of the query. Dropping the tokens whose document frequency share is
 *    at or above a threshold keeps the score contrast (the high-IDF terms)
 *    while never removing the single most discriminative token and never
 *    emptying the query.
 *
 * 2. **Gated RM3 pseudo-relevance feedback** (Hindsight, Lavrenko & Croft's
 *    relevance model). RM3 expands a query with the highest-scoring terms of
 *    the top-`m` head:
 *
 *        p(w|R) = Σ_{d ∈ top-m} (s_d / s_max) · tf(w,d) / |d|
 *        score(w) = (λ · p(w|R) + (1-λ) · p(w|Q)) · log((N + 1) / (df + 1))
 *
 *    Feedback is *harmful* when the head is already confident: if the first
 *    result covers most of the query, the expansion only adds the drift terms
 *    a near-duplicate repeats. The gate below therefore fires on a short head,
 *    a query whose answer is an anchored surface form or a matched entity, a
 *    declarative claim query, or when coverage of the first result already
 *    reaches the threshold. Only then is RM3 allowed to add terms.
 *
 * Both routines are pure: no model, no socket, no clock, no randomness. Ties
 * break lexically, so repeated runs on the same input are byte-identical.
 */

import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";

// ---------------------------------------------------------------------------
// Part 1 — IDF-aware selective BM25 token retention
// ---------------------------------------------------------------------------

/** A token removed by {@link selectSelectiveBm25Tokens}. */
export interface DroppedHighDfToken {
  /** The token exactly as it appeared in the input list. */
  token: string;
  /** Document frequency reported by `docFreqFor`. */
  df: number;
  /** `df / totalDocs` at drop time, in `[0, 1]` for a well-formed input. */
  share: number;
}

export interface SelectiveBm25Result {
  /** Kept tokens, in input order. */
  retained: string[];
  /** Dropped tokens with the document-frequency evidence for the drop. */
  dropped: DroppedHighDfToken[];
}

export interface SelectiveBm25Input {
  tokens: readonly string[];
  /** Document frequency of one token; non-finite/negative values count as 0. */
  docFreqFor: (token: string) => number;
  /** Corpus size of the same scope `docFreqFor` counts against. */
  totalDocs: number;
  /** Drop a token at or above this `df / totalDocs` share; defaults to `0.45`. */
  highDfShare?: number;
  /** Never retain fewer than `max(2, minRetained)` tokens; defaults to `2`. */
  minRetained?: number;
}

/** Below this many tokens there is no contrast to protect: the query is kept. */
const MIN_SELECTIVE_TOKENS = 4;
/** Hard floor of {@link selectSelectiveBm25Tokens}; a 1-token query cannot be cut. */
const SELECTIVE_TOKEN_FLOOR = 2;

function finiteNonNegative(value: number, fallback = 0): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

/**
 * Drops high-document-frequency query tokens while protecting the query's
 * discriminative core.
 *
 * Rules, in order:
 *
 * - Fewer than 4 tokens, or a non-positive `totalDocs`, retains the list
 *   unchanged (there is nothing to trade against).
 * - The single lowest-DF token (the highest-IDF term, ties broken by the first
 *   occurrence) is never dropped.
 * - A token is dropped when `df / totalDocs >= highDfShare`.
 * - The retained list never falls below `max(2, minRetained)`, so a query of
 *   four ubiquitous tokens keeps two of them instead of becoming empty.
 *
 * The scan is order-preserving and deterministic: `retained` keeps input
 * order, `dropped` reports input order, and the same input yields the same
 * split on every run.
 */
export function selectSelectiveBm25Tokens(
  input: SelectiveBm25Input,
): SelectiveBm25Result {
  const tokens = Array.isArray(input.tokens) ? [...input.tokens] : [];
  const totalDocs = finiteNonNegative(input.totalDocs);
  const unchanged: SelectiveBm25Result = { retained: tokens, dropped: [] };
  if (tokens.length < MIN_SELECTIVE_TOKENS || totalDocs <= 0) return unchanged;

  const highDfShare =
    typeof input.highDfShare === "number" && Number.isFinite(input.highDfShare)
      ? Math.max(0, Math.min(1, input.highDfShare))
      : 0.45;
  const minRetained =
    typeof input.minRetained === "number" && Number.isFinite(input.minRetained)
      ? Math.floor(input.minRetained)
      : 2;
  const floor = Math.max(SELECTIVE_TOKEN_FLOOR, minRetained);

  const documentFreq = tokens.map((token) => finiteNonNegative(input.docFreqFor(token)));
  const shares = documentFreq.map((df) => Math.min(1, df / totalDocs));

  // Protect the strongest term: the lowest df, first occurrence on a tie.
  let protectedIndex = 0;
  for (let index = 1; index < documentFreq.length; index += 1) {
    if ((documentFreq[index] ?? 0) < (documentFreq[protectedIndex] ?? 0)) {
      protectedIndex = index;
    }
  }

  const retained: string[] = [];
  const dropped: DroppedHighDfToken[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";
    // Even if every remaining token is dropped, this index must still leave
    // `floor` tokens alive: kept-so-far + still-unprocessed >= floor.
    const canDrop = retained.length + (tokens.length - index - 1) >= floor;
    const isHighDf = (shares[index] ?? 0) >= highDfShare;
    if (index !== protectedIndex && isHighDf && canDrop) {
      dropped.push({
        token,
        df: documentFreq[index] ?? 0,
        share: shares[index] ?? 0,
      });
      continue;
    }
    retained.push(token);
  }
  return { retained, dropped };
}

// ---------------------------------------------------------------------------
// Part 2 — gated RM3 pseudo-relevance feedback
// ---------------------------------------------------------------------------

/** One head document offered to RM3. */
export interface Rm3HeadDocument {
  /** Full passage text; tokenized internally, stopwords removed, stemmed. */
  content: string;
  /** Retrieval/rerank score of this document; drives its relevance weight. */
  score: number;
}

export interface Rm3ExpansionInput {
  /** Query tokens in input order; duplicates are collapsed for coverage. */
  queryTokens: readonly string[];
  /** Top-ranked documents, best first or unsorted (the routine sorts). */
  head: readonly Rm3HeadDocument[];
  /** Document frequency of one token; non-finite/negative values count as 0. */
  docFreqFor: (token: string) => number;
  /** Corpus size of the same scope `docFreqFor` counts against. */
  totalDocs: number;
  /** The query names an anchored surface form (quote, code, date, number). */
  hasAnchorSurface: boolean;
  /** The query matched a named graph entity. */
  hasMatchedEntity: boolean;
  /** The query is a declarative claim (verification, not exploration). */
  isDeclarativeClaim: boolean;
  options?: Rm3ExpansionOptions;
}

export interface Rm3ExpansionOptions {
  /** Head documents used as the relevance model; defaults to `3`, max `3`. */
  m?: number;
  /** Interpolation `λ` between `p(w|R)` and `p(w|Q)`; defaults to `0.6`. */
  lambda?: number;
  /** Maximum expansion terms emitted; defaults to `6`. */
  maxTerms?: number;
  /** Skip terms in more than this share of the corpus; defaults to `0.35`. */
  maxTermDfShare?: number;
  /** Block feedback when the first result covers this much of the query; defaults to `0.55`. */
  coverageThreshold?: number;
}

export interface Rm3ExpansionResult {
  /** New terms, best first, never containing a query token. */
  expansionTerms: string[];
  /** Fraction of distinct query tokens present in `head[0].content`, in `[0, 1]`. */
  coverage1: number;
  /**
   * `true` when the expansion is actually applied. The gate returns `false`
   * with a `reason`, so a caller can always read `gated` as "did PRF run".
   */
  gated: boolean;
  /** Machine-readable decision: a gate reason or `"expanded"`. */
  reason: string;
}

const DEFAULT_RM3_HEAD = 3;
const DEFAULT_RM3_LAMBDA = 0.6;
const DEFAULT_RM3_MAX_TERMS = 6;
const DEFAULT_RM3_MAX_TERM_DF_SHARE = 0.35;
const DEFAULT_RM3_COVERAGE_THRESHOLD = 0.55;
/** A term shorter than this is a fragment, not a word. */
const RM3_MIN_TERM_LENGTH = 3;
/** A term seen in only one document cannot generalise the query. */
const RM3_MIN_TERM_DF = 2;

/**
 * Deterministic retrieval tokens of one text fragment: lowercase Unicode
 * letter/digit groups (hyphen/underscore compounds kept whole *and* split),
 * bilingual stopwords dropped, survivors reduced by {@link retrievalStem}.
 */
function prfTokens(text: string): string[] {
  const normalized = String(text ?? "")
    .normalize("NFKC")
    .toLowerCase();
  if (normalized.length === 0) return [];
  const groups = normalized.match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? [];
  const out: string[] = [];
  const push = (piece: string): void => {
    if (piece.length === 0 || isRetrievalStopword(piece)) return;
    const stem = retrievalStem(piece);
    if (stem.length === 0) return;
    out.push(stem);
  };
  for (const group of groups) {
    push(group);
    for (const part of group.split(/[-_]+/u)) push(part);
  }
  return out;
}

/** Normalizes one query token the same way the head documents are tokenized. */
function normalizeQueryToken(token: string): string {
  const lowered = String(token ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .trim();
  if (lowered.length === 0) return "";
  const tokens = prfTokens(lowered);
  const first = tokens[0];
  if (first !== undefined) return first;
  return lowered;
}

function resolveOption(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

function blockedResult(coverage1: number, reason: string): Rm3ExpansionResult {
  return { expansionTerms: [], coverage1, gated: false, reason };
}

/**
 * Gated RM3 relevance-model expansion.
 *
 * Gate reasons, checked in order (all return `gated: false` with empty terms):
 * `"no_corpus"` (`totalDocs <= 0`), `"head_too_small"` (`head < 3`),
 * `"anchor_surface"`, `"matched_entity"`, `"declarative_claim"`,
 * `"query_coverage"` (`coverage1 >= 0.55`). A successful expansion returns
 * `gated: true` and `reason: "expanded"`.
 *
 * Expansion: the top `m` (default 3) documents by score form the relevance
 * model with relative weights `s_d / s_max` (uniform when no score is
 * positive), `p(w|R) = Σ_d rel(d) · tf(w,d) / |d|`, and the final score
 * interpolates `p(w|R)` with the query model before the IDF multiplier
 * `log((N + 1) / (df + 1))`. Terms are excluded when they are query tokens,
 * stopwords, shorter than 3 characters, absent from the head, in fewer than 2
 * documents, or in more than `maxTermDfShare` of the corpus. Ties break by
 * lexical order, so the expansion is deterministic.
 */
export function buildRm3Expansion(input: Rm3ExpansionInput): Rm3ExpansionResult {
  const rawHead = Array.isArray(input.head) ? input.head : [];
  const rawQueryTokens = Array.isArray(input.queryTokens)
    ? input.queryTokens
    : [];
  const queryTokens = rawQueryTokens
    .map(normalizeQueryToken)
    .filter((token) => token.length > 0);
  const distinctQueryTokens = [...new Set(queryTokens)];
  // Seed the exclusion set with EVERY tokenized piece of every query token, not
  // just the first: a hyphenated query term ("state-of-the-art",
  // "zebra-stripe") tokenizes into pieces, and none of them may leak back out
  // as an "expansion" term.
  const queryTokenSet = new Set<string>(distinctQueryTokens);
  for (const raw of rawQueryTokens) {
    for (const piece of prfTokens(String(raw ?? ""))) queryTokenSet.add(piece);
  }

  const options = input.options ?? {};
  const m = Math.round(resolveOption(options.m, DEFAULT_RM3_HEAD, 1, DEFAULT_RM3_HEAD));
  const lambda = resolveOption(options.lambda, DEFAULT_RM3_LAMBDA, 0, 1);
  const maxTerms = Math.round(resolveOption(options.maxTerms, DEFAULT_RM3_MAX_TERMS, 0, 64));
  const maxTermDfShare = resolveOption(
    options.maxTermDfShare,
    DEFAULT_RM3_MAX_TERM_DF_SHARE,
    0,
    1,
  );
  const coverageThreshold = resolveOption(
    options.coverageThreshold,
    DEFAULT_RM3_COVERAGE_THRESHOLD,
    0,
    1,
  );

  const headTokenLists = rawHead.map((document) => prfTokens(document?.content ?? ""));
  const firstHead = headTokenLists[0] ?? [];
  const firstHeadSet = new Set(firstHead);
  let coverageHits = 0;
  for (const token of distinctQueryTokens) {
    if (firstHeadSet.has(token)) coverageHits += 1;
  }
  const coverage1 =
    distinctQueryTokens.length === 0 ? 0 : coverageHits / distinctQueryTokens.length;

  const totalDocs = finiteNonNegative(input.totalDocs);
  if (totalDocs <= 0) return blockedResult(coverage1, "no_corpus");
  if (rawHead.length < 3) return blockedResult(coverage1, "head_too_small");
  if (input.hasAnchorSurface) return blockedResult(coverage1, "anchor_surface");
  if (input.hasMatchedEntity) return blockedResult(coverage1, "matched_entity");
  if (input.isDeclarativeClaim) return blockedResult(coverage1, "declarative_claim");
  if (coverage1 >= coverageThreshold) return blockedResult(coverage1, "query_coverage");

  // Top-m head documents by score; stable on a score tie so the relevance
  // model does not depend on the caller's sort order.
  const order = rawHead.map((_, index) => index);
  order.sort((left, right) => {
    const leftScore = rawHead[left]?.score ?? 0;
    const rightScore = rawHead[right]?.score ?? 0;
    if (leftScore !== rightScore) return rightScore - leftScore;
    return left - right;
  });
  const headIndices = order.slice(0, Math.min(m, order.length));

  let maxScore = 0;
  for (const index of headIndices) {
    const score = rawHead[index]?.score ?? 0;
    if (Number.isFinite(score) && score > maxScore) maxScore = score;
  }
  const relativeWeight = (index: number): number => {
    const score = rawHead[index]?.score ?? 0;
    if (maxScore <= 0) return 1;
    if (!Number.isFinite(score) || score <= 0) return 0;
    return Math.min(1, score / maxScore);
  };

  // p(w|R): length-normalized term frequency over the weighted head.
  const relevanceModel = new Map<string, number>();
  for (const index of headIndices) {
    const weight = relativeWeight(index);
    if (weight <= 0) continue;
    const tokens = headTokenLists[index] ?? [];
    if (tokens.length === 0) continue;
    const counts = new Map<string, number>();
    for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + 1);
    for (const [token, count] of counts) {
      relevanceModel.set(
        token,
        (relevanceModel.get(token) ?? 0) + (weight * count) / tokens.length,
      );
    }
  }

  // p(w|Q): query-side term frequency over the (normalized) query tokens.
  const queryModel = new Map<string, number>();
  for (const token of queryTokens) {
    queryModel.set(token, (queryModel.get(token) ?? 0) + 1);
  }

  const scored: Array<{ token: string; score: number }> = [];
  for (const [token, relevanceProbability] of relevanceModel) {
    if (queryTokenSet.has(token)) continue;
    if (token.length < RM3_MIN_TERM_LENGTH) continue;
    if (isRetrievalStopword(token)) continue;
    const df = finiteNonNegative(input.docFreqFor(token));
    if (df < RM3_MIN_TERM_DF) continue;
    if (df / totalDocs > maxTermDfShare) continue;
    const queryProbability =
      queryTokens.length === 0 ? 0 : (queryModel.get(token) ?? 0) / queryTokens.length;
    const mixture = lambda * relevanceProbability + (1 - lambda) * queryProbability;
    const idf = Math.log((totalDocs + 1) / (df + 1));
    const score = mixture * idf;
    if (!Number.isFinite(score) || score <= 0) continue;
    scored.push({ token, score });
  }

  scored.sort((left, right) => {
    if (left.score !== right.score) return right.score - left.score;
    return left.token < right.token ? -1 : left.token > right.token ? 1 : 0;
  });

  return {
    expansionTerms: scored.slice(0, maxTerms).map((entry) => entry.token),
    coverage1,
    gated: true,
    reason: "expanded",
  };
}
