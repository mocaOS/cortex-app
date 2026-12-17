/**
 * Wave 43 — Retrieval Bridge Adapters (zero LLM, pure, deterministic).
 *
 * Two thin, testable adapters that let the retrieval engine wire the Wave 41
 * core primitives behind `--ablate` switches without duplicating their logic:
 *
 * 1. {@link expandMultiHopBridgeCandidates} — depth 3/4 bridge discovery on top
 *    of {@link scoreMultiHopChains} and `buildCrossDocBridgeAdjacency`. It
 *    optionally fetches the adjacency of the bounded hop frontier (top-16
 *    nodes) so depth-3/4 passages behind a hop-2 bridge are visible to the
 *    scorer, then returns novel depth-3/4 bridge ids for cross-encoder
 *    verification plus a bounded (`<= 0.15`) chain boost. It never prepends a
 *    bridge at rank #0: the engine injects `addedCandidateIds` into the
 *    rerank / verification window.
 * 2. {@link applyCoverageConstrainedSynthesis} — synthesis selection wrapping
 *    {@link selectCoverageConstrainedSet}. Source URIs are normalised with
 *    {@link baseDocumentUri} so two chunks of one document share a source key
 *    (same-source duplicate penalty) while two distinct documents stay
 *    independent corroboration / multi-evidence facets. The top
 *    `preserveTopHead` candidates are protected like Wave 39C's
 *    `protectFastHeadOrder`, and the hard `k` upper bound (OB-12) holds.
 *
 * Invariants: no `process.env`, no `CORTEX_*` knob, no dataset/query
 * hardcoding (NORC-7), strict I11 isolation (untrusted nodes/edges never
 * bridge a chain), deterministic ordering everywhere (OB-14).
 */

import {
  DEFAULT_COVERAGE_MAX_CORROBORATIONS,
  selectCoverageConstrainedSet,
  type CorroboratedPair,
  type CoverageConstrainedCandidate,
  type PreservedConflict,
} from "./evidence-set.ts";
import {
  scoreMultiHopChains,
  UNTRUSTED_INTEGRITY,
  type MultiHopChain,
  type MultiHopEdge,
} from "./hop-chain.ts";
import { baseDocumentUri } from "./semantic-gain.ts";

// ---------------------------------------------------------------------------
// Shared constants (documented defaults; never per-suite knobs)
// ---------------------------------------------------------------------------

/** Maximum number of frontier nodes whose adjacency is fetched. */
export const BRIDGE_MAX_FRONTIER_EXPANSION = 16;

/** Beam width handed to `scoreMultiHopChains`. */
export const BRIDGE_MULTI_HOP_BEAM_WIDTH = 16;

/** Chain cap handed to `scoreMultiHopChains`. */
export const BRIDGE_MULTI_HOP_MAX_CHAINS = 32;

/** Default maximum chain depth (passage count) for bridge discovery. */
export const DEFAULT_BRIDGE_MAX_DEPTH = 4;

/** Default cap on novel bridge ids added to the verification window. */
export const DEFAULT_BRIDGE_MAX_ADDED_CANDIDATES = 8;

/** Default minimum chain score for a bridge chain to count. */
export const DEFAULT_BRIDGE_MIN_CHAIN_SCORE = 0.15;

/** Upper bound of the per-evidence chain boost returned by the adapter. */
export const BRIDGE_MAX_CHAIN_BOOST = 0.15;

/** Default number of highest-confidence head candidates protected. */
export const DEFAULT_SYNTHESIS_PRESERVE_TOP_HEAD = 2;

// ---------------------------------------------------------------------------
// 1. Depth-3/4 multi-hop bridge candidate expansion
// ---------------------------------------------------------------------------

/** One undirected evidence-neighbour edge as the bridge adapter sees it. */
export interface RetrievalBridgeNeighbor {
  id: string;
  weight: number;
  /** Optional edge integrity (`"untrusted_external"` poisons the edge, I11). */
  integrity?: string;
  /** Optional generic-hub degree for hub damping. */
  hubDegree?: number;
}

