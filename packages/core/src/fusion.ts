/**
 * Score-calibrated convex-combination fusion and reranker trust calibration.
 *
 * The Graph-Bridge-Aware RRF blend in `engine.ts` is deliberately *rank-only*:
 * `1 / (k + rank + 1)` is scale-free, so it never lets a confident score
 * overwhelm the graph legs, and it never needs per-model calibration. That is
 * the correct default for the built-in CPU reranker (`CpuCrossFeatureReranker`)
 * whose scores are heuristic and not comparable across queries.
 *
 * A neural cross-encoder (GPU/ONNX) is a different instrument. Its output is a
 * calibrated relevance probability — or a raw logit that maps to one via a
 * sigmoid — so throwing that confidence away and keeping only the *order*
 * wastes the strongest signal in the pipeline: a window head of near-identical
 * scores then outranks an item the model scored 0.95 because the head happened
 * to arrive at rank 0 in the pre-rerank pool.
 *
 * Bruch, Gai & Ingber, "An Analysis of Fusion Functions for Hybrid Retrieval"
 * (ACM TOIS 2023, arXiv:2210.11934) show that when the individual retriever
 * scores are calibrated, the convex combination
 *
 *     score = alpha * norm(retrieval) + (1 - alpha) * norm(rerank)
 *
 * dominates rank-only fusion such as RRF — but that it *loses* to RRF when the
 * inputs are uncalibrated. Hence two profiles:
 *
 * - `"cpu"` (or unset): rank-only RRF, byte-for-byte the engine's current
 *   Graph-Bridge-Aware blend, including PPR/hop bridge protection.
 * - `"gpu"` / `"onnx"`: convex combination over calibrated `rrNorm` and
 *   `preNorm` scores, with PPR/hop bridge terms that decay smoothly instead of
 *   switching off at a rank threshold.
 *
 * One invariant matters for the engine's `minRelevance` abstention floor:
 * `blendPostRerank` only *reorders* candidates. It never writes the blended
 * score back onto `candidate.score`, so the post-rerank abstention check keeps
 * reading the pre-rerank fused relevance. Writing a 0.68-weighted cross-encoder
 * probability there would let the reranker silently defeat the floor.
 */

export type RerankerMode = "gpu" | "onnx" | "cpu";

export interface RerankerFusionProfile {
  mode: RerankerMode;
  /** `true` for neural cross-encoders whose scores are calibrated probabilities. */
  useCalibratedScores: boolean;
  rerankWeight: number;
  preWeight: number;
  pprWeight: number;
  pprSupportWeight: number;
  hopWeight: number;
  /** PPR ranks below this are graph bridges and keep the full PPR weight. */
  pprBridgeTopRank: number;
  /** PPR ranks below this keep the support weight; beyond it contributes nothing. */
  pprBridgeSupportRank: number;
  rrfK: number;
}

type FusionProfileBody = Omit<RerankerFusionProfile, "mode">;

/**
 * Neural cross-encoder profile: the cross-encoder becomes the dominant arm
 * (0.68) because it is the only signal that actually reads `(query, passage)`.
 * Pre-rerank rank and the graph legs stay as a minority tie-breaker, so a
 * confident model decision can still override a stale pre-rerank head while a
 * single-passage model can never fully erase the graph bridge.
 */
const NEURAL_FUSION_PROFILE: FusionProfileBody = {
  useCalibratedScores: true,
  rerankWeight: 0.68,
  preWeight: 0.2,
  pprWeight: 0.14,
  pprSupportWeight: 0.06,
  hopWeight: 0.18,
  pprBridgeTopRank: 3,
  pprBridgeSupportRank: 8,
  rrfK: 20,
};

/**
 * Rank-only profile: exactly the engine's Graph-Bridge-Aware RRF weights. Used
 * for the built-in CPU reranker and for any model whose score scale we cannot
 * trust across queries, where convex combination would amplify miscalibration.
 */
const RANK_ONLY_FUSION_PROFILE: FusionProfileBody = {
  useCalibratedScores: false,
  rerankWeight: 0.4,
  preWeight: 0.35,
  pprWeight: 0.25,
  pprSupportWeight: 0.1,
  hopWeight: 0.25,
  pprBridgeTopRank: 3,
  pprBridgeSupportRank: 8,
  rrfK: 20,
};

