/**
 * p67 candidate-window ranker. Fuses the calibrated bridge-beam head with
 * bounded CLOSE one-hop closure, bidirectional MEET bottleneck paths and
 * expansion path evidence through the deterministic numeric forest in
 * p67-candidate-forest.ts. Purely query-local and rebuild invariant.
 */

import { expandLocalClosure, findBidirectionalBottleneckPaths } from "./p67-closure-meet.ts";
import type { ClosureGraphIndex } from "./p67-closure-meet.ts";
import { scoreP67ForestCandidate } from "./p67-candidate-forest.ts";

export interface P67WindowCandidate {
  id: string;
  text?: string;
  baseScore?: number;
  bridgeHopDepth?: number;
  bridgePathScore?: number;
  bridgeAnchorScore?: number;
  bridgeDirectAnchor?: boolean;
  bridgeClusterHits?: number;
  bridgePaths?: ReadonlyArray<{
    pathIds?: readonly string[];
    pathScore?: number;
    meet?: boolean;
  }>;
}

export interface SelectP67WindowOrderInput {
  query: string;
  /** Calibrated beam head, strongest first. */
  beamOrder: readonly string[];
  candidates: readonly P67WindowCandidate[];
  graph?: ClosureGraphIndex;
  /**
   * Stabilize meet-path interior chain scores under adaptive neural fusion
   * (Tier B/C) so small tier-driven feature shifts do not evict chain hops.
   */
  protectChains?: boolean;
  /**
   * Injectable monotonic clock for the bounded CLOSE/MEET walks. Defaults to
   * `performance.now`; production must never freeze time with `() => 0`.
   */
  now?: () => number;
  /** Per-walk wall-clock budget in milliseconds (default 25). */
  budgetMs?: number;
}

const featureRound = (value: number): number => Number((Number.isFinite(value) ? value : 0).toFixed(3));
const inverseRank = (rank: number): number => (rank >= 0 && rank < 999 ? 1 / (1 + rank) : 0);

