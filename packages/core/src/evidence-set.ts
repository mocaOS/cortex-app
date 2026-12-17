/**
 * Wave 28 / Lever L8 — CHASE calibrated conformal evidence-set sizing and
 * accountable abstention (`arXiv:2612.09862`).
 *
 * CHASE sizes the evidence set a graph retriever returns by a *calibrated*
 * pruning threshold instead of an uncalibrated top-k cut. Two ideas compose
 * here, and both are pure, deterministic arithmetic — this module has zero LLM
 * calls, zero sockets and zero I/O:
 *
 *  1. **Bottleneck nonconformity.** Over the bounded search graph
 *     (`depth <= maxDepth`) the "easiest" way to reach a gold node is the path
 *     whose *widest* pruning threshold is highest. That is the classic
 *     widest-path / minimax-bottleneck DP: a path's value is the minimum of its
 *     node scores and edge scores, and a node's value is the maximum over all
 *     paths into it. The nonconformity of a question is `1 - bestBottleneck`
 *     (`0` = trivially reachable, `1` = only reachable below a zero score), or
 *     `null` when no gold node is reachable inside the H-hop ceiling at all.
 *
 *  2. **Split-conformal threshold.** Given nonconformity scores from a
 *     calibration set, the conformal quantile `qHat` is the
 *     `ceil((n + 1) * (1 - alpha))`-th smallest score. The pruning threshold on
 *     *relevance* scores is `1 - qHat` (a candidate at or above it belongs to
 *     the conformal prediction set), so the set carries a finite-sample
 *     coverage promise instead of a per-query guess.
 *
 * `selectEvidenceSet()` is the accountable consumer: it filters by the H-hop
 * ceiling, grows the set in score order under a hard budget, keeps contested
 * siblings of the L7/L8 governance rule together, and — when the ceiling or the
 * calibration cannot certify the requested level — abstains with an explicit
 * `beyond_reachability` reason code rather than returning an uncalibrated set.
 */

/** Documented configuration default. Never a per-suite knob. */
export const DEFAULT_CONFORMAL_ALPHA = 0.20;

/** Minimum calibration sample size before reachability is judged at all. */
export const MIN_CALIBRATION_SAMPLES = 10;

/**
 * Below this top-candidate relevance an uncertifiable threshold (`0`) is
 * treated as genuinely out of reach rather than a one-item backfill.
 */
const MIN_CERTIFIABLE_TOP_SCORE = 0.15;

/** Slack allowed between the calibrated reachable rate and `1 - alpha`. */
const REACHABILITY_TOLERANCE = 0.05;

/** Threshold used when no calibration object is supplied. */
const DEFAULT_SCORE_THRESHOLD = 0.25;

/** IEEE-754 guard so `(n + 1) * (1 - alpha)` cannot overshoot by one ULP. */
const QUANTILE_EPSILON = 1e-9;

/** One outgoing graph edge with the pruning score that survives the hop. */
export interface SearchStateEdge {
  toId: string;
  score: number;
}

/**
 * One bounded search state. `depth` is the hop distance from the query seed,
 * `score` the state's own pruning score, and `neighbors` the outgoing edges.
 */
export interface SearchStateNode {
  id: string;
  depth: number;
  score: number;
  neighbors?: readonly SearchStateEdge[];
}

/** A calibrated conformal threshold plus its honesty diagnostics. */
export interface ConformalCalibration {
  alpha: number;
  sampleSize: number;
  threshold: number;
  reachableRate: number;
  empiricalCoverage: number;
  reducedGuarantee: boolean;
}

/** One candidate the retriever may place into the evidence set. */
export interface EvidenceSetCandidate {
  id: string;
  score: number;
  /** Hops from the query seed; absent means `0` (a direct hit). */
  hopDepth?: number;
  /** Governance group key (L7/L8): candidates that must be surfaced together. */
  contestedGroupKey?: string;
}

export interface SelectEvidenceSetInput {
  candidates: readonly EvidenceSetCandidate[];
  budget: number;
  maxDepth: number;
  alpha?: number;
  calibration?: ConformalCalibration;
  /** Optional floor on how many candidates must survive the H-hop ceiling. */
  minReachableCandidates?: number;
}

export interface EvidenceSetResult {
  items: EvidenceSetCandidate[];
  certified: boolean;
  abstained: boolean;
  reasonCodes: string[];
  thresholdUsed: number;
  effectiveBudget: number;
  reachabilityCeilingHit: boolean;
}