export function rerankerFusionProfile(mode: RerankerMode = "cpu"): RerankerFusionProfile {
  if (mode === "gpu" || mode === "onnx") {
    return { mode, ...NEURAL_FUSION_PROFILE };
  }
  return { mode, ...RANK_ONLY_FUSION_PROFILE };
}

function resolveProfile(
  mode: RerankerMode | undefined,
  override: Partial<RerankerFusionProfile> | undefined,
): RerankerFusionProfile {
  const base = rerankerFusionProfile(mode);
  return override === undefined ? base : { ...base, ...override };
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function sigmoid(value: number): number {
  return 1 / (1 + Math.exp(-value));
}

/**
 * Min-max normalise a score map into `[0, 1]`.
 *
 * Non-finite entries cannot participate in an ordering, so they normalise to
 * `0` rather than poisoning the min/max with `NaN`/`Infinity`. A map whose
 * finite scores are all equal has no span; a positive constant is treated as
 * "everything is maximally good" (`1`) and a zero/negative constant as `0`.
 */
export function minMaxNormalize(scores: ReadonlyMap<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  if (scores.size === 0) return out;

  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of scores.values()) {
    if (!Number.isFinite(value)) continue;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (min === Number.POSITIVE_INFINITY) {
    for (const key of scores.keys()) out.set(key, 0);
    return out;
  }

  const span = max - min;
  if (span === 0) {
    const flat = max > 0 ? 1 : 0;
    for (const [key, value] of scores) out.set(key, Number.isFinite(value) ? flat : 0);
    return out;
  }

  for (const [key, value] of scores) {
    out.set(key, Number.isFinite(value) ? (value - min) / span : 0);
  }
  return out;
}

/** Weight on the raw calibrated score; the rest rides on cross-query spread. */
const CALIBRATED_RAW_BLEND = 0.7;
const CALIBRATED_MINMAX_BLEND = 0.3;

/**
 * Calibrate cross-encoder outputs into a bounded `[0, 1]` relevance scale.
 *
 * Min-max alone would destroy absolute confidence: a window of `[0.10, 0.12]`
 * contains nothing relevant but maps to `[0, 1]`. Raw probability alone would
 * destroy relative confidence: a window of `[0.62, 0.61]` keeps a 0.01 gap that
 * is far too fine to break a rank-fusion tie. The blend keeps both — 70% of the
 * absolute probability, 30% of the within-window spread.
 *
 * Raw logits (any value outside `[0, 1]`, e.g. `+6.2` / `-4.1`) are pushed
 * through a sigmoid first; the sigmoid is monotone, so ordering is preserved
 * while the unbounded logit space becomes a probability space.
 */
export function normalizeRerankScores(
  entries: ReadonlyArray<{ index: number; score: number }>,
): Map<number, number> {
  const out = new Map<number, number>();
  const finite: Array<{ index: number; score: number }> = [];
  const seen = new Set<number>();
  for (const entry of entries) {
    if (!Number.isFinite(entry.index) || !Number.isFinite(entry.score)) continue;
    // First occurrence wins, matching the engine's rerank-order semantics.
    if (seen.has(entry.index)) continue;
    seen.add(entry.index);
    finite.push({ index: entry.index, score: entry.score });
  }
  if (finite.length === 0) return out;

  const probabilityCalibrated = finite.every((entry) => entry.score >= 0 && entry.score <= 1);
  const shaped = finite.map((entry) => ({
    index: entry.index,
    score: probabilityCalibrated ? clamp01(entry.score) : sigmoid(entry.score),
  }));

  const raw = new Map<string, number>();
  for (const entry of shaped) raw.set(String(entry.index), entry.score);
  const spread = minMaxNormalize(raw);

  for (const entry of shaped) {
    const rankSpread = spread.get(String(entry.index)) ?? 0;
    out.set(
      entry.index,
      clamp01(CALIBRATED_RAW_BLEND * entry.score + CALIBRATED_MINMAX_BLEND * rankSpread),
    );
  }
  return out;
}

export interface PostRerankCandidate {
  id: string;
  score: number;
}

export interface PostRerankBlendInput<T extends PostRerankCandidate> {
  window: readonly T[];
  rerankResults: ReadonlyArray<{ index: number; score: number }>;
  pprRankById: ReadonlyMap<string, number>;
  hopDiscoveryRank: ReadonlyMap<string, number>;
  mode?: RerankerMode;
  profileOverride?: Partial<RerankerFusionProfile>;
}

/**
 * Reorder a post-rerank window with either the rank-only Graph-Bridge-Aware RRF
 * blend (CPU) or the score-calibrated convex combination (GPU/ONNX).
 *
 * `index` in `rerankResults` is the position of the document inside `window`,
 * matching the reranker contract. `pprRankById` / `hopDiscoveryRank` are
 * 0-based ranks from the graph legs.
 *
 * Returns new ordering over the *same* candidate objects; `candidate.score` is
 * never mutated so the downstream `minRelevance` abstention floor still sees
 * the pre-rerank fused relevance.
 */
export function blendPostRerank<T extends PostRerankCandidate>(
  input: PostRerankBlendInput<T>,
): T[] {
  const { window, rerankResults, pprRankById, hopDiscoveryRank } = input;
  if (window.length === 0) return [];

  const profile = resolveProfile(input.mode, input.profileOverride);
  const rrfTerm = (rank: number): number => 1 / (profile.rrfK + rank + 1);
  const pprWeightFor = (rank: number): number => {
    if (rank < profile.pprBridgeTopRank) return profile.pprWeight;
    if (rank < profile.pprBridgeSupportRank) return profile.pprSupportWeight;
    return 0;
  };

  if (!profile.useCalibratedScores) {
    // Rank-only path: reproduces the engine's blend exactly, including the
    // `window.length` pseudo-rank for documents the reranker did not return.
    const rerankOrder = new Map<number, number>();
    rerankResults.forEach((entry, rank) => {
      if (!Number.isFinite(entry.index)) return;
      if (!rerankOrder.has(entry.index)) rerankOrder.set(entry.index, rank);
    });
    return window
      .map((candidate, preRank) => {
        const rerankRank = rerankOrder.get(preRank);
        let blended =
          profile.rerankWeight * rrfTerm(rerankRank ?? window.length) +
          profile.preWeight * rrfTerm(preRank);
        const pprRank = pprRankById.get(candidate.id);
        if (pprRank !== undefined) blended += pprWeightFor(pprRank) * rrfTerm(pprRank);
        const hopRank = hopDiscoveryRank.get(candidate.id);
        if (hopRank !== undefined) blended += profile.hopWeight * rrfTerm(hopRank);
        return { candidate, preRank, blended };
      })
      .sort((a, b) => b.blended - a.blended || a.preRank - b.preRank)
      .map((entry) => entry.candidate);
  }

  const rerankNorm = normalizeRerankScores(rerankResults);

  // Pre-rerank relevance is min-max normalised per window (scores from a single
  // hybrid pass are at least comparable *within* the query) and averaged 50/50
  // with a smooth rank prior. Without the prior, near-identical pre-rerank
  // scores would min-max into a misleading 0/1 spread; with only the prior we
  // would be back to rank-only fusion and lose real score gaps.
  const preRaw = new Map<string, number>();
  window.forEach((candidate, preRank) => preRaw.set(String(preRank), candidate.score));
  const preNorm = minMaxNormalize(preRaw);

  return window
    .map((candidate, preRank) => {
      const rerankScore = rerankNorm.get(preRank) ?? 0;
      const preSpread = preNorm.get(String(preRank)) ?? 0;
      const preRankPrior = 1 / (1 + preRank * 0.25);
      const preScore = 0.5 * preSpread + 0.5 * preRankPrior;

      let blended = profile.rerankWeight * rerankScore + profile.preWeight * preScore;
      const pprRank = pprRankById.get(candidate.id);
      if (pprRank !== undefined) {
        blended += pprWeightFor(pprRank) * (1 / (1 + pprRank * 0.35));
      }
      const hopRank = hopDiscoveryRank.get(candidate.id);
      if (hopRank !== undefined) {
        blended += profile.hopWeight * (1 / (1 + hopRank * 0.35));
      }
      return { candidate, preRank, blended };
    })
    .sort((a, b) => b.blended - a.blended || a.preRank - b.preRank)
    .map((entry) => entry.candidate);
}

// ---- Wave 34: interior-supervised fusion for uncalibrated pre-rerank arms ----

/**
 * Z-score standardise a score window and map it through a logistic into the
 * *interior* of `(0, 1)`.
 *
 * `minMaxNormalize` is rank-preserving but not gap-preserving: it forces the
 * window's best item to `1` and its worst to `0` even when the underlying
 * scores differ by `0.003` (`0.033 vs 0.030`). That is exactly the failure
 * RidgeRank (arXiv:2609.34192, Prop 1) describes for uncalibrated RRF arms: the
 * fusion then treats a noise-level gap as certainty and lets the reranker
 * overrule real pre-rerank coverage.
 *
 * Z-scores keep the size of the gap (in standard deviations) and the logistic
 * keeps every value strictly inside `(0, 1)`, so no single arm can own an
 * endpoint. A flat window (population `std < 1e-9`) or fewer than two values
 * carries no ordering evidence and returns the neutral `0.5`.
 */
export function zScoreNormalize(values: readonly number[]): number[] {
  const out: number[] = new Array<number>(values.length).fill(0.5);
  if (values.length <= 1) return out;

  let count = 0;
  let sum = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    count += 1;
    sum += value;
  }
  if (count <= 1) return out;
  const mean = sum / count;
  let squared = 0;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    const delta = value - mean;
    squared += delta * delta;
  }
  const std = Math.sqrt(squared / count);
  if (!(std >= 1e-9)) return out;

  // Keep the logistic strictly inside `(0, 1)`: `Math.exp(-740)` underflows to
  // zero, which would round a huge but finite z-score to exactly `1`.
  const interiorMin = 1e-12;
  const interiorMax = 1 - 1e-12;
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === undefined || !Number.isFinite(value)) continue;
    const logistic = sigmoid((value - mean) / std);
    out[index] = Math.min(interiorMax, Math.max(interiorMin, logistic));
  }
  return out;
}

