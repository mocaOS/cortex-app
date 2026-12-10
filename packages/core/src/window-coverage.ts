/**
 * Temporal window coverage and aspect-covered dedup/backfill selection.
 *
 * Three pure selection shapes that all answer the same failure mode: a ranked
 * list whose *head* is right but whose *set* is wrong.
 *
 * 1. **Eight-bucket temporal window coverage.** A knowledge-update question
 *    ("what is X now", "how did X change") is answered by the *evolution* of a
 *    fact, not by eight paraphrases of its newest version. When — and only
 *    when — the query carries a temporal cue and the candidates carry dates
 *    spanning at least a day, {@link selectWithTemporalCoverage} partitions
 *    the dated span into equal-width buckets, takes the best item per non-empty
 *    bucket in chronological bucket order (round robin), and fills the rest of
 *    the window with the untouched score order. A flat, undated or
 *    single-day candidate list passes through unchanged.
 *
 * 2. **Aspect-covered dedup with tail backfill.** Cosine dedup alone shrinks a
 *    window: it cuts to `k`, then removes near-duplicates without
 *    replacements. {@link selectAspectCoveredWithDedup} instead scores each
 *    remaining candidate by
 *
 *        coverageWeight · marginalNewFacetCoverage
 *      + relevanceWeight · normalizedScore
 *      + noveltyWeight · (1 - maxCosineToSelected)
 *
 *    skipping candidates within `threshold` cosine of anything already
 *    selected, and backfills from the tail so the window still holds `k`
 *    items. Coverage is what keeps the second unit of budget from buying a
 *    paraphrase.
 *
 * 3. **Coverage-shaped ordering.** {@link selectCoverageShaped} is the
 *    lexical-only variant: greedy marginal facet coverage over ids, returning
 *    the order plus the weighted facet coverage it achieved.
 *
 * Everything here is pure and deterministic: no model, no socket, no clock, no
 * randomness. Ties break on score, then lexical id / input index, so repeated
 * runs are byte-identical.
 */

import type { TemporalIntent } from "./temporal.ts";
import { isRetrievalStopword, retrievalStem } from "./stopwords.ts";

// ---------------------------------------------------------------------------
// Part 1 — temporal cue detection
// ---------------------------------------------------------------------------

export interface TemporalCueInput {
  /** Parsed intent, or `null` when the caller parsed nothing. */
  intent: TemporalIntent | null | undefined;
  /**
   * The query decomposition kind the caller routed on (`"temporal"`,
   * `"comparison"`, …). Echoed for traces; it does not open the window on its
   * own — only an explicit intent or a temporal cue in the query does.
   */
  decompositionKind?: string | null;
  /** Raw query text; bilingual evolution cues are matched here. */
  query: string;
}

/**
 * Bilingual temporal-evolution cues. Deliberately a single anchored regex:
 * `as of`, `before`/`after`, `since`, `used to`, `previously`, the
 * evolution/timeline vocabulary, and the German `vorher`/`damals`/`aktuell`/
 * `früher`/`seit`/`Verlauf`/`Entwicklung` family.
 */
const TEMPORAL_EVOLUTION_CUE =
  /\b(as of|before|after|since|changed|used to|previous|previously|current|currently|superseded|evolution|timeline|history|over time|earlier|later|first|last|vorher|nachher|damals|aktuell|früher|geändert|seit|verlauf|entwicklung)\b/iu;

/**
 * True when a query should be served with temporal window coverage: an
 * explicit parsed intent exists, or the query text carries a temporal
 * evolution cue. A null intent and a cue-free query return `false`, which keeps
 * the window selector a no-op for ordinary factoid questions.
 */
export function hasTemporalCue(input: TemporalCueInput): boolean {
  if (input.intent !== null && input.intent !== undefined) return true;
  return TEMPORAL_EVOLUTION_CUE.test(String(input.query ?? ""));
}

// ---------------------------------------------------------------------------
// Part 2 — eight-bucket temporal window coverage
// ---------------------------------------------------------------------------

/** Default number of equal-width buckets over the dated span. */
export const DEFAULT_TEMPORAL_BUCKETS = 8;
/** One day in milliseconds; the smallest span worth bucketing. */
export const DAY_MS = 86_400_000;

export interface TimeWindowCandidate {
  id: string;
  score: number;
  /** Inclusive anchor timestamp (epoch ms). Candidates without one are undated. */
  anchorMs?: number;
}