/** Clamp to `[0, 1]`; `NaN` collapses to `0`, infinities saturate. */
function clamp01(value: number): number {
  if (Number.isNaN(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

/** Sanitize an alpha into the open interval `(0, 1)`. */
function sanitizeAlpha(alpha: number): number {
  if (!Number.isFinite(alpha) || alpha <= 0 || alpha >= 1) {
    return DEFAULT_CONFORMAL_ALPHA;
  }
  return alpha;
}

/** Deterministic ordering: score descending, then id ascending. */
function compareCandidates(a: EvidenceSetCandidate, b: EvidenceSetCandidate): number {
  const scoreA = Number.isNaN(a.score) ? Number.NEGATIVE_INFINITY : a.score;
  const scoreB = Number.isNaN(b.score) ? Number.NEGATIVE_INFINITY : b.score;
  if (scoreA !== scoreB) return scoreB - scoreA;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * Exact bottleneck (widest-path / minimax) DP over the bounded search graph.
 *
 * Every `depth === 0` state seeds `dp[id] = clamp01(node.score)`. Then for each
 * hop `d = 1 .. maxDepth` every state at `depth === d - 1` relaxes its outgoing
 * `neighbors` with
 * `pathScore = min(dp[u], clamp01(edge.score), clamp01(v.score))`
 * and `dp[v] = max(dp[v], pathScore)`. A neighbor whose explicit state sits
 * deeper than `maxDepth` is out of bounds and is skipped; a neighbor with no
 * explicit state contributes `clamp01(edge.score)` as its own score (the edge
 * score is the only evidence about that implicit hop).
 *
 * Returns `1 - max_{g in goldIds} dp[g]` in `[0, 1]` — the *smallest*
 * nonconformity any reachable gold node admits — or `null` when no gold node is
 * reachable within `maxDepth` hops (the beyond-reachability ceiling).
 */
export function computeBottleneckNonconformity(
  states: readonly SearchStateNode[],
  goldIds: ReadonlySet<string>,
  maxDepth: number,
): number | null {
  if (goldIds.size === 0) return null;
  const depthLimit = Number.isFinite(maxDepth) ? Math.max(0, Math.floor(maxDepth)) : 0;

  // Authoritative state per id: the shallowest declaration wins, so a node
  // declared at two depths cannot silently lift the reachability ceiling.
  const nodeById = new Map<string, SearchStateNode>();
  for (const node of states) {
    const existing = nodeById.get(node.id);
    if (!existing || node.depth < existing.depth) nodeById.set(node.id, node);
  }

  const dp = new Map<string, number>();
  const relax = (id: string, score: number): void => {
    const current = dp.get(id);
    if (current === undefined || score > current) dp.set(id, score);
  };

  for (const node of states) {
    if (node.depth !== 0) continue;
    relax(node.id, clamp01(node.score));
  }

  for (let depth = 1; depth <= depthLimit; depth += 1) {
    for (const node of states) {
      if (node.depth !== depth - 1) continue;
      const base = dp.get(node.id);
      if (base === undefined) continue;
      for (const edge of node.neighbors ?? []) {
        const target = nodeById.get(edge.toId);
        // Bounded graph states only: an explicit state past the ceiling is out.
        if (target !== undefined && target.depth > depthLimit) continue;
        const targetScore = clamp01(target === undefined ? edge.score : target.score);
        const pathScore = Math.min(base, clamp01(edge.score), targetScore);
        relax(edge.toId, pathScore);
      }
    }
  }

  let bestBottleneck = 0;
  let reachable = false;
  for (const goldId of [...goldIds].sort()) {
    const bottleneck = dp.get(goldId);
    if (bottleneck === undefined) continue;
    reachable = true;
    if (bottleneck > bestBottleneck) bestBottleneck = bottleneck;
  }
  if (!reachable) return null;

  // Widest reachable path is the *easiest* question, hence the smallest
  // nonconformity: `s(q) = 1 - max_{g in goldIds} dp[g]`.
  return clamp01(1 - bestBottleneck);
}

/**
 * Split-conformal quantile with explicit unreachable handling.
 *
 * `null` (gold unreachable inside the H-hop ceiling) becomes `+Infinity`: it
 * cannot be certified at any threshold, so it can only push `qHat` upward and
 * cap `reachableRate`. The quantile index is `k = ceil((n + 1) * (1 - alpha))`
 * (1-indexed); `k > n` makes `qHat` infinite.
 *
 * The returned `threshold` is the pruning score a candidate must reach to enter
 * the conformal prediction set (`1 - qHat`, clamped, `0` when `qHat` is
 * infinite). `empiricalCoverage` is the fraction of calibration questions the
 * resulting set actually covers, and `reducedGuarantee` records the small-`n`
 * regime (`n < 60`) where the finite-sample promise is weaker.
 */
export function calibrateConformalThreshold(
  nonconformityScores: ReadonlyArray<number | null>,
  alpha: number = DEFAULT_CONFORMAL_ALPHA,
): ConformalCalibration {
  const alphaUsed = sanitizeAlpha(alpha);
  const n = nonconformityScores.length;

  if (n === 0) {
    return {
      alpha: alphaUsed,
      sampleSize: 0,
      threshold: 0.35,
      reachableRate: 0,
      empiricalCoverage: 0,
      reducedGuarantee: true,
    };
  }

  // Unreachable questions are `+Infinity`; a NaN score is equally unusable.
  const sorted = nonconformityScores
    .map((score) => (score === null || Number.isNaN(score) ? Number.POSITIVE_INFINITY : score))
    .sort((a, b) => a - b);

  const k = Math.max(1, Math.ceil((n + 1) * (1 - alphaUsed) - QUANTILE_EPSILON));
  const orderStatistic = k <= n ? sorted[k - 1] : undefined;
  const qHat = orderStatistic === undefined ? Number.POSITIVE_INFINITY : orderStatistic;

  let finiteCount = 0;
  let coveredCount = 0;
  for (const score of sorted) {
    if (!Number.isFinite(score)) continue;
    finiteCount += 1;
    if (score <= qHat) coveredCount += 1;
  }

  return {
    alpha: alphaUsed,
    sampleSize: n,
    threshold: Number.isFinite(qHat) ? clamp01(1 - qHat) : 0,
    reachableRate: finiteCount / n,
    empiricalCoverage: coveredCount / n,
    reducedGuarantee: n < 60,
  };
}

/**
 * Size the evidence set under a calibrated threshold, a hard budget and the
 * H-hop reachability ceiling, or abstain accountably.
 *
 * Order of decisions:
 *  1. No candidate inside `maxDepth` (or fewer than `minReachableCandidates`)
 *     -> `beyond_reachability` abstention.
 *  2. Calibration says the reachable rate cannot certify the requested level
 *     (`reachableRate < 1 - alpha - tolerance` on a usable sample) and no
 *     candidate clears the calibrated threshold -> `beyond_reachability`.
 *  3. A degenerate threshold (`0`, i.e. `qHat` infinite) with a top score below
 *     the certifiable floor -> `beyond_reachability`.
 *  4. Otherwise greedily include reachable candidates in score order while they
 *     meet `thresholdUsed`, at most `effectiveBudget`; if the threshold admits
 *     nothing but a positive top candidate exists, backfill exactly one item so
 *     in-domain queries never abstain spuriously.
 *  5. Preserve the contested sibling of every selected `contestedGroupKey`
 *     (L7/L8 rule): add it when budget remains, otherwise replace the
 *     lowest-scoring *non-contested* tail item — never exceeding the budget and
 *     never inflating silently.
 *
 * The output array is always `<= effectiveBudget` long and deterministically
 * ordered by `(score DESC, id ASC)`.
 */
export function selectEvidenceSet(input: SelectEvidenceSetInput): EvidenceSetResult {
  const effectiveBudget = Math.max(0, Math.floor(input.budget));
  const alpha = sanitizeAlpha(input.alpha ?? DEFAULT_CONFORMAL_ALPHA);
  const calibration = input.calibration;
  const thresholdUsed = calibration === undefined ? DEFAULT_SCORE_THRESHOLD : calibration.threshold;

  const ordered = [...input.candidates].sort(compareCandidates);
  const reachable = ordered.filter((candidate) => (candidate.hopDepth ?? 0) <= input.maxDepth);
  const head = reachable[0];

  const abstain = (reasonCodes: string[]): EvidenceSetResult => ({
    items: [],
    certified: false,
    abstained: true,
    reasonCodes,
    thresholdUsed,
    effectiveBudget,
    reachabilityCeilingHit: true,
  });

  // 1. Nothing inside the H-hop ceiling (or too little to be worth a set).
  if (reachable.length === 0) return abstain(["beyond_reachability"]);
  if (
    input.minReachableCandidates !== undefined &&
    reachable.length < Math.max(0, Math.floor(input.minReachableCandidates))
  ) {
    return abstain(["beyond_reachability"]);
  }

  // 2. The calibration itself says the requested level is out of reach.
  if (calibration !== undefined) {
    const certifiedFloor = 1 - alpha - REACHABILITY_TOLERANCE;
    const nothingClearsThreshold = !reachable.some(
      (candidate) => candidate.score >= thresholdUsed,
    );
    if (
      Number.isFinite(calibration.reachableRate) &&
      calibration.sampleSize >= MIN_CALIBRATION_SAMPLES &&
      calibration.reachableRate < certifiedFloor &&
      nothingClearsThreshold
    ) {
      return abstain(["beyond_reachability"]);
    }

    // 3. Degenerate threshold: the quantile was infinite, so `threshold === 0`
    //    and only a genuinely convincing top candidate may still be certified.
    if (thresholdUsed === 0 && head !== undefined && head.score < MIN_CERTIFIABLE_TOP_SCORE) {
      return abstain(["beyond_reachability"]);
    }
  }

  const selected: EvidenceSetCandidate[] = [];
  const selectedIds = new Set<string>();
  const push = (candidate: EvidenceSetCandidate): void => {
    selected.push(candidate);
    selectedIds.add(candidate.id);
  };

  // 4. Grow the set in score order, guarded by the hard budget.
  for (const candidate of reachable) {
    if (selected.length >= effectiveBudget) break;
    if (candidate.score >= thresholdUsed) push(candidate);
  }

  let backfilled = false;
  if (selected.length === 0 && effectiveBudget > 0 && head !== undefined && head.score > 0) {
    push(head);
    backfilled = true;
  }

  // 5. Governance contested-sibling preservation (L7/L8). Bounded by budget.
  let siblingPreserved = false;
  if (effectiveBudget > 0) {
    const contestedKeys = [
      ...new Set(
        selected
          .map((item) => item.contestedGroupKey)
          .filter((key): key is string => key !== undefined),
      ),
    ].sort();

    for (const key of contestedKeys) {
      const groupMembers = selected.filter((item) => item.contestedGroupKey === key).length;
      // Both sides (anchor + sibling) already surfaced.
      if (groupMembers >= 2) continue;

      const sibling = reachable.find(
        (candidate) => candidate.contestedGroupKey === key && !selectedIds.has(candidate.id),
      );
      if (sibling === undefined) continue;

      if (selected.length < effectiveBudget) {
        push(sibling);
        siblingPreserved = true;
        continue;
      }

      // At budget: displace the lowest-scoring non-contested tail item only, so
      // a budget of `k` still returns `k` items and no other dispute is broken.
      let replaceIndex = -1;
      for (let index = selected.length - 1; index >= 0; index -= 1) {
        const item = selected[index];
        if (item !== undefined && item.contestedGroupKey === undefined) {
          replaceIndex = index;
          break;
        }
      }
      if (replaceIndex === -1) continue;

      const displaced = selected[replaceIndex];
      if (displaced === undefined) continue;
      selected[replaceIndex] = sibling;
      selectedIds.delete(displaced.id);
      selectedIds.add(sibling.id);
      siblingPreserved = true;
    }
  }

  selected.sort(compareCandidates);

  const certified = selected.length > 0 && (selected[0]?.score ?? 0) >= thresholdUsed;
  const reasonCodes: string[] = [];
  if (certified) reasonCodes.push("certified");
  if (backfilled) reasonCodes.push("below_threshold_backfill");
  if (siblingPreserved) reasonCodes.push("contested_sibling_preserved");

  return {
    items: selected,
    certified,
    abstained: false,
    reasonCodes,
    thresholdUsed,
    effectiveBudget,
    reachabilityCeilingHit: false,
  };
}

// ---------------------------------------------------------------------------
// Wave 41 / Lever L — Coverage-Constrained Evidence-Set Selector
// ---------------------------------------------------------------------------
//
// Rung 0 forensics on `crossdoc_synthesis` showed Tier D achieving *higher*
// non-redundancy (87.5% vs 79.4%) while losing gold EvidenceRecall@8 on 14 of
// 40 queries (winning 1). Plain cosine deduplication and theme diversity treat
// **independent corroboration** and **multi-evidence facet supports** as
// "redundant" and drop required documents.
//
// `selectCoverageConstrainedSet()` is a pure, deterministic, submodular greedy
// selector that separates three things cosine dedup conflates:
//
//  1. **Facet coverage** — newly covered required facets earn a diminishing
//     marginal gain that dominates secondary redundancy penalties.
//  2. **Contested claims** — when a selected candidate has a conflicting
//     partner inside the pool, that partner is boosted so the disagreement is
//     preserved rather than silently collapsed.
//  3. **Corroboration vs duplication** — two high-cosine candidates from
//     distinct `sourceKey`s (or distinct `principalId`s) are independent
//     corroboration and receive zero redundancy penalty up to
//     `maxCorroborationsPerClaim` (default 2); same-source near-duplicate
//     chunks (`same sourceKey` and cosine `>= 0.88`) receive a strong penalty.
//  4. **Bridge completeness** — a candidate that completes a partial
//     `chainIds` set earns a bounded completeness bonus.
//
// Selection is deterministic under any input permutation: objective ties break
// on `(relevance DESC, id ASC)`, and every multiplicative input is normalized.

/** Default selector weights (documented; not a per-suite knob). */
export const DEFAULT_COVERAGE_MAX_CORROBORATIONS = 2;

const COVERAGE_WEIGHT_DEFAULT = 1.0;
const COVERAGE_RELEVANCE_WEIGHT_DEFAULT = 0.35;
const COVERAGE_CONFLICT_BONUS_DEFAULT = 1.5;
const COVERAGE_CHAIN_BONUS_DEFAULT = 0.6;
const COVERAGE_REDUNDANCY_WEIGHT_DEFAULT = 1.0;

/** High-cosine independent support threshold. */
const CORROBORATION_SIMILARITY_THRESHOLD = 0.90;
/** Same-source near-duplicate chunk threshold. */
const SAME_SOURCE_DUPLICATE_THRESHOLD = 0.88;
/** Strong penalty for same-source near-duplicate chunks. */
const STRONG_REDUNDANCY_PENALTY = 0.9;
/** Moderate penalty for high-cosine pairs that are neither independent nor
 * same-source (e.g. same principal, or identity is absent). */
const MODERATE_REDUNDANCY_PENALTY = 0.55;
/** Penalty applied once a claim exceeds its corroboration allowance. */
const BEYOND_CORROBORATION_CAP_PENALTY = 0.6;
/** Float slack for objective equality; ties then use relevance/id. */
const COVERAGE_TIE_EPSILON = 1e-9;

/** One candidate offered to the coverage-constrained selector. */
export interface CoverageConstrainedCandidate {
  /** Stable id echoed back in the result and used for tie-breaking. */
  id: string;
  /** Base retrieval relevance in `[0, 1]` (values outside are clamped). */
  relevance: number;
  /** Query facets / themes / entities covered by this candidate. */
  facets?: readonly string[];
  /** Canonical document/source URI without a chunk fragment. */
  sourceKey?: string;
  /** Author / assertedBy identity for independent corroboration detection. */
  principalId?: string;
  /** Optional claim identity. */
  claimKey?: string;
  /** Conflicting candidate ids that must be preserved as a contested pair. */
  contradictsIds?: readonly string[];
  /** Bridge-chain partner ids whose joint selection earns a completeness bonus. */
  chainIds?: readonly string[];
  /** Optional dense vector for near-duplicate / corroboration scoring. */
  vector?: Float32Array;
  /** Optional token estimate charged against `tokenBudget`. */
  tokenCost?: number;
}

export interface CoverageConstrainedOptions {
  /** Hard upper bound on selected items (floored; negatives clamp to `0`). */
  k: number;
  /** Optional hard token budget; candidates that do not fit are skipped. */
  tokenBudget?: number;
  /** Max corroborating members per claim exempt from redundancy penalty. */
  maxCorroborationsPerClaim?: number;
  /** Optional explicit required facet universe (defaults to candidate union). */
  requiredFacets?: readonly string[];
  /** Weight of newly covered required facets (defaults to `1.0`). */
  coverageWeight?: number;
  /** Weight of clamped relevance (defaults to `0.35`). */
  relevanceWeight?: number;
  /** Bonus for the partner of an already-selected conflicting candidate. */
  conflictBonusWeight?: number;
  /** Bounded bonus for completing a partial bridge chain. */
  chainBonusWeight?: number;
  /** Multiplier applied to computed redundancy penalties. */
  redundancyWeight?: number;
}

/** One pair of selected candidates that independently corroborate a claim. */
export interface CorroboratedPair {
  a: string;
  b: string;
  similarity: number;
}

/** One contested pair preserved together in the selected set. */
export interface PreservedConflict {
  a: string;
  b: string;
}

export interface CoverageConstrainedResult {
  selected: CoverageConstrainedCandidate[];
  dropped: CoverageConstrainedCandidate[];
  coverageFraction: number;
  corroboratedPairs: CorroboratedPair[];
  preservedConflicts: PreservedConflict[];
  /** Ids that received a non-zero redundancy penalty during selection. */
  redundancyPenalized: string[];
}

/** Non-finite / out-of-range relevance collapses safely into `[0, 1]`. */
function coverageRelevance(value: number): number {
  return Number.isFinite(value) ? clamp01(value) : 0;
}

/** Resolve an optional non-negative weight against its documented default. */
function resolveCoverageWeight(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fallback;
  return value;
}

/** Normalize an optional facet list into a deduplicated string list. */
function coverageFacetList(facets: readonly string[] | undefined): string[] {
  if (facets === undefined) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const facet of facets) {
    if (typeof facet !== "string" || facet.length === 0 || seen.has(facet)) continue;
    seen.add(facet);
    out.push(facet);
  }
  return out;
}

/** True when `key` is a non-empty identity string. */
function hasIdentity(value: string | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}

/** Same canonical document/source URI. */
function isSameSource(
  left: CoverageConstrainedCandidate,
  right: CoverageConstrainedCandidate,
): boolean {
  return hasIdentity(left.sourceKey) && left.sourceKey === right.sourceKey;
}

/**
 * Whether two candidates come from independent sources: distinct `sourceKey`s
 * when both are present, otherwise distinct `principalId`s when both are
 * present. Missing identity on both sides is *not* treated as independent.
 */
function areIndependentSources(
  left: CoverageConstrainedCandidate,
  right: CoverageConstrainedCandidate,
): boolean {
  if (hasIdentity(left.sourceKey) && hasIdentity(right.sourceKey)) {
    return left.sourceKey !== right.sourceKey;
  }
  if (hasIdentity(left.principalId) && hasIdentity(right.principalId)) {
    return left.principalId !== right.principalId;
  }
  return false;
}

/** Cosine similarity in `[0, 1]`; missing/zero vectors yield `0`. */
function coverageCosine(a: Float32Array | undefined, b: Float32Array | undefined): number {
  if (a === undefined || b === undefined) return 0;
  const length = Math.min(a.length, b.length);
  if (length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < length; index += 1) {
    const av = a[index] ?? 0;
    const bv = b[index] ?? 0;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const cos = dot / Math.sqrt(normA * normB);
  return Number.isFinite(cos) ? clamp01(cos) : 0;
}

/** Sanitize a token estimate: negative/NaN costs collapse to `0`. */
function candidateTokenCost(candidate: CoverageConstrainedCandidate): number {
  const cost = candidate.tokenCost;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) return 0;
  return cost;
}

/** Distinct provenance key used to deduplicate corroborating support. */
function corroborationProvenanceKey(candidate: CoverageConstrainedCandidate): string {
  if (hasIdentity(candidate.sourceKey)) return `source:${candidate.sourceKey}`;
  if (hasIdentity(candidate.principalId)) return `principal:${candidate.principalId}`;
  return `id:${candidate.id}`;
}

/**
 * Whether two high-cosine independent candidates belong to the same claim
 * scope. When either carries a `claimKey`, both must name the same claim; when
 * neither does, counting falls back to the high-cosine cluster.
 */
function sameCorroborationClaimScope(
  left: CoverageConstrainedCandidate,
  right: CoverageConstrainedCandidate,
): boolean {
  const leftClaim = hasIdentity(left.claimKey) ? left.claimKey : undefined;
  const rightClaim = hasIdentity(right.claimKey) ? right.claimKey : undefined;
  if (leftClaim === undefined && rightClaim === undefined) return true;
  return leftClaim === rightClaim;
}

function compareCanonicalText(left: string | undefined, right: string | undefined): number {
  const leftValue = left ?? "";
  const rightValue = right ?? "";
  if (leftValue === rightValue) return 0;
  return leftValue < rightValue ? -1 : 1;
}

function canonicalIdList(ids: readonly string[] | undefined): string {
  if (ids === undefined) return "";
  return [...ids].sort().join("\u0000");
}

function canonicalVector(vector: Float32Array | undefined): { length: number; values: number[] } {
  if (vector === undefined) return { length: 0, values: [] };
  const values: number[] = [];
  for (let index = 0; index < vector.length; index += 1) {
    const value = vector[index] ?? 0;
    values.push(Number.isNaN(value) ? 0 : value);
  }
  return { length: vector.length, values };
}

/**
 * Total canonical order over raw input candidates:
 * `(id ASC, relevance DESC, sourceKey ASC, principalId ASC, claimKey ASC)`
 * followed by deterministic field tie-breakers. Sorting by this order before
 * indexing makes duplicate-id collapse and every tie-break independent of the
 * caller's input permutation.
 */
function compareCoverageCandidatesCanonical(
  left: CoverageConstrainedCandidate,
  right: CoverageConstrainedCandidate,
): number {
  if (left.id !== right.id) return left.id < right.id ? -1 : 1;

  const leftRelevance = coverageRelevance(left.relevance);
  const rightRelevance = coverageRelevance(right.relevance);
  if (leftRelevance !== rightRelevance) return rightRelevance - leftRelevance;

  const sourceOrder = compareCanonicalText(left.sourceKey, right.sourceKey);
  if (sourceOrder !== 0) return sourceOrder;
  const principalOrder = compareCanonicalText(left.principalId, right.principalId);
  if (principalOrder !== 0) return principalOrder;
  const claimOrder = compareCanonicalText(left.claimKey, right.claimKey);
  if (claimOrder !== 0) return claimOrder;

  const leftFacets = coverageFacetList(left.facets).sort().join("\u0000");
  const rightFacets = coverageFacetList(right.facets).sort().join("\u0000");
  if (leftFacets !== rightFacets) return leftFacets < rightFacets ? -1 : 1;

  const costOrder = candidateTokenCost(left) - candidateTokenCost(right);
  if (costOrder !== 0) return costOrder;

  const contradictsOrder = compareCanonicalText(
    canonicalIdList(left.contradictsIds),
    canonicalIdList(right.contradictsIds),
  );
  if (contradictsOrder !== 0) return contradictsOrder;

  const chainOrder = compareCanonicalText(
    canonicalIdList(left.chainIds),
    canonicalIdList(right.chainIds),
  );
  if (chainOrder !== 0) return chainOrder;

  const leftVector = canonicalVector(left.vector);
  const rightVector = canonicalVector(right.vector);
  if (leftVector.length !== rightVector.length) {
    return leftVector.length - rightVector.length;
  }
  for (let index = 0; index < leftVector.length; index += 1) {
    const leftValue = leftVector.values[index] ?? 0;
    const rightValue = rightVector.values[index] ?? 0;
    if (leftValue !== rightValue) return leftValue < rightValue ? -1 : 1;
  }
  return 0;
}

/**
 * Greedy submodular Coverage-Constrained Evidence-Set Selector.
 *
 * At each step every unselected, budget-affordable candidate is scored by
 *
 *     coverageWeight * facetGain(d | S)
 *   + relevanceWeight * relevance(d)
 *   + conflictBonus(d | S)
 *   + chainBonus(d | S)
 *   - redundancyPenalty(d | S)
 *
 * where `facetGain` is the fraction of *still uncovered* required facets `d`
 * covers (a monotone submodular set function, so the first witness for an
 * uncovered facet always outranks another paraphrase), `conflictBonus` fires
 * when `d` is the conflicting partner of an already-selected candidate,
 * `chainBonus` grows as a partial `chainIds` chain nears completion, and
 * `redundancyPenalty` is strong for same-source near-duplicate chunks, zero
 * for independent corroboration within the allowance, and moderate otherwise.
 *
 * Selection never exceeds `k` (floored to an integer) or `tokenBudget`, is
 * deterministic under shuffled inputs (ties break `relevance DESC, id ASC`),
 * and returns the selection diagnostics:
 * `{ selected, dropped, coverageFraction, corroboratedPairs,
 * preservedConflicts, redundancyPenalized }`.
 */
export function selectCoverageConstrainedSet(
  candidates: readonly CoverageConstrainedCandidate[],
  options: CoverageConstrainedOptions = { k: 0 },
): CoverageConstrainedResult {
  // Canonicalize input order BEFORE indexing: duplicate ids collapse to the
  // canonical highest-relevance entry, and every downstream tie-break is
  // independent of the caller's array permutation.
  const canonicalCandidates = [...(candidates ?? [])].sort(
    compareCoverageCandidatesCanonical,
  );
  const pool: CoverageConstrainedCandidate[] = [];
  const seenCandidateIds = new Set<string>();
  for (const candidate of canonicalCandidates) {
    if (candidate === undefined) continue;
    if (seenCandidateIds.has(candidate.id)) continue;
    seenCandidateIds.add(candidate.id);
    pool.push(candidate);
  }
  const count = pool.length;
  const budget = Math.max(0, Math.floor(options.k));
  const tokenBudget =
    typeof options.tokenBudget === "number" && Number.isFinite(options.tokenBudget)
      ? Math.max(0, options.tokenBudget)
      : undefined;
  const coverageWeight = resolveCoverageWeight(
    options.coverageWeight,
    COVERAGE_WEIGHT_DEFAULT,
  );
  const relevanceWeight = resolveCoverageWeight(
    options.relevanceWeight,
    COVERAGE_RELEVANCE_WEIGHT_DEFAULT,
  );
  const conflictBonusWeight = resolveCoverageWeight(
    options.conflictBonusWeight,
    COVERAGE_CONFLICT_BONUS_DEFAULT,
  );
  const chainBonusWeight = resolveCoverageWeight(
    options.chainBonusWeight,
    COVERAGE_CHAIN_BONUS_DEFAULT,
  );
  const redundancyWeight = resolveCoverageWeight(
    options.redundancyWeight,
    COVERAGE_REDUNDANCY_WEIGHT_DEFAULT,
  );
  const maxCorroborations =
    typeof options.maxCorroborationsPerClaim === "number" &&
    Number.isFinite(options.maxCorroborationsPerClaim)
      ? Math.max(0, Math.floor(options.maxCorroborationsPerClaim))
      : DEFAULT_COVERAGE_MAX_CORROBORATIONS;

  // ---- Index candidates and precompute adjacency/similarity deterministically.
  const idToIndex = new Map<string, number>();
  for (let index = 0; index < count; index += 1) {
    const id = pool[index]?.id;
    if (typeof id === "string" && !idToIndex.has(id)) idToIndex.set(id, index);
  }

  const conflictPartners: Array<Set<number>> = pool.map(() => new Set<number>());
  const chainPartners: Array<Set<number>> = pool.map(() => new Set<number>());
  for (let index = 0; index < count; index += 1) {
    const candidate = pool[index];
    if (candidate === undefined) continue;
    for (const partnerId of candidate.contradictsIds ?? []) {
      const partnerIndex = idToIndex.get(partnerId);
      if (partnerIndex === undefined || partnerIndex === index) continue;
      conflictPartners[index]?.add(partnerIndex);
      conflictPartners[partnerIndex]?.add(index);
    }
    for (const partnerId of candidate.chainIds ?? []) {
      const partnerIndex = idToIndex.get(partnerId);
      if (partnerIndex === undefined || partnerIndex === index) continue;
      chainPartners[index]?.add(partnerIndex);
      chainPartners[partnerIndex]?.add(index);
    }
  }

  const facetsByIndex: string[][] = pool.map((candidate) =>
    coverageFacetList(candidate.facets),
  );
  const requiredFacets = new Set<string>();
  if (options.requiredFacets !== undefined) {
    for (const facet of coverageFacetList(options.requiredFacets)) {
      requiredFacets.add(facet);
    }
  } else {
    for (const facets of facetsByIndex) {
      for (const facet of facets) requiredFacets.add(facet);
    }
  }
  const requiredFacetCount = requiredFacets.size;

  const similarity: number[][] = Array.from({ length: count }, () =>
    new Array<number>(count).fill(0),
  );
  for (let left = 0; left < count; left += 1) {
    for (let right = left + 1; right < count; right += 1) {
      const cos = coverageCosine(pool[left]?.vector, pool[right]?.vector);
      const rowLeft = similarity[left];
      const rowRight = similarity[right];
      if (rowLeft !== undefined) rowLeft[right] = cos;
      if (rowRight !== undefined) rowRight[left] = cos;
    }
  }

  // Canonical sort order of indices for stable tie-breaking on identical ids.
  const relevanceOf = (index: number): number =>
    coverageRelevance(pool[index]?.relevance ?? 0);
  const idOf = (index: number): string => pool[index]?.id ?? "";
  const preferIndex = (left: number, right: number): boolean => {
    const leftRelevance = relevanceOf(left);
    const rightRelevance = relevanceOf(right);
    if (leftRelevance !== rightRelevance) return leftRelevance > rightRelevance;
    const leftId = idOf(left);
    const rightId = idOf(right);
    if (leftId !== rightId) return leftId < rightId;
    return left < right;
  };

  const compareForOutput = (left: number, right: number): number => {
    if (preferIndex(left, right)) return -1;
    if (preferIndex(right, left)) return 1;
    return 0;
  };

  const selectedIndices: number[] = [];
  const selectedSet = new Set<number>();
  const coveredFacets = new Set<string>();
  const penalizedIds = new Set<string>();
  let tokenUsed = 0;

  /**
   * Strongest redundancy penalty `candidate` incurs against `selectedSet`.
   *
   * Same-source near-duplicate chunks (`same sourceKey`, cosine `>= 0.88`)
   * receive the strong penalty even when the principal differs. Independent
   * high-cosine support (`cosine >= 0.90`, distinct source/principal) is
   * exempt while the claim holds at most `maxCorroborations` members total;
   * support past that cap earns the beyond-cap penalty. High-cosine pairs that
   * are neither independent nor same-source receive a moderate penalty.
   * Conflicting partners are never treated as redundant against each other.
   */
  const redundancyFor = (candidateIndex: number): number => {
    const candidate = pool[candidateIndex];
    if (candidate === undefined) return 0;
    const conflictSet = conflictPartners[candidateIndex];
    let worstPenalty = 0;
    const corroboratorProvenance = new Set<string>();
    let maxCorroborationCos = 0;

    for (const selectedIndex of selectedIndices) {
      if (conflictSet?.has(selectedIndex)) continue;
      const other = pool[selectedIndex];
      if (other === undefined) continue;
      const cos = similarity[candidateIndex]?.[selectedIndex] ?? 0;
      if (cos <= 0) continue;
      if (isSameSource(candidate, other)) {
        if (cos >= SAME_SOURCE_DUPLICATE_THRESHOLD) {
          worstPenalty = Math.max(worstPenalty, STRONG_REDUNDANCY_PENALTY * cos);
        }
        continue;
      }
      if (
        cos >= CORROBORATION_SIMILARITY_THRESHOLD &&
        areIndependentSources(candidate, other)
      ) {
        // Count distinct provenance keys only (two chunks from the same
        // source never double-count), and scope the count to the candidate's
        // claimKey when present so unrelated claims keep independent caps.
        if (sameCorroborationClaimScope(candidate, other)) {
          corroboratorProvenance.add(corroborationProvenanceKey(other));
          if (cos > maxCorroborationCos) maxCorroborationCos = cos;
        }
        continue;
      }
      if (cos >= SAME_SOURCE_DUPLICATE_THRESHOLD) {
        worstPenalty = Math.max(worstPenalty, MODERATE_REDUNDANCY_PENALTY * cos);
      }
    }

    // `maxCorroborations` counts distinct corroborating provenance sources
    // for the claim (the first source already selected plus up to `max - 1`
    // independent partners). A candidate that would exceed the cap pays the
    // beyond-cap penalty.
    const corroboratorCount = corroboratorProvenance.size;
    if (corroboratorCount > 0 && corroboratorCount >= maxCorroborations) {
      worstPenalty = Math.max(
        worstPenalty,
        BEYOND_CORROBORATION_CAP_PENALTY * maxCorroborationCos,
      );
    }
    return worstPenalty * redundancyWeight;
  };

  const facetGainFor = (candidateIndex: number): number => {
    if (requiredFacetCount === 0) return 0;
    const facets = facetsByIndex[candidateIndex] ?? [];
    let newlyCovered = 0;
    const seen = new Set<string>();
    for (const facet of facets) {
      if (seen.has(facet)) continue;
      seen.add(facet);
      if (requiredFacets.has(facet) && !coveredFacets.has(facet)) newlyCovered += 1;
    }
    return newlyCovered / requiredFacetCount;
  };

  const conflictBonusFor = (candidateIndex: number): number => {
    const conflictSet = conflictPartners[candidateIndex];
    if (conflictSet === undefined || conflictSet.size === 0) return 0;
    for (const partner of conflictSet) {
      if (selectedSet.has(partner)) return conflictBonusWeight;
    }
    return 0;
  };

  const chainBonusFor = (candidateIndex: number): number => {
    const partners = chainPartners[candidateIndex];
    if (partners === undefined || partners.size === 0) return 0;
    let selectedPartners = 0;
    for (const partner of partners) {
      if (selectedSet.has(partner)) selectedPartners += 1;
    }
    if (selectedPartners === 0) return 0;
    const afterFraction = (selectedPartners + 1) / (partners.size + 1);
    const completionProgress = selectedPartners / partners.size;
    return chainBonusWeight * afterFraction * completionProgress;
  };

  while (selectedIndices.length < budget) {
    let bestIndex = -1;
    let bestValue = 0;
    for (let index = 0; index < count; index += 1) {
      if (selectedSet.has(index)) continue;
      const candidate = pool[index];
      if (candidate === undefined) continue;
      const cost = candidateTokenCost(candidate);
      if (tokenBudget !== undefined && tokenUsed + cost > tokenBudget) {
        continue;
      }
      const redundancyPenalty = redundancyFor(index);
      if (redundancyPenalty > 0) penalizedIds.add(candidate.id);
      const value =
        coverageWeight * facetGainFor(index) +
        relevanceWeight * relevanceOf(index) +
        conflictBonusFor(index) +
        chainBonusFor(index) -
        redundancyPenalty;
      if (bestIndex === -1) {
        bestIndex = index;
        bestValue = value;
        continue;
      }
      if (value > bestValue + COVERAGE_TIE_EPSILON) {
        bestIndex = index;
        bestValue = value;
        continue;
      }
      if (
        Math.abs(value - bestValue) <= COVERAGE_TIE_EPSILON &&
        preferIndex(index, bestIndex)
      ) {
        bestIndex = index;
        bestValue = value;
      }
    }
    if (bestIndex === -1) break;
    selectedIndices.push(bestIndex);
    selectedSet.add(bestIndex);
    tokenUsed += candidateTokenCost(pool[bestIndex] ?? { id: "", relevance: 0 });
    for (const facet of facetsByIndex[bestIndex] ?? []) {
      if (requiredFacets.has(facet)) coveredFacets.add(facet);
    }
  }

  const selectedSorted = [...selectedIndices].sort(compareForOutput);
  const droppedIndices: number[] = [];
  for (let index = 0; index < count; index += 1) {
    if (!selectedSet.has(index)) droppedIndices.push(index);
  }
  droppedIndices.sort(compareForOutput);

  const corroboratedPairs: CorroboratedPair[] = [];
  for (let left = 0; left < selectedIndices.length; left += 1) {
    const leftIndex = selectedIndices[left];
    if (leftIndex === undefined) continue;
    for (let right = left + 1; right < selectedIndices.length; right += 1) {
      const rightIndex = selectedIndices[right];
      if (rightIndex === undefined) continue;
      const leftCandidate = pool[leftIndex];
      const rightCandidate = pool[rightIndex];
      if (leftCandidate === undefined || rightCandidate === undefined) continue;
      const cos = similarity[leftIndex]?.[rightIndex] ?? 0;
      if (
        cos >= CORROBORATION_SIMILARITY_THRESHOLD &&
        !isSameSource(leftCandidate, rightCandidate) &&
        areIndependentSources(leftCandidate, rightCandidate)
      ) {
        const ids = [leftCandidate.id, rightCandidate.id].sort();
        corroboratedPairs.push({
          a: ids[0] ?? "",
          b: ids[1] ?? "",
          similarity: cos,
        });
      }
    }
  }
  corroboratedPairs.sort((left, right) => {
    if (left.a !== right.a) return left.a < right.a ? -1 : 1;
    if (left.b !== right.b) return left.b < right.b ? -1 : 1;
    return 0;
  });

  const conflictKeys = new Set<string>();
  const preservedConflicts: PreservedConflict[] = [];
  for (const leftIndex of selectedIndices) {
    const partners = conflictPartners[leftIndex];
    if (partners === undefined) continue;
    for (const rightIndex of partners) {
      if (!selectedSet.has(rightIndex)) continue;
      const leftId = idOf(leftIndex);
      const rightId = idOf(rightIndex);
      const ids = leftId <= rightId ? [leftId, rightId] : [rightId, leftId];
      const key = `${ids[0] ?? ""}\u0000${ids[1] ?? ""}`;
      if (conflictKeys.has(key)) continue;
      conflictKeys.add(key);
      preservedConflicts.push({ a: ids[0] ?? "", b: ids[1] ?? "" });
    }
  }
  preservedConflicts.sort((left, right) => {
    if (left.a !== right.a) return left.a < right.a ? -1 : 1;
    if (left.b !== right.b) return left.b < right.b ? -1 : 1;
    return 0;
  });

  const coverageFraction =
    requiredFacetCount === 0
      ? 0
      : clamp01(coveredFacets.size / requiredFacetCount);

  const selected = selectedSorted
    .map((index) => pool[index])
    .filter((candidate): candidate is CoverageConstrainedCandidate => candidate !== undefined);
  const dropped = droppedIndices
    .map((index) => pool[index])
    .filter((candidate): candidate is CoverageConstrainedCandidate => candidate !== undefined);

  return {
    selected,
    dropped,
    coverageFraction,
    corroboratedPairs,
    preservedConflicts,
    redundancyPenalized: [...penalizedIds].sort(),
  };
}