/**
 * Pearson correlation of two aligned score windows in `[-1, 1]`.
 *
 * This is the observable, label-free "interior agreement" signal the adaptive
 * rerank weight reads: no relevance labels, no model-specific calibration,
 * just whether the reranker and the pre-rerank arms order the same window the
 * same way. Degenerate input (fewer than three pairs, mismatched length,
 * non-finite values, zero variance) carries no agreement evidence and returns
 * `0`, which the weight policy treats as "disagreement / unknown".
 */
export function pearsonCorrelation(xs: readonly number[], ys: readonly number[]): number {
  // Pearson correlation is defined on *paired* samples: a length mismatch is
  // degenerate evidence, not an implicit prefix correlation.
  if (xs.length !== ys.length) return 0;
  const length = xs.length;
  if (length < 3) return 0;
  let sumX = 0;
  let sumY = 0;
  for (let index = 0; index < length; index += 1) {
    const x = xs[index];
    const y = ys[index];
    if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) return 0;
    sumX += x;
    sumY += y;
  }
  const meanX = sumX / length;
  const meanY = sumY / length;
  let covariance = 0;
  let varianceX = 0;
  let varianceY = 0;
  for (let index = 0; index < length; index += 1) {
    const dx = (xs[index] ?? meanX) - meanX;
    const dy = (ys[index] ?? meanY) - meanY;
    covariance += dx * dy;
    varianceX += dx * dx;
    varianceY += dy * dy;
  }
  if (varianceX <= 1e-18 || varianceY <= 1e-18) return 0;
  const rho = covariance / Math.sqrt(varianceX * varianceY);
  if (!Number.isFinite(rho)) return 0;
  return Math.max(-1, Math.min(1, rho));
}

