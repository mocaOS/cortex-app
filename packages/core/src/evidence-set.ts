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