/** Callback fetching adjacency for the bounded frontier in one round. */
export type ExpandNeighborsFn = (
  ids: readonly string[],
) => ReadonlyMap<string, readonly { id: string; weight: number }[]>;

export interface ExpandMultiHopBridgeInput {
  /** Current top-ranked evidence ids the chains start from (e.g. top-6). */
  seedIds: readonly string[];
  /** Ids already present in the pre-rerank window (never re-added). */
  existingCandidateIds: ReadonlySet<string>;
  /** Calibrated `[0, 1]` base scores of seeds and neighbours. */
  baseScores: ReadonlyMap<string, number>;
  /** Trusted adjacency map (e.g. `buildCrossDocBridgeAdjacency` output). */
  adjacency: ReadonlyMap<string, readonly RetrievalBridgeNeighbor[]>;
  /**
   * Optional callback fetching adjacency for bounded frontier nodes so
   * depth-3/4 passages behind hop-2 bridges become traversable. Total frontier
   * nodes expanded across rounds is capped at
   * {@link BRIDGE_MAX_FRONTIER_EXPANSION}.
   */
  expandNeighbors?: ExpandNeighborsFn;
  /** Node integrity map for strict I11 poison isolation. */
  integrityByEvidenceId: ReadonlyMap<string, string>;
  /** Optional hub degree per evidence id (attached to incident edges). */
  hubDegreeByEvidenceId?: ReadonlyMap<string, number>;
  /** Optional query-facet coverage per evidence id. */
  facetsByEvidenceId?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Maximum chain depth (passage count): 2, 3 or 4; default `4`. */
  maxDepth?: 2 | 3 | 4;
  /** Maximum novel bridge ids returned; default `8`. */
  maxAddedCandidates?: number;
  /** Minimum chain score counted as a discovered bridge; default `0.15`. */
  minChainScore?: number;
}

export interface ExpandMultiHopBridgeResult {
  /**
   * Novel depth-3/4 bridge ids not already in the pre-rerank window, sorted by
   * best chain score desc then id asc and capped at `maxAddedCandidates`.
   * Callers inject these into the cross-encoder / chain-verification window —
   * never directly at rank #0.
   */
  addedCandidateIds: string[];
  /**
   * Bounded `[0, 0.15]` tie-breaking / promotion boost per evidence id that
   * participates in a verified depth-3/4 chain (best chain score scaled).
   */
  chainBoostByEvidenceId: Map<string, number>;
  /** Top verified depth-3/4 chains above `minChainScore`, telemetry only. */
  chains: MultiHopChain[];
}

/** Locale-independent id comparison (OB-14 determinism). */
function compareIds(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function isUntrustedIntegrity(integrity: string | undefined): boolean {
  return (
    typeof integrity === "string" &&
    integrity.trim().toLowerCase() === UNTRUSTED_INTEGRITY
  );
}

function clamp01(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function sanitizeBridgeDepth(value: number | undefined): 2 | 3 | 4 {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_BRIDGE_MAX_DEPTH;
  const floored = Math.floor(value);
  if (floored <= 2) return 2;
  if (floored === 3) return 3;
  return 4;
}

function sanitizeNonNegativeInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  return floored >= 0 ? floored : fallback;
}

function sanitizeMinChainScore(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_BRIDGE_MIN_CHAIN_SCORE;
  }
  return clamp01(value);
}

/** Normalises one adjacency list, dropping malformed / non-positive entries. */
function normalizeAdjacencyList(
  edges: readonly RetrievalBridgeNeighbor[] | undefined,
): RetrievalBridgeNeighbor[] {
  const out: RetrievalBridgeNeighbor[] = [];
  for (const edge of edges ?? []) {
    if (edge === null || typeof edge !== "object") continue;
    const id = typeof edge.id === "string" ? edge.id.trim() : "";
    if (id.length === 0) continue;
    if (typeof edge.weight !== "number" || !Number.isFinite(edge.weight)) continue;
    if (edge.weight <= 0) continue;
    out.push({
      id,
      weight: Math.min(1, edge.weight),
      ...(typeof edge.integrity === "string" ? { integrity: edge.integrity } : {}),
      ...(typeof edge.hubDegree === "number" && Number.isFinite(edge.hubDegree)
        ? { hubDegree: edge.hubDegree }
        : {}),
    });
  }
  return out;
}