export interface AdaptiveRerankWeightBounds {
  min?: number;
  max?: number;
  base?: number;
  slope?: number;
}

/** Defaults for a *pointwise, uncalibrated* pre-rerank arm (RidgeRank, R3 A4). */
const ADAPTIVE_WEIGHT_DEFAULT_BASE = 0.5;
const ADAPTIVE_WEIGHT_DEFAULT_SLOPE = 0.22;
const ADAPTIVE_WEIGHT_DEFAULT_MIN = 0.45;
const ADAPTIVE_WEIGHT_DEFAULT_MAX = 0.72;

/**
 * Agreement-adaptive rerank weight for an uncalibrated pre-rerank arm.
 *
 * `weight = clamp(base + slope * max(0, rho), min, max)` with defaults
 * `base = 0.50`, `slope = 0.22`, `min = 0.45`, `max = 0.72`.
 *
 * When the reranker and the pre-rerank ordering disagree (`rho ≈ 0`) the
 * pre-rerank coverage keeps at least its `0.50` share; when they agree
 * (`rho → 1`) the reranker may grow to `0.72`, never `1.0`. The brief's
 * `-6.8 pp` Tier B regression on `crossdoc_synthesis` came from a
 * min-max-amplified, pointwise rerank arm taking over the window; an interior
 * ceiling keeps the graph/coverage legs alive even for a confident reranker.
 */