export interface TemporalCoverageOptions {
  /** Equal-width buckets over `[minMs, maxMs]`; defaults to `8`, clamped to 2..64. */
  buckets?: number;
  /** Minimum dated span before bucketing applies; defaults to one day. */
  minSpanMs?: number;
}

export interface TemporalCoverageResult<T> {
  /** Selected candidates: bucket round-robin first, then score-order tail. */
  order: T[];
  /**
   * `true` when the temporal window was actually applied. A pass-through
   * returns `false` (with zeroed statistics).
   */
  gated: boolean;
  /** Number of buckets used (`0` on a pass-through). */
  buckets: number;
  /** Buckets that contained at least one dated candidate. */
  filled: number;
  /** Buckets with no dated candidate. */
  emptyBuckets: number;
  /** `maxMs - minMs` of the dated candidates (`0` on a pass-through). */
  spanMs: number;
}

function resolveSlots(slots: number, fallback: number): number {
  if (slots === Number.POSITIVE_INFINITY) return fallback;
  if (typeof slots !== "number" || !Number.isFinite(slots)) return fallback;
  return Math.max(0, Math.floor(slots));
}

function compareByScoreThenId<T extends TimeWindowCandidate>(
  left: T,
  right: T,
): number {
  if (left.score !== right.score) return right.score - left.score;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/**
 * Selects a window that covers the *time span* of a dated candidate set.
 *
 * Pass-through (`gated: false`, zeroed stats, input order preserved) when:
 * fewer than two candidates carry a finite `anchorMs`, those anchors fall on
 * fewer than two distinct UTC days, or `maxMs - minMs < minSpanMs` (default one
 * day). A window that spans two days and one hour still opens: the rule is
 * "at least a full day of evolution", not "a specific day count".
 *
 * Otherwise the dated span is split into `buckets` (default 8) equal-width
 * buckets. Inside a bucket items rank by score, ties by id. One best item per
 * non-empty bucket is taken in bucket order (chronological, oldest bucket
 * first) until `slots` are filled; the remainder of the window is then filled
 * from the *original candidate order* (the caller's score order), deduplicated
 * by id. Undated candidates stay eligible for the tail, so a date-less but
 * highly relevant passage is never starved by bucketing.
 */
export function selectWithTemporalCoverage<T extends TimeWindowCandidate>(
  candidates: readonly T[],
  slots: number,
  options: TemporalCoverageOptions = {},
): TemporalCoverageResult<T> {
  const list = Array.isArray(candidates) ? [...candidates] : [];
  const bucketCount =
    typeof options.buckets === "number" && Number.isFinite(options.buckets)
      ? Math.max(2, Math.min(64, Math.floor(options.buckets)))
      : DEFAULT_TEMPORAL_BUCKETS;
  const minSpanMs =
    typeof options.minSpanMs === "number" && Number.isFinite(options.minSpanMs)
      ? Math.max(0, options.minSpanMs)
      : DAY_MS;

  const passThrough: TemporalCoverageResult<T> = {
    order: list,
    gated: false,
    buckets: 0,
    filled: 0,
    emptyBuckets: 0,
    spanMs: 0,
  };

  const limit = resolveSlots(slots, list.length);
  // `slots <= 0` selects nothing; an empty input has nothing to pass through.
  if (limit <= 0 || list.length === 0) return { ...passThrough, order: [] };

  const dated: Array<{ index: number; item: T; anchorMs: number }> = [];
  const days = new Set<number>();
  let minMs = Number.POSITIVE_INFINITY;
  let maxMs = Number.NEGATIVE_INFINITY;
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (item === undefined) continue;
    const anchorMs = item.anchorMs;
    if (typeof anchorMs !== "number" || !Number.isFinite(anchorMs)) continue;
    dated.push({ index, item, anchorMs });
    days.add(Math.floor(anchorMs / DAY_MS));
    if (anchorMs < minMs) minMs = anchorMs;
    if (anchorMs > maxMs) maxMs = anchorMs;
  }
  const spanMs = dated.length >= 2 ? maxMs - minMs : 0;
  if (dated.length < 2 || days.size < 2 || spanMs < minSpanMs) return passThrough;

  const width = spanMs / bucketCount;
  const buckets: T[][] = Array.from({ length: bucketCount }, () => []);
  for (const entry of dated) {
    const raw = width > 0 ? Math.floor((entry.anchorMs - minMs) / width) : 0;
    const bucketIndex = Math.max(0, Math.min(bucketCount - 1, raw));
    const bucket = buckets[bucketIndex];
    if (bucket !== undefined) bucket.push(entry.item);
  }
  let filled = 0;
  for (const bucket of buckets) {
    if (bucket.length === 0) continue;
    filled += 1;
    bucket.sort(compareByScoreThenId);
  }

  const emitted: T[] = [];
  const emittedIds = new Set<string>();
  for (const bucket of buckets) {
    if (emitted.length >= limit) break;
    // Drain past already-emitted duplicate ids: a duplicate at the top of a
    // bucket must not starve the bucket's next distinct candidate.
    while (bucket.length > 0) {
      const best = bucket.shift();
      if (best === undefined) continue;
      if (emittedIds.has(best.id)) continue;
      emittedIds.add(best.id);
      emitted.push(best);
      break;
    }
  }

  // Tail: the caller's score order, deduplicated by id, dated or not.
  for (const item of list) {
    if (emitted.length >= limit) break;
    if (item === undefined || emittedIds.has(item.id)) continue;
    emittedIds.add(item.id);
    emitted.push(item);
  }

  return {
    order: emitted,
    gated: true,
    buckets: bucketCount,
    filled,
    emptyBuckets: bucketCount - filled,
    spanMs,
  };
}