function cloneAdjacency(
  source: ReadonlyMap<string, readonly RetrievalBridgeNeighbor[]>,
): Map<string, RetrievalBridgeNeighbor[]> {
  const out = new Map<string, RetrievalBridgeNeighbor[]>();
  for (const [rawFrom, edges] of source) {
    if (typeof rawFrom !== "string") continue;
    const from = rawFrom.trim();
    if (from.length === 0) continue;
    const list = normalizeAdjacencyList(edges);
    if (list.length > 0) out.set(from, list);
  }
  return out;
}

/**
 * Merge one fetched adjacency map into `working` (never mutates the caller's
 * map). Only requested frontier keys are accepted; duplicate edges keep the
 * higher weight.
 */
function mergeExpandedAdjacency(
  working: Map<string, RetrievalBridgeNeighbor[]>,
  requested: ReadonlySet<string>,
  fetched: ReadonlyMap<string, readonly { id: string; weight: number }[]> | undefined,
  integrityByEvidenceId: ReadonlyMap<string, string>,
): boolean {
  if (fetched === undefined || fetched === null) return false;
  const untrustedFrom = (id: string): boolean =>
    isUntrustedIntegrity(integrityByEvidenceId.get(id));
  let added = false;
  for (const [rawFrom, edges] of fetched) {
    if (typeof rawFrom !== "string") continue;
    const from = rawFrom.trim();
    if (from.length === 0 || !requested.has(from)) continue;
    if (untrustedFrom(from)) continue;
    const normalized = normalizeAdjacencyList(
      edges as readonly RetrievalBridgeNeighbor[] | undefined,
    );
    if (normalized.length === 0) continue;
    let existing = working.get(from);
    if (existing === undefined) {
      existing = [];
      working.set(from, existing);
    }
    for (const edge of normalized) {
      if (untrustedFrom(edge.id)) continue;
      const hit = existing.find((entry) => entry.id === edge.id);
      if (hit === undefined) {
        existing.push(edge);
        added = true;
      } else if (edge.weight > hit.weight) {
        hit.weight = edge.weight;
        if (edge.integrity !== undefined) hit.integrity = edge.integrity;
        added = true;
      }
    }
  }
  return added;
}

interface FrontierCandidate {
  id: string;
  distance: number;
}

/**
 * Undirected BFS from the seeds over the working adjacency, returning nodes
 * within `maxHops` that have not been expanded yet and are not untrusted.
 */
function collectFrontierNodes(
  working: ReadonlyMap<string, readonly RetrievalBridgeNeighbor[]>,
  seeds: readonly string[],
  maxHops: number,
  expanded: ReadonlySet<string>,
  isUntrusted: (id: string) => boolean,
): FrontierCandidate[] {
  if (maxHops <= 0) return [];
  const undirected = new Map<string, string[]>();
  const addLink = (from: string, to: string): void => {
    if (from.length === 0 || to.length === 0 || from === to) return;
    let list = undirected.get(from);
    if (list === undefined) {
      list = [];
      undirected.set(from, list);
    }
    if (!list.includes(to)) list.push(to);
  };
  for (const [from, edges] of working) {
    for (const edge of edges ?? []) {
      addLink(from, edge.id);
      addLink(edge.id, from);
    }
  }

  const distance = new Map<string, number>();
  const queue: string[] = [];
  for (const seed of seeds) {
    if (seed.length === 0) continue;
    if (distance.has(seed)) continue;
    distance.set(seed, 0);
    queue.push(seed);
  }
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) continue;
    const currentDistance = distance.get(current) ?? 0;
    if (currentDistance >= maxHops) continue;
    const neighbours = undirected.get(current) ?? [];
    for (const next of neighbours) {
      if (distance.has(next)) continue;
      distance.set(next, currentDistance + 1);
      queue.push(next);
    }
  }

  const frontier: FrontierCandidate[] = [];
  for (const [id, hops] of distance) {
    if (hops <= 0 || hops > maxHops) continue;
    if (expanded.has(id)) continue;
    if (isUntrusted(id)) continue;
    frontier.push({ id, distance: hops });
  }
  frontier.sort(
    (a, b) =>
      a.distance - b.distance || compareIds(a.id, b.id),
  );
  return frontier;
}