export function adaptiveRerankWeight(
  preScores: readonly number[],
  rerankScores: readonly number[],
  bounds: AdaptiveRerankWeightBounds = {},
): number {
  const base =
    bounds.base !== undefined && Number.isFinite(bounds.base)
      ? bounds.base
      : ADAPTIVE_WEIGHT_DEFAULT_BASE;
  const slope =
    bounds.slope !== undefined && Number.isFinite(bounds.slope)
      ? bounds.slope
      : ADAPTIVE_WEIGHT_DEFAULT_SLOPE;
  const requestedMin =
    bounds.min !== undefined && Number.isFinite(bounds.min)
      ? bounds.min
      : ADAPTIVE_WEIGHT_DEFAULT_MIN;
  const requestedMax =
    bounds.max !== undefined && Number.isFinite(bounds.max)
      ? bounds.max
      : ADAPTIVE_WEIGHT_DEFAULT_MAX;
  // Normalise an inverted range (`min > max`) instead of returning `NaN` or
  // silently ignoring one bound; every result stays inside the sorted bounds.
  const min = Math.min(requestedMin, requestedMax);
  const max = Math.max(requestedMin, requestedMax);
  const rho = pearsonCorrelation(preScores, rerankScores);
  const weight = base + slope * Math.max(0, rho);
  return Math.min(max, Math.max(min, weight));
}

export interface BlendUncalibratedRerankOptions {
  /** Optional PPR scores, aligned with `preScores`, as a bounded tie-break. */
  pprScores?: readonly number[];
  /** Optional hop-discovery scores, aligned with `preScores`, as a tie-break. */
  hopScores?: readonly number[];
  /** Optional upper bound for the adaptive rerank weight (`<= 0.72` by default). */
  maxRerankWeight?: number;
}

export interface BlendUncalibratedRerankResult {
  scores: number[];
  rerankWeight: number;
  correlation: number;
}

/** Bounded tie-break weights: graph legs may nudge, never own the window. */
const BLEND_PPR_TIEBREAK_WEIGHT = 0.06;
const BLEND_HOP_TIEBREAK_WEIGHT = 0.05;

/**
 * Blend z-score-standardised pre-rerank and rerank arms with the adaptive
 * interior weight, plus optional bounded PPR/hop tie-breaks.
 *
 * All terms are already in `(0, 1)`; the sum is divided by the total weight so
 * the result stays bounded, and every returned value is finite (non-finite
 * inputs normalise to the neutral `0.5`). The pre-rerank arm always keeps at
 * least `1 - maxWeight` of the blend, which is the coverage protection the
 * min-max path lost.
 */