// ---------------------------------------------------------------------------
// Part 3 — lexical helpers shared by the aspect selectors
// ---------------------------------------------------------------------------

/** Normalizes one facet/candidate token: lowercase, strip punctuation, stem. */
function normalizedToken(token: string): string {
  const cleaned = String(token ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
  if (cleaned.length === 0) return "";
  return retrievalStem(cleaned);
}

/** Content tokens of a text fragment: stopwords dropped, survivors stemmed. */
function contentTokenSet(text: string): Set<string> {
  const normalized = String(text ?? "")
    .normalize("NFKC")
    .toLowerCase();
  const out = new Set<string>();
  if (normalized.length === 0) return out;
  const groups = normalized.match(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu) ?? [];
  const push = (piece: string): void => {
    if (piece.length === 0 || isRetrievalStopword(piece)) return;
    const stem = retrievalStem(piece);
    if (stem.length > 0) out.add(stem);
  };
  for (const group of groups) {
    push(group);
    for (const part of group.split(/[-_]+/u)) push(part);
  }
  return out;
}

/** Normalized token set of one facet. */
function facetTokenSet(tokens: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const token of tokens ?? []) {
    const key = normalizedToken(token);
    if (key.length > 0) out.add(key);
  }
  return out;
}

function cosineOfVectors(
  a: Float32Array | readonly number[] | undefined,
  b: Float32Array | readonly number[] | undefined,
): number {
  if (a === undefined || b === undefined) return 0;
  // A dimension mismatch means the vectors are not comparable at all; silently
  // truncating to `Math.min` would fabricate a similarity from a prefix.
  if (a.length !== b.length) return 0;
  const length = a.length;
  if (length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < length; index += 1) {
    const x = a[index] ?? 0;
    const y = b[index] ?? 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  const cosine = dot / Math.sqrt(normA * normB);
  if (!Number.isFinite(cosine)) return 0;
  return Math.max(-1, Math.min(1, cosine));
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function resolveWeight(
  value: number | undefined,
  fallback: number,
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

/**
 * Min-max normalizes a score list to `[0, 1]`; a flat positive window maps to
 * `1` for every item (no preference), a flat zero/negative window to `0`.
 */
function normalizeScores(values: readonly number[]): number[] {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return values.map(() => 0);
  const flatValue = max > 0 ? 1 : 0;
  const span = max - min;
  return values.map((value) => {
    if (!Number.isFinite(value)) return 0;
    if (span <= 0) return flatValue;
    return clamp01((value - min) / span);
  });
}

// ---------------------------------------------------------------------------
// Part 4 — aspect-covered dedup with tail backfill
// ---------------------------------------------------------------------------

export interface CoveringFacet {
  /** Retrieval tokens whose presence in a passage proves facet coverage. */
  tokens: readonly string[];
  /** Optional importance in `(0, 1]`; unused by the greedy per-facet count. */
  weight?: number;
}

export interface AspectCoveredInput<T> {
  facets: readonly CoveringFacet[];
  /** Passage text used for the facet-coverage estimate. */
  contentOf: (item: T) => string;
  /** Score accessor; defaults to a numeric `score` property on the item. */
  scoreOf?: (item: T) => number;
  /** Weight of marginal facet coverage; defaults to `0.45`. */
  coverageWeight?: number;
  /** Weight of the normalized score; defaults to `0.45`. */
  relevanceWeight?: number;
  /** Weight of the `1 - max cosine` novelty term; defaults to `0.10`. */
  noveltyWeight?: number;
}

export interface AspectCoveredResult<T> {
  /** Selected items: coverage/relevance/novelty order, then tail backfill. */
  selected: T[];
  /** Items appended from the tail because dedup starved the window. */
  backfilled: number;
  /** Candidates skipped at least once for being a cosine duplicate. */
  deduped: number;
}

const DEFAULT_ASPECT_COVERAGE_WEIGHT = 0.45;
const DEFAULT_ASPECT_RELEVANCE_WEIGHT = 0.45;
const DEFAULT_ASPECT_NOVELTY_WEIGHT = 0.1;
/** Float slack for "these two objective values are equal"; ties use index. */
const SELECTION_TIE_EPSILON = 1e-9;

function defaultScoreOf<T>(item: T): number {
  const value = (item as { score?: unknown } | null)?.score;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Greedy aspect-covered selection with cosine dedup and **tail backfill**.
 *
 * Candidates are scored by
 *
 *     coverageWeight · marginalNewFacetCoverage
 *   + relevanceWeight · normalizedScore
 *   + noveltyWeight · (1 - maxCosineToSelected)
 *
 * with `0.45 / 0.45 / 0.10` defaults. A candidate whose cosine to anything
 * already selected is at or above `threshold` (e.g. `0.93`) is skipped as a
 * duplicate, so the next pick buys a fresh facet instead of a paraphrase.
 *
 * Dedup alone would shrink the window; after the greedy phase exhausts the
 * non-duplicate candidates, the selector appends skipped candidates from the
 * tail in input order until `k` items are present. The result therefore holds
 * `min(k, items.length)` items whenever the input is large enough — the same
 * invariant the fusion dedup-backfill has.
 *
 * Deterministic: ties break on the input index, and the tail preserves input
 * order. Vectors may be `Float32Array` or plain number arrays; missing or
 * zero-norm vectors never count as duplicates.
 */
export function selectAspectCoveredWithDedup<T>(
  items: readonly T[],
  k: number,
  getVector: (item: T) => Float32Array | readonly number[] | undefined,
  threshold: number,
  input: AspectCoveredInput<T>,
): AspectCoveredResult<T> {
  const list = Array.isArray(items) ? [...items] : [];
  const limit = resolveSlots(k, list.length);
  if (limit <= 0 || list.length === 0) return { selected: [], backfilled: 0, deduped: 0 };

  const coverageWeight = resolveWeight(
    input.coverageWeight,
    DEFAULT_ASPECT_COVERAGE_WEIGHT,
  );
  const relevanceWeight = resolveWeight(
    input.relevanceWeight,
    DEFAULT_ASPECT_RELEVANCE_WEIGHT,
  );
  const noveltyWeight = resolveWeight(
    input.noveltyWeight,
    DEFAULT_ASPECT_NOVELTY_WEIGHT,
  );
  const scoreOf = input.scoreOf ?? defaultScoreOf<T>;
  const similarityThreshold =
    typeof threshold === "number" && Number.isFinite(threshold) ? threshold : 1;
  const facets = (input.facets ?? []).map((facet) => facetTokenSet(facet.tokens));
  const candidateTokens = list.map((item) => contentTokenSet(input.contentOf(item)));
  const normalizedScores = normalizeScores(list.map((item) => scoreOf(item)));
  const vectors = list.map((item) => getVector(item));

  const selectedIndices: number[] = [];
  const selectedSet = new Set<number>();
  const skippedDuplicates = new Set<number>();
  const facetCovered = facets.map(() => false);

  const maxCosineToSelected = (index: number): number => {
    let max = 0;
    const vector = vectors[index];
    for (const selectedIndex of selectedIndices) {
      const cosine = cosineOfVectors(vector, vectors[selectedIndex]);
      if (cosine > max) max = cosine;
    }
    return max;
  };

  const marginalCoverage = (index: number): number => {
    if (facets.length === 0) return 0;
    const tokens = candidateTokens[index] ?? new Set<string>();
    let fresh = 0;
    for (let facetIndex = 0; facetIndex < facets.length; facetIndex += 1) {
      if (facetCovered[facetIndex] === true) continue;
      const facet = facets[facetIndex];
      if (facet === undefined) continue;
      for (const token of facet) {
        if (tokens.has(token)) {
          fresh += 1;
          break;
        }
      }
    }
    return fresh / facets.length;
  };

  const objective = (index: number): number => {
    const novelty = selectedIndices.length === 0 ? 1 : 1 - maxCosineToSelected(index);
    return (
      coverageWeight * marginalCoverage(index) +
      relevanceWeight * (normalizedScores[index] ?? 0) +
      noveltyWeight * novelty
    );
  };

  while (selectedIndices.length < limit) {
    let bestIndex = -1;
    let bestValue = 0;
    for (let index = 0; index < list.length; index += 1) {
      if (selectedSet.has(index)) continue;
      if (skippedDuplicates.has(index)) continue;
      if (maxCosineToSelected(index) >= similarityThreshold) {
        skippedDuplicates.add(index);
        continue;
      }
      const value = objective(index);
      if (bestIndex === -1) {
        bestIndex = index;
        bestValue = value;
        continue;
      }
      if (value > bestValue + SELECTION_TIE_EPSILON) {
        bestIndex = index;
        bestValue = value;
        continue;
      }
      if (Math.abs(value - bestValue) <= SELECTION_TIE_EPSILON && index < bestIndex) {
        bestIndex = index;
      }
    }
    if (bestIndex === -1) break;
    selectedSet.add(bestIndex);
    selectedIndices.push(bestIndex);
    const tokens = candidateTokens[bestIndex] ?? new Set<string>();
    for (let facetIndex = 0; facetIndex < facets.length; facetIndex += 1) {
      if (facetCovered[facetIndex] === true) continue;
      const facet = facets[facetIndex];
      if (facet === undefined) continue;
      for (const token of facet) {
        if (tokens.has(token)) {
          facetCovered[facetIndex] = true;
          break;
        }
      }
    }
  }

  // Tail backfill: dedup must not shrink the window.
  let backfilled = 0;
  if (selectedIndices.length < limit) {
    for (let index = 0; index < list.length; index += 1) {
      if (selectedIndices.length >= limit) break;
      if (selectedSet.has(index)) continue;
      selectedSet.add(index);
      selectedIndices.push(index);
      backfilled += 1;
    }
  }

  return {
    selected: selectedIndices.map((index) => list[index]).filter((item): item is T => item !== undefined),
    backfilled,
    deduped: skippedDuplicates.size,
  };
}

// ---------------------------------------------------------------------------
// Part 5 — coverage-shaped ordering (lexical only)
// ---------------------------------------------------------------------------

export interface CoverageShapedCandidate {
  id: string;
  /** Retrieval score; normalized internally. */
  score?: number;
  /** Passage text; tokenized when `tokens` is absent. */
  content?: string;
  /** Explicit token list that overrides `content` tokenization. */
  tokens?: readonly string[];
}

export interface CoverageShapedInput {
  candidates: readonly CoverageShapedCandidate[];
  facets: readonly CoveringFacet[];
  /** Maximum number of ids returned. */
  slots: number;
  /** Weight of the normalized score; defaults to `0.5`. */
  relevanceWeight?: number;
  /** Weight of marginal facet coverage; defaults to `0.35`. */
  coverageWeight?: number;
  /** Weight of `1 - max Jaccard` to the selection; defaults to `0.15`. */
  noveltyWeight?: number;
}

export interface CoverageShapedResult {
  /** Selected ids in greedy order (never more than `slots`). */
  order: string[];
  /** Weighted facet coverage of the final set in `[0, 1]`. */
  coverageGain: number;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : clamp01(intersection / union);
}

/**
 * Greedy marginal-facet-coverage ordering over candidate ids.
 *
 * Pure lexical counterpart of {@link selectAspectCoveredWithDedup}: each pick
 * maximizes
 *
 *     relevanceWeight · normalizedScore
 *   + coverageWeight · marginalNewFacetCoverage
 *   + noveltyWeight · (1 - max Jaccard to selected)
 *
 * with `0.5 / 0.35 / 0.15` defaults. Duplicate ids are ignored. `coverageGain`
 * is the weighted fraction of facets the final set covers (facet `weight`,
 * default `1`), so a caller can compare the set it got against the coverage the
 * full candidate list would have reached. Ties break on score, then id.
 */
export function selectCoverageShaped(
  input: CoverageShapedInput,
): CoverageShapedResult {
  const candidates = Array.isArray(input.candidates) ? input.candidates : [];
  const facets = (input.facets ?? []).map((facet) => ({
    tokens: facetTokenSet(facet.tokens),
    weight:
      typeof facet.weight === "number" && Number.isFinite(facet.weight) && facet.weight > 0
        ? facet.weight
        : 1,
  }));
  const limit = resolveSlots(input.slots, candidates.length);
  const relevanceWeight = resolveWeight(input.relevanceWeight, 0.5);
  const coverageWeight = resolveWeight(input.coverageWeight, 0.35);
  const noveltyWeight = resolveWeight(input.noveltyWeight, 0.15);
  if (limit <= 0 || candidates.length === 0) {
    return { order: [], coverageGain: 0 };
  }

  const candidateTokens = candidates.map((candidate) =>
    Array.isArray(candidate.tokens)
      ? facetTokenSet(candidate.tokens)
      : contentTokenSet(candidate.content ?? ""),
  );
  const normalizedScores = normalizeScores(
    candidates.map((candidate) =>
      typeof candidate.score === "number" && Number.isFinite(candidate.score)
        ? candidate.score
        : 0,
    ),
  );
  const covered = facets.map(() => false);
  const order: string[] = [];
  const selected = new Set<string>();
  const chosenIndices = new Set<number>();

  const marginals = candidates.map((_, index) => {
    const tokens = candidateTokens[index] ?? new Set<string>();
    let fresh = 0;
    for (let facetIndex = 0; facetIndex < facets.length; facetIndex += 1) {
      if (covered[facetIndex] === true) continue;
      const facet = facets[facetIndex];
      if (facet === undefined) continue;
      for (const token of facet.tokens) {
        if (tokens.has(token)) {
          fresh += 1;
          break;
        }
      }
    }
    return facets.length === 0 ? 0 : fresh / facets.length;
  });

  const maxJaccardToSelected = (index: number): number => {
    let max = 0;
    for (const chosenIndex of chosenIndices) {
      const similarity = jaccard(
        candidateTokens[index] ?? new Set<string>(),
        candidateTokens[chosenIndex] ?? new Set<string>(),
      );
      if (similarity > max) max = similarity;
    }
    return max;
  };

  while (order.length < limit) {
    let bestIndex = -1;
    let bestValue = 0;
    let bestId = "";
    for (let index = 0; index < candidates.length; index += 1) {
      if (chosenIndices.has(index)) continue;
      const candidate = candidates[index];
      if (candidate === undefined || selected.has(candidate.id)) continue;
      const novelty = chosenIndices.size === 0 ? 1 : 1 - maxJaccardToSelected(index);
      const value =
        relevanceWeight * (normalizedScores[index] ?? 0) +
        coverageWeight * (marginals[index] ?? 0) +
        noveltyWeight * novelty;
      const better =
        bestIndex === -1 ||
        value > bestValue + SELECTION_TIE_EPSILON ||
        (Math.abs(value - bestValue) <= SELECTION_TIE_EPSILON &&
          (candidate.id < bestId ||
            (candidate.id === bestId && index < bestIndex)));
      if (better) {
        bestIndex = index;
        bestValue = value;
        bestId = candidate.id;
      }
    }
    if (bestIndex === -1) break;
    const candidate = candidates[bestIndex];
    if (candidate === undefined) break;
    chosenIndices.add(bestIndex);
    selected.add(candidate.id);
    order.push(candidate.id);
    const tokens = candidateTokens[bestIndex] ?? new Set<string>();
    for (let facetIndex = 0; facetIndex < facets.length; facetIndex += 1) {
      if (covered[facetIndex] === true) continue;
      const facet = facets[facetIndex];
      if (facet === undefined) continue;
      for (const token of facet.tokens) {
        if (tokens.has(token)) {
          covered[facetIndex] = true;
          break;
        }
      }
    }
  }

  let totalWeight = 0;
  let coveredWeight = 0;
  for (let facetIndex = 0; facetIndex < facets.length; facetIndex += 1) {
    const facet = facets[facetIndex];
    if (facet === undefined) continue;
    totalWeight += facet.weight;
    if (covered[facetIndex] === true) coveredWeight += facet.weight;
  }
  const coverageGain = totalWeight > 0 ? clamp01(coveredWeight / totalWeight) : 0;
  return { order, coverageGain };
}