/**
 * Expand depth-3/4 bridge discovery from a ranked seed set.
 *
 * Pipeline:
 *  1. Optionally call `expandNeighbors` for bounded frontier nodes reachable
 *     from the seeds (distance `1..maxDepth-2`), in at most `maxDepth - 2`
 *     rounds and at most {@link BRIDGE_MAX_FRONTIER_EXPANSION} nodes total.
 *     This makes depth-3/4 passages behind hop-2 bridges visible to the scorer.
 *  2. Run {@link scoreMultiHopChains} with fixed `beamWidth: 16`,
 *     `maxChains: 32`, and the caller's I11 integrity map.
 *  3. Keep depth-3/4 chains with `score >= minChainScore`; collect novel
 *     bridge ids (hop layer 3/4) not already in `existingCandidateIds`, and a
 *     bounded `[0, 0.15]` boost per participating evidence id.
 *
 * Pure and deterministic: inputs are never mutated; ties break by id asc.
 * `maxDepth: 2` performs no frontier expansion and returns no added
 * candidates or boosts.
 */
export function expandMultiHopBridgeCandidates(
  input: ExpandMultiHopBridgeInput,
): ExpandMultiHopBridgeResult {
  const maxDepth = sanitizeBridgeDepth(input.maxDepth);
  const maxAdded = sanitizeNonNegativeInt(
    input.maxAddedCandidates,
    DEFAULT_BRIDGE_MAX_ADDED_CANDIDATES,
  );
  const minChainScore = sanitizeMinChainScore(input.minChainScore);
  const integrity = input.integrityByEvidenceId ?? new Map<string, string>();

  const untrustedNodeIds = new Set<string>();
  for (const [rawId, value] of integrity) {
    if (typeof rawId !== "string") continue;
    const id = rawId.trim();
    if (id.length === 0) continue;
    if (isUntrustedIntegrity(value)) untrustedNodeIds.add(id);
  }
  const isUntrusted = (id: string): boolean => untrustedNodeIds.has(id);

  const seedSet = new Set<string>();
  for (const rawSeed of input.seedIds ?? []) {
    if (typeof rawSeed !== "string") continue;
    const seed = rawSeed.trim();
    if (seed.length === 0) continue;
    if (isUntrusted(seed)) continue;
    seedSet.add(seed);
  }
  const seeds = [...seedSet].sort(compareIds);

  const existing = new Set<string>();
  for (const rawId of input.existingCandidateIds ?? []) {
    if (typeof rawId !== "string") continue;
    const id = rawId.trim();
    if (id.length > 0) existing.add(id);
  }

  const baseScores = input.baseScores ?? new Map<string, number>();
  const working = cloneAdjacency(input.adjacency ?? new Map());

  // 1. Bounded frontier expansion so hidden depth-3/4 passages are reachable.
  const expandNeighbors = input.expandNeighbors;
  if (expandNeighbors !== undefined && maxDepth > 2 && seeds.length > 0) {
    const expanded = new Set<string>();
    let expandedBudgetUsed = 0;
    const maxRoundHops = maxDepth - 2;
    for (let round = 0; round < maxDepth - 2; round += 1) {
      const remainingBudget = BRIDGE_MAX_FRONTIER_EXPANSION - expandedBudgetUsed;
      if (remainingBudget <= 0) break;
      const frontier = collectFrontierNodes(
        working,
        seeds,
        maxRoundHops,
        expanded,
        isUntrusted,
      );
      if (frontier.length === 0) break;
      // Rank deterministically by base score desc then hop distance asc then id.
      const ranked = [...frontier].sort((a, b) => {
        const scoreA = baseScores.get(a.id);
        const scoreB = baseScores.get(b.id);
        const finiteA =
          typeof scoreA === "number" && Number.isFinite(scoreA) ? scoreA : 0;
        const finiteB =
          typeof scoreB === "number" && Number.isFinite(scoreB) ? scoreB : 0;
        if (finiteA !== finiteB) return finiteB - finiteA;
        if (a.distance !== b.distance) return a.distance - b.distance;
        return compareIds(a.id, b.id);
      });
      const batch = ranked.slice(0, remainingBudget).map((entry) => entry.id);
      if (batch.length === 0) break;
      const requested = new Set(batch);
      for (const id of batch) expanded.add(id);
      expandedBudgetUsed += batch.length;

      let fetched:
        | ReadonlyMap<string, readonly { id: string; weight: number }[]>
        | undefined;
      try {
        fetched = expandNeighbors(batch);
      } catch {
        // Fail-open: bridge expansion is an enhancement, never a hard dependency.
        break;
      }
      const added = mergeExpandedAdjacency(working, requested, fetched, integrity);
      if (!added) break;
    }
  }

  // Enrich edges with hub degrees from the node-level map before scoring.
  const enrichedAdjacency = new Map<string, MultiHopEdge[]>();
  for (const [from, edges] of working) {
    const list: MultiHopEdge[] = edges.map((edge) => {
      const hubDegree =
        edge.hubDegree ?? input.hubDegreeByEvidenceId?.get(edge.id);
      return {
        id: edge.id,
        weight: edge.weight,
        ...(edge.integrity !== undefined ? { integrity: edge.integrity } : {}),
        ...(typeof hubDegree === "number" && Number.isFinite(hubDegree)
          ? { hubDegree }
          : {}),
      };
    });
    enrichedAdjacency.set(from, list);
  }

  // 2. Score multi-hop chains (I11-safe inside scoreMultiHopChains).
  if (seeds.length === 0) {
    return {
      addedCandidateIds: [],
      chainBoostByEvidenceId: new Map<string, number>(),
      chains: [],
    };
  }

  const scored = scoreMultiHopChains({
    seedIds: seeds,
    adjacency: enrichedAdjacency,
    baseScores,
    integrityByEvidenceId: integrity,
    facetsByEvidenceId: input.facetsByEvidenceId,
    maxDepth,
    beamWidth: BRIDGE_MULTI_HOP_BEAM_WIDTH,
    maxChains: BRIDGE_MULTI_HOP_MAX_CHAINS,
  });

  // 3. Keep only verified depth-3/4 chains above the score floor.
  const qualifyingChains = scored.chains
    .filter((chain) => chain.depth >= 3 && chain.score >= minChainScore)
    .slice(0, BRIDGE_MULTI_HOP_MAX_CHAINS);

  // Novel depth-3/4 bridge ids (hop layer 3/4 only) with best chain score.
  const candidateBest = new Map<string, number>();
  for (const chain of qualifyingChains) {
    for (let index = 2; index < chain.nodes.length; index += 1) {
      const id = chain.nodes[index];
      if (id === undefined) continue;
      if (isUntrusted(id) || seedSet.has(id) || existing.has(id)) continue;
      const previous = candidateBest.get(id);
      if (previous === undefined || chain.score > previous) {
        candidateBest.set(id, chain.score);
      }
    }
  }
  const addedCandidateIds = [...candidateBest.entries()]
    .sort((a, b) => b[1] - a[1] || compareIds(a[0], b[0]))
    .slice(0, maxAdded)
    .map(([id]) => id);

  // Bounded `[0, 0.15]` boost per evidence id participating in a chain.
  const boostBest = new Map<string, number>();
  for (const chain of qualifyingChains) {
    for (const node of chain.nodes) {
      if (isUntrusted(node)) continue;
      const previous = boostBest.get(node);
      if (previous === undefined || chain.score > previous) {
        boostBest.set(node, chain.score);
      }
    }
  }
  const chainBoostByEvidenceId = new Map<string, number>();
  for (const id of [...boostBest.keys()].sort(compareIds)) {
    const best = boostBest.get(id) ?? 0;
    chainBoostByEvidenceId.set(
      id,
      Math.min(BRIDGE_MAX_CHAIN_BOOST, BRIDGE_MAX_CHAIN_BOOST * clamp01(best)),
    );
  }

  return {
    addedCandidateIds,
    chainBoostByEvidenceId,
    chains: qualifyingChains,
  };
}