export function blendUncalibratedRerank(
  preScores: readonly number[],
  rerankScores: readonly number[],
  options: BlendUncalibratedRerankOptions = {},
): BlendUncalibratedRerankResult {
  const length = Math.max(preScores.length, rerankScores.length);
  const correlation = pearsonCorrelation(preScores, rerankScores);
  if (length === 0) {
    return { scores: [], rerankWeight: adaptiveRerankWeight(preScores, rerankScores), correlation };
  }

  const maxWeight =
    options.maxRerankWeight !== undefined && Number.isFinite(options.maxRerankWeight)
      ? Math.min(1, Math.max(0, options.maxRerankWeight))
      : undefined;
  let rerankWeight = adaptiveRerankWeight(preScores, rerankScores);
  if (maxWeight !== undefined) rerankWeight = Math.min(rerankWeight, maxWeight);
  rerankWeight = Math.min(1, Math.max(0, rerankWeight));

  const preNorm = zScoreNormalize(preScores);
  const rerankNorm = zScoreNormalize(rerankScores);
  const pprNorm = options.pprScores ? zScoreNormalize(options.pprScores) : undefined;
  const hopNorm = options.hopScores ? zScoreNormalize(options.hopScores) : undefined;

  const pprWeight = pprNorm ? BLEND_PPR_TIEBREAK_WEIGHT : 0;
  const hopWeight = hopNorm ? BLEND_HOP_TIEBREAK_WEIGHT : 0;
  const totalWeight = 1 + pprWeight + hopWeight;

  const scores: number[] = new Array<number>(length);
  for (let index = 0; index < length; index += 1) {
    const pre = preNorm[index] ?? 0.5;
    const rerank = rerankNorm[index] ?? 0.5;
    let blended = (1 - rerankWeight) * pre + rerankWeight * rerank;
    if (pprNorm) blended += pprWeight * (pprNorm[index] ?? 0.5);
    if (hopNorm) blended += hopWeight * (hopNorm[index] ?? 0.5);
    const normalized = blended / totalWeight;
    scores[index] = Number.isFinite(normalized) ? normalized : 0.5;
  }
  return { scores, rerankWeight, correlation };
}

export interface CosineDedupSelection<T> {
  selected: T[];
  dropped: number;
}

/** Optional canonical-over-paraphrase + on-topic backfill controls (Wave 40C). */
export interface CosineDedupOptions<T> {
  /**
   * Called when `candidate` is a near-duplicate of an already-selected
   * `incumbent`. Returning `true` swaps `candidate` into the incumbent's slot
   * instead of dropping it, so a richer canonical document never loses to a
   * shorter paraphrase stub that merely ranked one slot ahead.
   */
  preferReplacement?: (incumbent: T, candidate: T) => boolean;
  /**
   * Gates *tail* candidates (position `>= k` in the input list). When it
   * returns `false` a tail candidate is skipped, so backfilling the slot a
   * near-duplicate consumed never pulls an off-domain document from deep in
   * the list into the window.
   */
  canBackfill?: (candidate: T) => boolean;
}

function cosineOfVectors(
  a: Float32Array | readonly number[],
  b: Float32Array | readonly number[],
): number {
  const length = Math.min(a.length, b.length);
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
  return Number.isFinite(cosine) ? Math.max(-1, Math.min(1, cosine)) : 0;
}

/**
 * Greedy cosine-dedup selection that **backfills from the tail**.
 *
 * The historical post-`k` dedup shrank `k = 10` windows to 6–9 items: it cut
 * the window to `k`, then removed near-duplicates without replacements. This
 * selector walks the *whole* candidate list in order, skips an item only when
 * its cosine similarity to an already-selected item is `>= threshold`, and
 * keeps scanning until `selected.length === k` or the list is exhausted.
 *
 * Items without a vector are not comparable and are always selectable;
 * `dropped` counts only real near-duplicate skips. `k = Infinity` keeps the
 * whole list (still deduplicated), `threshold = Infinity` disables dedup, and
 * an inverted/invalid bound never yields `NaN`. Deterministic and
 * allocation-light (one cosine pass per candidate against the selected set).
 */
