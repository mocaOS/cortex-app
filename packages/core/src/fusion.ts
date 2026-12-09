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