// ---------------------------------------------------------------------------
// 2. Coverage-constrained synthesis selection
// ---------------------------------------------------------------------------

/** One synthesis candidate as the adapter sees it. */
export interface SynthesisCandidateInput {
  id: string;
  /** Calibrated retrieval relevance in `[0, 1]` (values outside clamp). */
  score: number;
  /** Canonical source URI; chunk / part fragments are stripped for identity. */
  sourceUri?: string;
  /** Author / assertedBy identity for independent corroboration detection. */
  principalId?: string;
  /** Optional claim identity. */
  claimKey?: string;
  /** Query facets / themes / entities covered by this candidate. */
  facets?: readonly string[];
  /** Optional dense vector for near-duplicate / corroboration scoring. */
  vector?: Float32Array;
  /** Conflicting candidate ids that must be preserved as a contested pair. */
  contradictsIds?: readonly string[];
  /** Bridge-chain partner ids whose joint selection earns a completeness bonus. */
  chainIds?: readonly string[];
  /** Optional token estimate charged against `tokenBudget`. */
  tokenCost?: number;
}

export interface ApplyCoverageConstrainedSynthesisInput {
  candidates: readonly SynthesisCandidateInput[];
  /** Hard upper bound on selected items (OB-12; floored, negatives clamp 0). */
  k: number;
  /**
   * Number of highest-confidence candidates protected at the head (default
   * `2`), so crisp single-document / top-2 precision never regresses.
   */
  preserveTopHead?: number;
  /** Max corroborating members per claim exempt from redundancy; default `2`. */
  maxCorroborationsPerClaim?: number;
  /** Optional hard token budget; candidates that do not fit are skipped. */
  tokenBudget?: number;
}