export function selectWithCosineDedupAndBackfill<T>(
  items: readonly T[],
  k: number,
  getVector: (item: T) => Float32Array | readonly number[] | undefined,
  threshold: number,
  options: CosineDedupOptions<T> = {},
): CosineDedupSelection<T> {
  const selected: T[] = [];
  let limit: number;
  if (k === Number.POSITIVE_INFINITY) {
    // "Keep everything": the selector still dedups, but exhausts the input.
    limit = items.length;
  } else if (!Number.isFinite(k) || k <= 0) {
    return { selected, dropped: 0 };
  } else {
    limit = Math.floor(k);
  }
  // `threshold === Infinity` disables dedup: cosine is bounded by 1, so
  // `cosine >= Infinity` is never true and no pair is dropped.
  const similarityThreshold = Number.isFinite(threshold)
    ? threshold
    : threshold === Number.POSITIVE_INFINITY
      ? Number.POSITIVE_INFINITY
      : 1;

  const vectors: Array<Float32Array | readonly number[] | undefined> = [];
  let dropped = 0;
  for (let index = 0; index < items.length; index += 1) {
    if (selected.length >= limit) break;
    const item = items[index] as T;
    // A candidate past the cut is a *tail backfill*: only the callers that pass
    // `canBackfill` restrict which tail passages may refill a deduped slot.
    if (
      index >= limit &&
      options.canBackfill !== undefined &&
      !options.canBackfill(item)
    ) {
      continue;
    }
    const vector = getVector(item);
    if (vector === undefined || vector.length === 0) {
      selected.push(item);
      vectors.push(undefined);
      continue;
    }
    let duplicateIndex = -1;
    for (let accepted = 0; accepted < vectors.length; accepted += 1) {
      const reference = vectors[accepted];
      if (reference === undefined) continue;
      if (cosineOfVectors(vector, reference) >= similarityThreshold) {
        duplicateIndex = accepted;
        break;
      }
    }
    if (duplicateIndex >= 0) {
      const incumbent = selected[duplicateIndex] as T;
      // The replacement must stay pairwise-distinct from every *other*
      // already-selected item: a candidate that is also a near-duplicate of a
      // different incumbent cannot take this slot without breaking the
      // dedup invariant.
      const duplicatesOther =
        vectors.some((reference, index) => {
          if (index === duplicateIndex || reference === undefined) return false;
          return cosineOfVectors(vector, reference) >= similarityThreshold;
        });
      if (!duplicatesOther && options.preferReplacement?.(incumbent, item) === true) {
        // Canonical-over-paraphrase: the richer candidate takes the slot the
        // shorter near-duplicate incumbent held; nothing is dropped.
        selected[duplicateIndex] = item;
        vectors[duplicateIndex] = vector;
      } else {
        dropped += 1;
      }
      continue;
    }
    selected.push(item);
    vectors.push(vector);
  }
  return { selected, dropped };
}

export interface ConvexPreRerankInput {
  bm25Scores: ReadonlyMap<string, number>;
  denseScores: ReadonlyMap<string, number>;
  /** `true` only when the embedding model exposes a calibrated cosine scale. */
  denseCalibrated: boolean;
  /** Dense arm weight; defaults to 0.58 for calibrated neural dense. */
  alphaDense?: number;
  /** Bonus scale; defaults to 0.04 so it integrates cleanly on the RRF scale. */
  scale?: number;
}

/** Default dense weight for a calibrated neural embedding model. */
const CONVEX_DEFAULT_ALPHA = 0.58;
/** Default bonus scale: an RRF term at k=20 is ~1/21 = 0.048. */
const CONVEX_DEFAULT_SCALE = 0.04;
/** Weight on the raw (clamped) cosine — absolute similarity signal. */
const DENSE_COSINE_WEIGHT = 0.65;
/** Weight on the within-window dense spread. */
const DENSE_SPREAD_WEIGHT = 0.35;

/**
 * Convex hybrid bonus: `scale * (alpha * normDense + (1 - alpha) * normBm25)`.
 *
 * The engine fuses BM25 and dense legs by rank, so two candidates that both
 * arrive at the same RRF rank are indistinguishable even when one is a strong
 * lexical-and-semantic match and the other is a coincidental tie. When — and
 * only when — the dense arm is calibrated, the score gaps are trustworthy and
 * this bonus breaks those ties cleanly. With an uncalibrated embedder the bonus
 * is disabled entirely rather than amplified.
 */
export function computeConvexHybridBonus(input: ConvexPreRerankInput): Map<string, number> {
  const out = new Map<string, number>();
  if (!input.denseCalibrated || input.denseScores.size === 0) return out;

  const alpha =
    input.alphaDense !== undefined && Number.isFinite(input.alphaDense)
      ? clamp01(input.alphaDense)
      : CONVEX_DEFAULT_ALPHA;
  const scale =
    input.scale !== undefined && Number.isFinite(input.scale)
      ? input.scale
      : CONVEX_DEFAULT_SCALE;

  const denseSpread = minMaxNormalize(input.denseScores);
  const bm25Norm = minMaxNormalize(input.bm25Scores);

  const ids = new Set<string>();
  for (const id of input.denseScores.keys()) ids.add(id);
  for (const id of input.bm25Scores.keys()) ids.add(id);

  for (const id of ids) {
    const rawDense = input.denseScores.get(id);
    const denseScore =
      rawDense === undefined
        ? 0
        : DENSE_COSINE_WEIGHT * clamp01(rawDense) +
          DENSE_SPREAD_WEIGHT * (denseSpread.get(id) ?? 0);
    const bm25Score = bm25Norm.get(id) ?? 0;
    out.set(id, scale * (alpha * denseScore + (1 - alpha) * bm25Score));
  }

  return out;
}