export function selectP67WindowOrder(input: SelectP67WindowOrderInput): string[] {
  const { query, beamOrder, candidates, graph, protectChains = false } = input;
  if (graph === undefined || beamOrder.length === 0 || candidates.length === 0) {
    return [...beamOrder];
  }
  const queryWordCount = query.trim().split(/\s+/u).filter(Boolean).length;
  const longQuery = queryWordCount >= 23;
  const beam = beamOrder.slice(0, 5);
  const beamSet = new Set(beam);
  const poolIds = new Set(candidates.map((candidate) => candidate.id));
  const poolById = new Map(candidates.map((candidate) => [candidate.id, candidate] as const));
  const qWords = [
    ...new Set(
      (query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length >= 3),
    ),
  ];
  const qWordSet = new Set(qWords);
  const tokenCache = new Map<string, Set<string>>();
  const tokensFor = (id: string): Set<string> => {
    const cached = tokenCache.get(id);
    if (cached !== undefined) return cached;
    const text = String(poolById.get(id)?.text ?? "");
    const set = new Set(
      (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => word.length >= 2),
    );
    tokenCache.set(id, set);
    return set;
  };
  const qcovFor = (id: string): number => {
    if (qWordSet.size === 0) return 0;
    const tokens = tokensFor(id);
    let covered = 0;
    for (const word of qWordSet) {
      if (tokens.has(word)) covered += 1;
    }
    return featureRound(covered / qWordSet.size);
  };

  const now = input.now ?? (() => performance.now());
  const budgetMs = input.budgetMs ?? 25;
  const meet = findBidirectionalBottleneckPaths({
    query,
    graph,
    anchorAIds: beam.slice(0, 1),
    maxPaths: 32,
    maxSeedsPerSide: 4,
    maxNeighborsPerNode: 6,
    maxFrontierStates: 256,
    maxSteps: 4000,
    budgetMs,
    now,
  });
  const close = expandLocalClosure({
    query,
    graph,
    seedIds: beam,
    maxSeeds: 5,
    maxNeighborsPerSeed: 32,
    maxCandidates: 80,
    budgetMs,
    now,
  });
  const closeAuto = expandLocalClosure({
    query,
    graph,
    maxSeeds: 4,
    maxNeighborsPerSeed: 16,
    maxCandidates: 48,
    budgetMs,
    now,
  });

  const closeMap = new Map<string, { rank: number; score: number; edge: number; df: number; newF: number; parents: number; parentBeam: number }>();
  for (let index = 0; index < close.expanded.length; index += 1) {
    const candidate = close.expanded[index];
    if (candidate === undefined) continue;
    closeMap.set(candidate.id, {
      rank: index,
      score: featureRound(candidate.score),
      edge: featureRound(candidate.edgeWeight),
      df: candidate.df,
      newF: featureRound(candidate.newFacetCoverage),
      parents: candidate.parentIds.length,
      parentBeam: candidate.parentIds.filter((parent) => beamSet.has(parent)).length,
    });
  }
  const autoMap = new Map<string, { rank: number; score: number; edge: number; df: number; newF: number; parents: number }>();
  for (let index = 0; index < closeAuto.expanded.length; index += 1) {
    const candidate = closeAuto.expanded[index];
    if (candidate === undefined) continue;
    autoMap.set(candidate.id, {
      rank: index,
      score: featureRound(candidate.score),
      edge: featureRound(candidate.edgeWeight),
      df: candidate.df,
      newF: featureRound(candidate.newFacetCoverage),
      parents: candidate.parentIds.length,
    });
  }
  const autoSeed = new Set(closeAuto.seeds.map((seed) => seed.id));

  const paths = meet.paths.filter((path) => path.nodes.every((id) => poolIds.has(id)));
  interface PathStat {
    count: number;
    minRank: number;
    maxScore: number;
    sumScore: number;
    interiorCount: number;
    endpointCount: number;
    minRankInterior: number;
    maxScoreInterior: number;
    topPathOverlap: number;
    topPathLen: number;
  }
  const pathStats = new Map<string, PathStat>();
  for (let pathIndex = 0; pathIndex < paths.length; pathIndex += 1) {
    const path = paths[pathIndex];
    if (path === undefined) continue;
    const beamOverlap = path.nodes.filter((id) => beamSet.has(id)).length;
    for (let pos = 0; pos < path.nodes.length; pos += 1) {
      const id = path.nodes[pos] as string;
      let stat = pathStats.get(id);
      if (stat === undefined) {
        stat = {
          count: 0,
          minRank: 999,
          maxScore: 0,
          sumScore: 0,
          interiorCount: 0,
          endpointCount: 0,
          minRankInterior: 999,
          maxScoreInterior: 0,
          topPathOverlap: 0,
          topPathLen: 99,
        };
        pathStats.set(id, stat);
      }
      stat.count += 1;
      if (pathIndex < stat.minRank) stat.minRank = pathIndex;
      if (path.score > stat.maxScore) stat.maxScore = path.score;
      stat.sumScore += path.score;
      if (pos > 0 && pos < path.nodes.length - 1) {
        stat.interiorCount += 1;
        if (pathIndex < stat.minRankInterior) stat.minRankInterior = pathIndex;
        if (path.score > stat.maxScoreInterior) stat.maxScoreInterior = path.score;
      } else {
        stat.endpointCount += 1;
      }
      if (pathIndex === 0) {
        stat.topPathOverlap = beamOverlap;
        stat.topPathLen = path.nodes.length;
      }
    }
  }

  const engineMeet = new Map<string, { count: number; maxScore: number }>();
  for (const candidate of candidates) {
    for (const path of candidate.bridgePaths ?? []) {
      if (path.meet !== true) continue;
      for (const id of path.pathIds ?? []) {
        let entry = engineMeet.get(id);
        if (entry === undefined) {
          entry = { count: 0, maxScore: 0 };
          engineMeet.set(id, entry);
        }
        entry.count += 1;
        const pathScore = Number.isFinite(path.pathScore) ? (path.pathScore as number) : 0;
        if (pathScore > entry.maxScore) entry.maxScore = pathScore;
      }
    }
  }

  const featuresByIndex: number[][] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index] as P67WindowCandidate;
    const isBeam = beamSet.has(candidate.id);
    const beamRank = isBeam ? beam.indexOf(candidate.id) : -1;
    const qcov = qcovFor(candidate.id);
    const stat = pathStats.get(candidate.id);
    const closeInfo = closeMap.get(candidate.id);
    const autoInfo = autoMap.get(candidate.id);
    const engineInfo = engineMeet.get(candidate.id);
    const base = featureRound(candidate.baseScore ?? 0);
    const pathCount = stat?.count ?? 0;
    const pathMinRank = stat?.minRank ?? 999;
    const pathMaxScore = featureRound(stat?.maxScore ?? 0);
    const pathSumScore = featureRound(stat?.sumScore ?? 0);
    const pathInteriorCount = stat?.interiorCount ?? 0;
    const pathEndpointCount = stat?.endpointCount ?? 0;
    const pathMinRankInterior = stat?.minRankInterior ?? 999;
    const pathMaxScoreInterior = featureRound(stat?.maxScoreInterior ?? 0);
    const topPathOverlap = stat?.topPathOverlap ?? 0;
    const topPathLen = stat?.topPathLen ?? 99;
    const closeRank = closeInfo?.rank ?? -1;
    const closeScore = closeInfo?.score ?? 0;
    const closeEdge = closeInfo?.edge ?? 0;
    const closeDf = closeInfo?.df ?? 0;
    const closeNewF = closeInfo?.newF ?? 0;
    const closeParents = closeInfo?.parents ?? 0;
    const closeParentBeam = closeInfo?.parentBeam ?? 0;
    const autoRank = autoInfo?.rank ?? -1;
    const autoScore = autoInfo?.score ?? 0;
    const autoEdge = autoInfo?.edge ?? 0;
    const autoSeedFlag = autoSeed.has(candidate.id) ? 1 : 0;
    const engMeetCount = engineInfo?.count ?? 0;
    const engMeetScore = featureRound(engineInfo?.maxScore ?? 0);
    const recHop = candidate.bridgeHopDepth ?? 0;
    const recPath = featureRound(candidate.bridgePathScore ?? 0);
    const recAnchor = featureRound(candidate.bridgeAnchorScore ?? 0);
    const recDirect = candidate.bridgeDirectAnchor ? 1 : 0;
    const recCluster = candidate.bridgeClusterHits ?? 1;
    featuresByIndex.push([
      isBeam ? 1 : 0,
      beamRank === 1 ? 1 : 0,
      beamRank === 2 ? 1 : 0,
      beamRank === 3 ? 1 : 0,
      beamRank === 4 ? 1 : 0,
      base,
      qcov * 3,
      Math.min(4, pathCount),
      inverseRank(pathMinRank),
      pathMaxScore,
      pathSumScore,
      Math.min(4, pathInteriorCount),
      Math.min(4, pathEndpointCount),
      inverseRank(pathMinRankInterior),
      pathMaxScoreInterior,
      topPathOverlap / 4,
      1 / Math.max(1, topPathLen),
      inverseRank(closeRank),
      closeScore,
      closeEdge,
      closeDf > 0 ? 1 / closeDf : 0,
      closeNewF,
      closeParents / 4,
      closeParentBeam / 4,
      inverseRank(autoRank),
      autoScore,
      autoEdge,
      autoSeedFlag,
      Math.min(4, engMeetCount),
      engMeetScore / 2,
      recHop / 4,
      recPath,
      recAnchor,
      recDirect,
      recCluster / 4,
    ]);
  }

  const stabilizeRankFeature = (value: number): number => {
    if (!(value > 0) || !Number.isFinite(value)) return value;
    const rank = Math.max(0, Math.round(1 / value - 1));
    return 1 / (1 + rank - (rank % 2));
  };
  const stabilizedChainFeatures = (features: readonly number[]): number[] => {
    const next = [...features];
    for (const pos of [8, 13, 17, 24]) {
      const value = next[pos];
      if (value !== undefined) next[pos] = stabilizeRankFeature(value);
    }
    const hop = next[30];
    if (hop !== undefined) {
      const steps = Math.max(0, Math.round(hop * 4));
      next[30] = steps > 0 ? (Math.ceil(steps / 2) * 2) / 4 : 0;
    }
    return next;
  };
  const headId = beam[0] as string;
  const scored = candidates
    .map((candidate, index) => {
      const features = featuresByIndex[index] as number[];
      let score = scoreP67ForestCandidate(features, longQuery);
      if (
        protectChains &&
        (pathStats.get(candidate.id)?.interiorCount ?? 0) > 0
      ) {
        score = Math.max(
          score,
          scoreP67ForestCandidate(stabilizedChainFeatures(features), longQuery),
        );
      }
      return {
        id: candidate.id,
        index,
        score: candidate.id === headId ? Number.POSITIVE_INFINITY : score,
      };
    })
    .filter((entry) => entry.id !== headId)
    .sort(
      (left, right) =>
        right.score - left.score ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  const order: string[] = [headId];
  const seen = new Set<string>(order);
  for (const entry of scored) {
    if (order.length >= 5) break;
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    order.push(entry.id);
  }
  for (const id of beamOrder) {
    if (order.length >= 5) break;
    if (seen.has(id)) continue;
    seen.add(id);
    order.push(id);
  }
  return order;
}