export interface ApplyCoverageConstrainedSynthesisResult {
  /**
   * Full deterministic ordering of the deduplicated pool: selected ids first
   * (protected head in head order, then canonical relevance desc / id asc),
   * followed by dropped ids in canonical order.
   */
  orderedIds: string[];
  /** Selected ids in final order; length is always `<= k`. */
  selectedIds: string[];
  /** Dropped ids in canonical relevance desc / id asc order. */
  droppedIds: string[];
  /** Fraction of the pool's required facets covered by the selected set. */
  coverageFraction: number;
  /** Independent high-cosine corroborating pairs within the selection. */
  corroboratedPairs: CorroboratedPair[];
  /** Contested pairs preserved together in the selection. */
  preservedConflicts: PreservedConflict[];
}

function synthesisRelevance(score: number): number {
  return Number.isFinite(score) ? clamp01(score) : 0;
}

function normalizeSynthesisCandidate(
  candidate: SynthesisCandidateInput,
): CoverageConstrainedCandidate {
  const id = typeof candidate.id === "string" ? candidate.id : String(candidate.id ?? "");
  const sourceKey = baseDocumentUri(candidate.sourceUri);
  return {
    id,
    relevance: synthesisRelevance(candidate.score),
    ...(candidate.facets !== undefined ? { facets: candidate.facets } : {}),
    ...(sourceKey !== undefined ? { sourceKey } : {}),
    ...(candidate.principalId !== undefined
      ? { principalId: candidate.principalId }
      : {}),
    ...(candidate.claimKey !== undefined ? { claimKey: candidate.claimKey } : {}),
    ...(candidate.contradictsIds !== undefined
      ? { contradictsIds: candidate.contradictsIds }
      : {}),
    ...(candidate.chainIds !== undefined ? { chainIds: candidate.chainIds } : {}),
    ...(candidate.vector !== undefined ? { vector: candidate.vector } : {}),
    ...(candidate.tokenCost !== undefined ? { tokenCost: candidate.tokenCost } : {}),
  };
}

function compareSynthesisCanonical(
  left: CoverageConstrainedCandidate,
  right: CoverageConstrainedCandidate,
): number {
  const leftRelevance = synthesisRelevance(left.relevance);
  const rightRelevance = synthesisRelevance(right.relevance);
  if (leftRelevance !== rightRelevance) return rightRelevance - leftRelevance;
  return compareIds(left.id, right.id);
}