// ---- Wave 36: Hindsight rank-space arm boosting ----

/** One retrieval arm: an ordered item list and an optional confidence weight. */
export interface RankSpaceRrfLeg {
  items: ReadonlyArray<{ id: string }>;
  /**
   * Positive, finite arm weight (`1` when omitted). Non-positive, `NaN` or
   * infinite weights are skipped rather than clamped, so a broken arm can
   * never dominate the fusion.
   */
  weight?: number;
}

export interface RankSpaceRrfOptions {
  /** RRF rank constant; defaults to `60` (the standard Hindsight value). */
  k?: number;
  /** Drops rows below this fused score; defaults to `0` (keep everything). */
  minScore?: number;
}

export interface RankSpaceRrfRow {
  id: string;
  score: number;
  /** Number of legs that contributed a positive rank term for this id. */
  matchedLegs: number;
}

const RANK_SPACE_DEFAULT_K = 60;

/**
 * Hindsight rank-space RRF: boost an arm by *compressing its ranks* instead of
 * scaling its score.
 *
 * The score-space weighted variant `w / (k + r)` looks equivalent but is not:
 * its crossover moves with `k`. A weighted rank `r` at weight `w` beats an
 * unweighted rank `s` only when `w (k + s) - k > r`, so at `w = 2`, `k = 60`
 * the boosted arm's reach grows to rank 61 and rank 61 can outrank rank 1 —
 * the constant `k` silently becomes a weight multiplier.
 *
 * Dividing the *rank* by the weight,
 *
 *     contribution = 1 / (k + r / w)
 *
 * gives the cleaner invariant: for a boosted rank `r` (weight `w`) and an
 * unboosted rank `s` (weight `1`),
 *
 *     r < w * s  ⟺  boosted wins
 *
 * independent of `k`, because both terms share the same `k` and the comparison
 * reduces to `r / w < s`. At `w = 2` the boosted arm reaches exactly twice as
 * deep (rank 1 beats rank 2, rank 2 does not), at every `k` — the constant
 * stays a *smoothing* constant instead of a leverage knob.
 *
 * Deterministic by construction: legs are read in input order, repeated ids
 * inside one leg keep their best (lowest) rank, and ties break by
 * `(score desc, matchedLegs desc, id asc)`.
 */
export function fuseRankSpaceRrf(
  legs: readonly RankSpaceRrfLeg[],
  options: RankSpaceRrfOptions = {},
): RankSpaceRrfRow[] {
  const requestedK = options.k;
  const k =
    requestedK !== undefined && Number.isFinite(requestedK) && requestedK >= 0
      ? requestedK
      : RANK_SPACE_DEFAULT_K;
  const minScore =
    options.minScore !== undefined && Number.isFinite(options.minScore) ? options.minScore : 0;

  const fused = new Map<string, { score: number; matchedLegs: number }>();

  for (const leg of legs) {
    const weight = leg.weight === undefined ? 1 : leg.weight;
    if (!Number.isFinite(weight) || weight <= 0) continue;

    const seen = new Set<string>();
    let rank = 0;
    for (const item of leg.items) {
      rank += 1;
      if (seen.has(item.id)) continue;
      seen.add(item.id);

      const contribution = 1 / (k + rank / weight);
      const existing = fused.get(item.id);
      if (existing === undefined) {
        fused.set(item.id, { score: contribution, matchedLegs: 1 });
      } else {
        existing.score += contribution;
        existing.matchedLegs += 1;
      }
    }
  }

  const rows: RankSpaceRrfRow[] = [];
  for (const [id, entry] of fused) {
    if (!Number.isFinite(entry.score) || entry.score < minScore) continue;
    rows.push({ id, score: entry.score, matchedLegs: entry.matchedLegs });
  }

  rows.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    if (right.matchedLegs !== left.matchedLegs) return right.matchedLegs - left.matchedLegs;
    if (left.id === right.id) return 0;
    return left.id < right.id ? -1 : 1;
  });
  return rows;
}