function candidateTokenCost(candidate: CoverageConstrainedCandidate): number {
  const cost = candidate.tokenCost;
  if (typeof cost !== "number" || !Number.isFinite(cost) || cost <= 0) return 0;
  return cost;
}

function collectRequiredFacets(
  pool: readonly CoverageConstrainedCandidate[],
): string[] {
  const facets = new Set<string>();
  for (const candidate of pool) {
    for (const facet of candidate.facets ?? []) {
      if (typeof facet === "string" && facet.length > 0) facets.add(facet);
    }
  }
  return [...facets].sort(compareIds);
}

/**
 * Corroboration- and coverage-aware synthesis selection for
 * `global_synthesis` / `comparative_dual`.
 *
 * Behavior:
 *  1. Each `sourceUri` is normalised with {@link baseDocumentUri} (`#chunk` /
 *     `?part` fragments stripped) so two chunks of the same document share a
 *     `sourceKey` and pay the same-source duplicate penalty, while distinct
 *     documents stay independent corroboration (`distinct sourceKey`) or
 *     multi-evidence facets.
 *  2. Selection is delegated to {@link selectCoverageConstrainedSet} under the
 *     hard `k` bound (OB-12), optional `tokenBudget`, and
 *     `maxCorroborationsPerClaim` (default `2`).
 *  3. The top `preserveTopHead` candidates by calibrated score desc / id asc
 *     (default `2`) are protected: if the coverage selector dropped one, it is
 *     swapped in for the lowest-ranked non-head selected candidate without
 *     exceeding `k` (or a finite `tokenBudget`), mirroring Wave 39C's
 *     `protectFastHeadOrder` non-regression guard.
 *  4. Diagnostics (`coverageFraction`, `corroboratedPairs`,
 *     `preservedConflicts`) are computed for the final selected set against
 *     the pool's facet universe, deterministically.
 *
 * Pure: the input array, candidates and vectors are never mutated.
 */
export function applyCoverageConstrainedSynthesis(
  input: ApplyCoverageConstrainedSynthesisInput,
): ApplyCoverageConstrainedSynthesisResult {
  const budget =
    Number.isFinite(input.k) && input.k > 0 ? Math.floor(input.k) : 0;
  const normalized = (input.candidates ?? []).map((candidate) =>
    normalizeSynthesisCandidate(candidate),
  );

  const rawPreserve = input.preserveTopHead;
  const preserveTopHead =
    rawPreserve === undefined || !Number.isFinite(rawPreserve)
      ? DEFAULT_SYNTHESIS_PRESERVE_TOP_HEAD
      : Math.max(0, Math.floor(rawPreserve));
  const tokenBudget =
    typeof input.tokenBudget === "number" && Number.isFinite(input.tokenBudget)
      ? Math.max(0, input.tokenBudget)
      : undefined;
  const maxCorroborations =
    typeof input.maxCorroborationsPerClaim === "number" &&
    Number.isFinite(input.maxCorroborationsPerClaim)
      ? Math.max(0, Math.floor(input.maxCorroborationsPerClaim))
      : DEFAULT_COVERAGE_MAX_CORROBORATIONS;

  const primary = selectCoverageConstrainedSet(normalized, {
    k: budget,
    ...(tokenBudget !== undefined ? { tokenBudget } : {}),
    maxCorroborationsPerClaim: maxCorroborations,
  });

  // The selector's selected + dropped cover the deduplicated canonical pool.
  const pool = [...primary.selected, ...primary.dropped];
  const poolById = new Map<string, CoverageConstrainedCandidate>();
  for (const candidate of pool) {
    if (!poolById.has(candidate.id)) poolById.set(candidate.id, candidate);
  }

  // Deterministic head = top preserveTopHead by relevance desc, id asc.
  const headLimit = Math.min(budget, preserveTopHead, pool.length);
  const headIds = [...pool]
    .sort(compareSynthesisCanonical)
    .slice(0, headLimit)
    .map((candidate) => candidate.id);
  const headSet = new Set(headIds);

  const selected: CoverageConstrainedCandidate[] = [...primary.selected];
  const selectedIds = new Set<string>(selected.map((candidate) => candidate.id));

  const totalCostOf = (list: readonly CoverageConstrainedCandidate[]): number => {
    let total = 0;
    for (const candidate of list) total += candidateTokenCost(candidate);
    return total;
  };

  // Enforce head preservation without exceeding hard k or tokenBudget.
  for (const id of headIds) {
    if (selectedIds.has(id)) continue;
    const headCandidate = poolById.get(id);
    if (headCandidate === undefined) continue;
    const headCost = candidateTokenCost(headCandidate);

    if (selected.length < budget) {
      if (
        tokenBudget !== undefined &&
        totalCostOf(selected) + headCost > tokenBudget
      ) {
        continue;
      }
      selected.push(headCandidate);
      selectedIds.add(id);
      continue;
    }

    // At budget: replace the lowest-ranked non-head selected candidate.
    const nonHeadIndices: number[] = [];
    for (let index = 0; index < selected.length; index += 1) {
      const candidate = selected[index];
      if (candidate === undefined) continue;
      if (headSet.has(candidate.id)) continue;
      nonHeadIndices.push(index);
    }
    if (nonHeadIndices.length === 0) continue;
    nonHeadIndices.sort((left, right) => {
      const a = selected[left];
      const b = selected[right];
      if (a === undefined || b === undefined) return 0;
      // Worst first: lowest relevance, then largest id.
      const relevanceOrder =
        synthesisRelevance(a.relevance) - synthesisRelevance(b.relevance);
      if (relevanceOrder !== 0) return relevanceOrder;
      return compareIds(b.id, a.id);
    });
    const currentCost = totalCostOf(selected);
    const replaceIndex = nonHeadIndices.find((index) => {
      const displaced = selected[index];
      if (displaced === undefined) return false;
      if (tokenBudget === undefined) return true;
      const nextCost =
        currentCost - candidateTokenCost(displaced) + headCost;
      return nextCost <= tokenBudget;
    });
    if (replaceIndex === undefined) continue;
    const displaced = selected[replaceIndex];
    if (displaced === undefined) continue;
    selectedIds.delete(displaced.id);
    selected[replaceIndex] = headCandidate;
    selectedIds.add(id);
  }

  // Final selected order: protected head in head order, rest canonical.
  const headOrder: CoverageConstrainedCandidate[] = [];
  const nonHead: CoverageConstrainedCandidate[] = [];
  for (const id of headIds) {
    const candidate = poolById.get(id);
    if (candidate !== undefined && selectedIds.has(id)) headOrder.push(candidate);
  }
  for (const candidate of selected) {
    if (headSet.has(candidate.id)) continue;
    nonHead.push(candidate);
  }
  nonHead.sort(compareSynthesisCanonical);
  const finalSelected = [...headOrder, ...nonHead];

  const finalSelectedIds = finalSelected.map((candidate) => candidate.id);
  const finalSelectedSet = new Set(finalSelectedIds);

  const dropped = pool
    .filter((candidate) => !finalSelectedSet.has(candidate.id))
    .sort(compareSynthesisCanonical);
  const droppedIds = dropped.map((candidate) => candidate.id);

  // Diagnostics for the final selected set, delegated to the selector with the
  // full pool's facet universe so coverageFraction stays pool-relative.
  let coverageFraction = 0;
  let corroboratedPairs: CorroboratedPair[] = [];
  let preservedConflicts: PreservedConflict[] = [];
  if (finalSelected.length > 0) {
    const requiredFacets = collectRequiredFacets(pool);
    const diagnostics = selectCoverageConstrainedSet(finalSelected, {
      k: finalSelected.length,
      requiredFacets,
      maxCorroborationsPerClaim: maxCorroborations,
    });
    coverageFraction = diagnostics.coverageFraction;
    corroboratedPairs = diagnostics.corroboratedPairs;
    preservedConflicts = diagnostics.preservedConflicts;
  }

  return {
    orderedIds: [...finalSelectedIds, ...droppedIds],
    selectedIds: finalSelectedIds,
    droppedIds,
    coverageFraction,
    corroboratedPairs,
    preservedConflicts,
  };
}
