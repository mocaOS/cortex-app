/**
 * Wave 35 Leaf Tier D — flow-pruned path enumeration, path-endpoint slot
 * partitioning and the common-neighbor gap closer.
 *
 * A deep multi-hop question is answered by a *path* of passages, not by a single
 * high-scoring chunk: the first hop names the bridge entity, the last hop carries
 * the attribute, and the middle hops only carry the relation between them.
 * Ranking those hops by fusion score collapses the window onto hop 1, so three
 * pure helpers organize the retrieved evidence instead:
 *
 * 1. {@link enumerateFlowPaths} — PathRAG-style flow pruning. Flow starts at the
 *    query's seeds, splits evenly over each node's outgoing typed edges and is
 *    discounted by `alpha` per hop, so a path is scored by the *structural*
 *    support it carries rather than by lexical similarity. Nodes below `theta`
 *    are pruned; the remaining simple paths of `1..depth` edges are deduped by
 *    node set and ranked deterministically.
 * 2. {@link partitionSlotsByPathEndpoint} — one reserved slot per distinct path
 *    terminal, so a single three-hop path cannot monopolize every deep slot and
 *    evict the other paths' answers.
 * 3. {@link findCommonNeighborBridges} / {@link proposeFragmentationRepair} —
 *    the 4-hop gap closer. A fragmented set whose members share an unselected
 *    common neighbor is missing exactly one bridge passage; promoting that
 *    neighbor is the only repair that *strictly* increases the set's internal
 *    connectivity (WikiSetRisk, arXiv:2612.09466), and it is accepted only then.
 * 4. {@link completeCoherentSubgraphWindow} — the two-pass window completion.
 *    Pass 1 runs the common-neighbor repair at a lower fragmentation floor
 *    (`0.25`), which is what the live Wave 37 4-hop window needed: the set sat
 *    at `0.50` with the bridging passage right at rank `#6`, so the `0.65`
 *    repair never fired. Pass 2 completes a chain tail: an isolated rank `#4`
 *    / `#5` member is swapped for the best structurally connected tail
 *    candidate (`#6..#10`) that also keeps its calibrated score.
 *
 * Everything here is pure and deterministic: no clock, no randomness, no I/O, no
 * model call, no dataset name, no environment variable. Every ordering is either
 * an explicit code-unit comparison or the caller's own input order.
 */

import { computeSetFragmentation, type FragmentingEdge } from "./hop-chain.ts";

/** Hard cap on the typed edges one enumerated path may walk (4 entities). */
export const MAX_FLOW_PATH_DEPTH = 3;
/** Default per-hop flow discount: a hop-3 node carries `alpha²` of a seed. */
export const DEFAULT_FLOW_ALPHA = 0.8;
/** Default prune threshold: non-seed nodes below it never join a path. */
export const DEFAULT_FLOW_THETA = 0.02;
/** Default number of ranked paths returned. */
export const DEFAULT_MAX_FLOW_PATHS = 12;
/**
 * Hard cap on the number of raw simple paths one enumeration may collect.
 *
 * `theta` bounds *which* nodes a path may use, not *how many* paths exist: a
 * caller that passes `theta = 0` on a dense hub admits the whole reachable
 * subgraph, and a depth-3 walk over it is thousands of simple paths. The cap
 * makes enumeration bounded regardless of the threshold, so a pathological graph
 * can never turn one query into an unbounded search; discarded branches are
 * counted in `prunedPaths`.
 */
export const MAX_ENUMERATED_PATHS = 2_000;
/** Default cap on common-neighbor bridges returned. */
export const DEFAULT_MAX_BRIDGES = 3;
/** Default fragmentation above which a set is worth repairing. */
export const DEFAULT_MIN_FRAGMENTATION = 0.65;
/**
 * Window-completion fragmentation floor for the common-neighbor pass.
 *
 * Lower than {@link DEFAULT_MIN_FRAGMENTATION} on purpose: the live Wave 37
 * 4-hop window sat at `0.50` (three of five members connected) with the one
 * bridging passage at rank `#6`, so a `0.65` floor never fired. `0.25` admits
 * exactly those "one bridge short" windows while a fully connected set
 * (`0.0`) is never touched.
 */
export const DEFAULT_COHERENT_MIN_FRAGMENTATION = 0.25;
/** Default minimum undirected edge weight that counts as a chain-tail link. */
export const DEFAULT_COHERENT_MIN_TAIL_WEIGHT = 0.3;
/** Default tail-vs-evicted score ratio a chain-tail replacement must hold. */
export const DEFAULT_COHERENT_MIN_TAIL_SCORE_RATIO = 0.55;
/** Default cap on substitutions one window completion may make. */
export const DEFAULT_COHERENT_MAX_SWAPS = 2;
/**
 * Bridge weight a common-neighbor promotion needs when the bridge is *not* one
 * of the caller's tail candidates (two rare anchors, never a `df = 12` hub).
 */
export const COHERENT_BRIDGE_MIN_TOTAL_WEIGHT = 0.7;

// ---------------------------------------------------------------------------
// Deterministic coercion helpers
// ---------------------------------------------------------------------------

/** Code-unit comparison — locale-independent, so ordering is reproducible. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function clamp01(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Trimmed, non-empty entity / evidence id (`""` when the value carries none). */
function normalizeId(value: unknown): string {
  return String(value ?? "").trim();
}

/** Depth clamped into `1..MAX_FLOW_PATH_DEPTH`. */
function clampDepth(value: unknown): number {
  const number = Math.floor(finiteOr(value, MAX_FLOW_PATH_DEPTH));
  if (number < 1) return 1;
  if (number > MAX_FLOW_PATH_DEPTH) return MAX_FLOW_PATH_DEPTH;
  return number;
}

/** Non-negative integer cap (`0` for anything unusable). */
function clampCount(value: unknown, fallback: number): number {
  const number = Math.floor(finiteOr(value, fallback));
  return number > 0 ? number : 0;
}

// ---------------------------------------------------------------------------
// Flow-pruned path enumeration (PathRAG)
// ---------------------------------------------------------------------------

/** One directed typed edge as the flow pass sees it. */
export interface FlowEdge {
  from: string;
  to: string;
}

/** One enumerated path: its entity chain, its flow and its per-hop evidence. */
export interface FlowPath {
  /** Ordered entity chain; `entities.length - 1` edges (hops). */
  entities: string[];
  /** Edge count of the chain (`entities.length - 1`). */
  hops: number;
  /** Aggregate flow of the chain: `sum` of the node flows along it. */
  flow: number;
  /**
   * Evidence ids per hop, aligned with {@link entities}: entry `i` is the
   * evidence the caller attached to `entities[i]` via `evidenceByEntity`.
   */
  evidenceByHop: string[][];
}

export interface FlowPathResult {
  /** Ranked, deduped paths — at most `maxPaths`. */
  paths: FlowPath[];
  /** Every node that received flow, sorted (seeds and propagated nodes). */
  visitedNodes: string[];
  /** Non-seed nodes whose flow fell below `theta`, sorted. */
  prunedNodes: string[];
  /**
   * Simple paths discarded by the {@link MAX_ENUMERATED_PATHS} hard cap, by
   * node-set dedup or by the `maxPaths` cap.
   */
  prunedPaths: number;
}

export interface FlowPathOptions {
  /** Query seeds: each starts with `1 / seeds.length` flow. */
  seeds: readonly string[];
  /** Directed typed edges the flow propagates over. */
  edges: readonly FlowEdge[];
  /** Evidence ids per entity, mapped onto {@link FlowPath.evidenceByHop}. */
  evidenceByEntity?: ReadonlyMap<string, readonly string[]>;
  /** Maximum path length in edges, capped at {@link MAX_FLOW_PATH_DEPTH}. */
  depth?: number;
  /** Per-hop flow discount in `[0, 1]`; defaults to `0.8`. */
  alpha?: number;
  /** Prune threshold for non-seed nodes; defaults to `0.02`. */
  theta?: number;
  /** Number of ranked paths returned; defaults to `12`. */
  maxPaths?: number;
}

/** Sorted, de-duplicated out-neighbour list per entity (no self-loops). */
function buildOutAdjacency(edges: readonly FlowEdge[]): Map<string, string[]> {
  const out = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge === null || typeof edge !== "object") continue;
    const from = normalizeId(edge.from);
    const to = normalizeId(edge.to);
    if (from.length === 0 || to.length === 0 || from === to) continue;
    const set = out.get(from) ?? new Set<string>();
    set.add(to);
    out.set(from, set);
  }
  const sorted = new Map<string, string[]>();
  for (const [from, set] of out) sorted.set(from, [...set].sort(compareCodeUnits));
  return sorted;
}

/**
 * PathRAG flow propagation over the typed subgraph.
 *
 * `S(start) = 1 / |seeds|`, and a wave at distance `d` contributes
 * `alpha * wave(v) / outDegree(v)` to every out-neighbour, so the flow a node
 * receives is the sum over all paths reaching it (a node reached at two
 * distances accumulates both, and each wave propagates only its own amount — the
 * total is never re-propagated, which would double count). The returned map is
 * the aggregate `S(v) = sum_d wave_d(v)`.
 */
function propagateFlow(
  seeds: readonly string[],
  outAdjacency: ReadonlyMap<string, readonly string[]>,
  depth: number,
  alpha: number,
): Map<string, number> {
  const flow = new Map<string, number>();
  const initial = seeds.length > 0 ? 1 / seeds.length : 0;
  let wave = new Map<string, number>();
  for (const seed of seeds) {
    wave.set(seed, (wave.get(seed) ?? 0) + initial);
    flow.set(seed, (flow.get(seed) ?? 0) + initial);
  }
  for (let hop = 0; hop < depth; hop += 1) {
    const next = new Map<string, number>();
    for (const node of [...wave.keys()].sort(compareCodeUnits)) {
      const amount = wave.get(node) ?? 0;
      if (amount <= 0) continue;
      const outs = outAdjacency.get(node) ?? [];
      if (outs.length === 0) continue;
      const share = (alpha * amount) / outs.length;
      if (share <= 0) continue;
      for (const target of outs) next.set(target, (next.get(target) ?? 0) + share);
    }
    if (next.size === 0) break;
    for (const [node, amount] of next) flow.set(node, (flow.get(node) ?? 0) + amount);
    wave = next;
  }
  return flow;
}

/** Evidence ids of one entity: trimmed, non-empty, de-duplicated, in order. */
function evidenceOf(
  evidenceByEntity: ReadonlyMap<string, readonly string[]> | undefined,
  entity: string,
): string[] {
  const raw = evidenceByEntity?.get(entity);
  if (raw === undefined) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const id = normalizeId(entry);
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Enumerates flow-pruned simple paths from the query seeds.
 *
 * Flow is propagated as in {@link propagateFlow}; every non-seed node whose
 * aggregate flow is below `theta` is pruned (and reported). The surviving graph
 * is walked depth-first from each seed in code-unit order, recording every
 * simple path of `1..depth` edges. Paths are deduped by their sorted node set, so
 * two routes through the same entities are one candidate (the better-ranked one
 * survives), ranked by `(flow desc, hops asc, entities.join("|") asc)` and
 * truncated to `maxPaths`.
 *
 * `flow` is the aggregate node flow of the chain (`sum` of `S` over its
 * entities): a chain of high-flow hops outranks a chain that only survived the
 * prune because one leaf node cleared `theta`. `evidenceByHop[i]` mirrors
 * `entities[i]` and is copied from `evidenceByEntity` (absent entities yield an
 * empty list), so the caller keeps its own evidence ids.
 */
export function enumerateFlowPaths(options: FlowPathOptions): FlowPathResult {
  const depth = clampDepth(options.depth);
  const alpha = clamp01(options.alpha ?? DEFAULT_FLOW_ALPHA);
  const theta = clamp01(options.theta ?? DEFAULT_FLOW_THETA);
  const maxPaths = clampCount(options.maxPaths, DEFAULT_MAX_FLOW_PATHS);

  const seedSet = new Set<string>();
  for (const seed of options.seeds ?? []) {
    const id = normalizeId(seed);
    if (id.length > 0) seedSet.add(id);
  }
  const seeds = [...seedSet].sort(compareCodeUnits);
  const outAdjacency = buildOutAdjacency(options.edges ?? []);
  const flow = propagateFlow(seeds, outAdjacency, depth, alpha);

  const keep = (id: string): boolean =>
    seedSet.has(id) || (flow.get(id) ?? 0) >= theta;

  const prunedNodes = [...flow.keys()]
    .filter((id) => !seedSet.has(id) && (flow.get(id) ?? 0) < theta)
    .sort(compareCodeUnits);

  const found: string[][] = [];
  // One count per aborted walk call: the hard cap stops enumeration, not a
  // traversal decision, so the discarded branches are reported explicitly.
  let cappedWalks = 0;
  const walk = (chain: string[]): void => {
    if (found.length >= MAX_ENUMERATED_PATHS) {
      cappedWalks += 1;
      return;
    }
    if (chain.length >= 2) found.push([...chain]);
    if (chain.length - 1 >= depth) return;
    const node = chain[chain.length - 1] as string;
    for (const next of outAdjacency.get(node) ?? []) {
      if (chain.includes(next) || !keep(next)) continue;
      chain.push(next);
      walk(chain);
      chain.pop();
    }
  };
  for (const seed of seeds) walk([seed]);

  const candidates: Array<{ entities: string[]; hops: number; flow: number; key: string }> = [];
  for (const entities of found) {
    let total = 0;
    for (const entity of entities) total += flow.get(entity) ?? 0;
    candidates.push({
      entities,
      hops: entities.length - 1,
      flow: total,
      key: [...entities].sort(compareCodeUnits).join("\u0000"),
    });
  }
  candidates.sort((a, b) => {
    if (b.flow !== a.flow) return b.flow - a.flow;
    if (a.hops !== b.hops) return a.hops - b.hops;
    return compareCodeUnits(a.entities.join("|"), b.entities.join("|"));
  });

  const seenSets = new Set<string>();
  const paths: FlowPath[] = [];
  for (const candidate of candidates) {
    if (seenSets.has(candidate.key)) continue;
    if (paths.length >= maxPaths) break;
    seenSets.add(candidate.key);
    paths.push({
      entities: candidate.entities,
      hops: candidate.hops,
      flow: candidate.flow,
      evidenceByHop: candidate.entities.map((entity) =>
        evidenceOf(options.evidenceByEntity, entity),
      ),
    });
  }

  return {
    paths,
    visitedNodes: [...flow.keys()].sort(compareCodeUnits),
    prunedNodes,
    prunedPaths: candidates.length - paths.length + cappedWalks,
  };
}

/**
 * Reserves one evidence slot per distinct path terminal, then fills the rest.
 *
 * A path's terminal entity is the only entity the question asks about, so a
 * slot budget filled purely by fusion score collapses onto the path whose hops
 * happen to be lexically closest and evicts every other path's answer. Walking
 * the ranked paths, this reserves the best-ranked (input order) candidate whose
 * `endpointOf` reports a *not yet reserved* terminal — one slot per endpoint —
 * and only then fills the remaining slots in input order. At most `slots`
 * candidates are returned; `slots <= 0` yields `[]`. Output order is reservation
 * order (path rank first, then input order), so the reservation decides
 * membership and never re-ranks the caller's candidates.
 */
export function partitionSlotsByPathEndpoint<T extends { id: string }>(
  candidates: readonly T[],
  paths: readonly FlowPath[],
  slots: number,
  endpointOf: (candidate: T) => string | undefined,
): T[] {
  const budget = clampCount(slots, 0);
  if (budget === 0 || candidates.length === 0) return [];

  const chosen = new Set<number>();
  const reserved: number[] = [];
  const reservedEndpoints = new Set<string>();
  for (const path of paths) {
    if (reserved.length >= budget) break;
    const terminal = path.entities[path.entities.length - 1];
    if (terminal === undefined) continue;
    if (reservedEndpoints.has(terminal)) continue;
    for (let index = 0; index < candidates.length; index += 1) {
      if (chosen.has(index)) continue;
      if (endpointOf(candidates[index] as T) !== terminal) continue;
      chosen.add(index);
      reserved.push(index);
      reservedEndpoints.add(terminal);
      break;
    }
  }

  const out: T[] = reserved.map((index) => candidates[index] as T);
  for (let index = 0; index < candidates.length && out.length < budget; index += 1) {
    if (chosen.has(index)) continue;
    chosen.add(index);
    out.push(candidates[index] as T);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Common-neighbor gap closure (the missing 4-hop bridge)
// ---------------------------------------------------------------------------

/** One undirected evidence-neighbour edge as the bridge finder sees it. */
export interface AdjacencyNeighbor {
  id: string;
  weight: number;
}

/** One unselected candidate bridging two or more selected passages. */
export interface CommonNeighborBridge {
  id: string;
  /** Distinct selected ids this candidate is connected to, sorted. */
  connectedSelectedIds: string[];
  connectedCount: number;
  /** Sum of the incident undirected edge weights to those selected ids. */
  totalWeight: number;
}

export interface CommonNeighborBridgeOptions {
  /** Currently selected evidence ids (e.g. the fused top-5). */
  selectedIds: readonly string[];
  /** Undirected evidence-neighbour map. */
  adjacency: ReadonlyMap<string, ReadonlyArray<AdjacencyNeighbor>>;
  /** Candidates that must never be proposed (already known / rejected). */
  excludedIds?: readonly string[];
  /** Maximum bridges returned; defaults to `3`. */
  maxBridges?: number;
}

/** Undirected edge set with the maximum weight seen per unordered pair. */
function undirectedEdges(
  adjacency: ReadonlyMap<string, ReadonlyArray<AdjacencyNeighbor>>,
): Map<string, { a: string; b: string; weight: number }> {
  const edges = new Map<string, { a: string; b: string; weight: number }>();
  for (const [rawNode, neighbours] of adjacency) {
    const node = normalizeId(rawNode);
    if (node.length === 0) continue;
    for (const neighbour of neighbours ?? []) {
      if (neighbour === null || typeof neighbour !== "object") continue;
      const other = normalizeId(neighbour.id);
      if (other.length === 0 || other === node) continue;
      const [a, b] = node < other ? [node, other] : [other, node];
      const key = `${a}\u0000${b}`;
      const weight = finiteOr(neighbour.weight, 0);
      const previous = edges.get(key);
      if (previous === undefined || weight > previous.weight) edges.set(key, { a, b, weight });
    }
  }
  return edges;
}

/**
 * Finds unselected evidence ids that bridge at least two *currently selected*
 * passages.
 *
 * Live Wave 34 telemetry: 5 of 16 four-hop queries already had three of four
 * gold documents at ranks 1–3 (`[2, 3, -1, 1]`, `[1, -1, 3, 2]`) — the window was
 * not missing the ends of the chain, only the one intermediate passage that
 * connects them. Such a passage is structurally visible without any label: it is
 * a *common neighbor* of two already-selected passages, which a hop-1-only or
 * hop-2-only walk never visits because it is neither a seed nor a direct
 * neighbor of a seed.
 *
 * Every undirected edge that touches a selected id is read (both directions, so
 * a partially directed map still works). Each remaining candidate accumulates
 * the distinct selected ids it touches and the summed incident weight; only
 * candidates with `connectedCount >= 2` are bridges. Order is deterministic:
 * `(connectedCount desc, totalWeight desc, id asc)`, truncated to `maxBridges`.
 */
export function findCommonNeighborBridges(
  options: CommonNeighborBridgeOptions,
): CommonNeighborBridge[] {
  const selected = new Set<string>();
  for (const id of options.selectedIds ?? []) {
    const value = normalizeId(id);
    if (value.length > 0) selected.add(value);
  }
  if (selected.size < 2) return [];
  const excluded = new Set<string>();
  for (const id of options.excludedIds ?? []) {
    const value = normalizeId(id);
    if (value.length > 0) excluded.add(value);
  }
  const limit = clampCount(options.maxBridges, DEFAULT_MAX_BRIDGES);
  if (limit === 0) return [];

  const connected = new Map<string, Map<string, number>>();
  for (const { a, b, weight } of undirectedEdges(options.adjacency).values()) {
    const pairs: Array<[string, string]> = [];
    if (selected.has(a) && !selected.has(b)) pairs.push([b, a]);
    if (selected.has(b) && !selected.has(a)) pairs.push([a, b]);
    for (const [candidate, anchor] of pairs) {
      if (excluded.has(candidate)) continue;
      const anchors = connected.get(candidate) ?? new Map<string, number>();
      // One undirected edge contributes its weight once per (candidate, anchor).
      const previous = anchors.get(anchor);
      if (previous === undefined || weight > previous) anchors.set(anchor, weight);
      connected.set(candidate, anchors);
    }
  }

  const bridges: CommonNeighborBridge[] = [];
  for (const [id, anchors] of connected) {
    if (anchors.size < 2) continue;
    let totalWeight = 0;
    for (const weight of anchors.values()) totalWeight += weight;
    bridges.push({
      id,
      connectedSelectedIds: [...anchors.keys()].sort(compareCodeUnits),
      connectedCount: anchors.size,
      totalWeight,
    });
  }
  bridges.sort((a, b) => {
    if (b.connectedCount !== a.connectedCount) return b.connectedCount - a.connectedCount;
    if (b.totalWeight !== a.totalWeight) return b.totalWeight - a.totalWeight;
    return compareCodeUnits(a.id, b.id);
  });
  return bridges.slice(0, limit);
}

export interface FragmentationRepairOptions {
  /** Selected evidence ids in rank order (rank 0 is the anchor). */
  selected: readonly string[];
  /** Undirected evidence-neighbour map. */
  adjacency: ReadonlyMap<string, ReadonlyArray<AdjacencyNeighbor>>;
  /** Evidence budget the caller may fill. */
  k: number;
  /** Fragmentation at or above which a repair is attempted; defaults to `0.65`. */
  minFragmentation?: number;
  /**
   * Weakest internal edge weight that protects a member from eviction.
   *
   * `0` (the default) keeps the historical rule: *any* internal edge protects a
   * member. A caller that knows its adjacency carries weak hub edges (a
   * `0.25` country-hub co-mention) raises it so a member connected only through
   * those edges is still evictable, while a member with a real chain link
   * (`>= minInternalEdgeWeight`) keeps its slot.
   */
  minInternalEdgeWeight?: number;
}

export interface FragmentationRepair {
  /** The repaired set, or a copy of `selected` when nothing was accepted. */
  proposed: string[];
  /** Ids appended to / substituted into the set (empty when rejected). */
  added: string[];
  /** Ids evicted by a substitution (empty for an append or a rejection). */
  removed: string[];
  /** True only when the proposal strictly increases the internal edge count. */
  accepted: boolean;
  fragmentationBefore: number;
  fragmentationAfter: number;
  internalBefore: number;
  internalAfter: number;
}

/** Keys of the undirected induced edges of one id set. */
function inducedEdgeKeys(
  ids: readonly string[],
  edges: ReadonlyMap<string, { a: string; b: string; weight: number }>,
): FragmentingEdge[] {
  const members = new Set(ids);
  const out: FragmentingEdge[] = [];
  for (const { a, b } of edges.values()) {
    if (!members.has(a) || !members.has(b)) continue;
    out.push({ from: a, to: b });
  }
  return out;
}

/**
 * Proposes the one common-neighbor promotion that reconnects a fragmented set.
 *
 * WikiSetRisk (arXiv:2612.09466) scores a selected set by its *internal*
 * connectivity: a set whose edges do not span it cannot support a compositional
 * answer. This repair is deliberately conservative and gold-free:
 *
 * 1. `computeSetFragmentation` measures the current set. Below
 *    `minFragmentation` — or with fewer than three members — nothing is
 *    proposed and the set is returned unchanged.
 * 2. Otherwise the top common-neighbor bridge is promoted: appended when the set
 *    is under budget (`selected.length < k`), else substituted for the
 *    lowest-ranked member that has *zero* internal edges. Rank 0 (the anchor) and
 *    every member that carries an internal edge are never evicted, so the repair
 *    can only add connectivity.
 * 3. The proposal is accepted **strictly iff** the internal edge count rises.
 *    A bridge that adds no edge (or a substitution that loses one) is rejected
 *    and the caller keeps its original set.
 */
export function proposeFragmentationRepair(
  options: FragmentationRepairOptions,
): FragmentationRepair {
  const selected: string[] = [];
  const seen = new Set<string>();
  for (const id of options.selected ?? []) {
    const value = normalizeId(id);
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    selected.push(value);
  }
  const edges = undirectedEdges(options.adjacency);
  const before = computeSetFragmentation(selected, inducedEdgeKeys(selected, edges));
  const minFragmentation = clamp01(options.minFragmentation ?? DEFAULT_MIN_FRAGMENTATION);
  const budget = clampCount(options.k, 0);

  const reject: FragmentationRepair = {
    proposed: [...selected],
    added: [],
    removed: [],
    accepted: false,
    fragmentationBefore: before.fragmentation,
    fragmentationAfter: before.fragmentation,
    internalBefore: before.internalEdges,
    internalAfter: before.internalEdges,
  };
  if (selected.length < 3 || before.fragmentation < minFragmentation || budget === 0) {
    return reject;
  }

  const [bridge] = findCommonNeighborBridges({
    selectedIds: selected,
    adjacency: options.adjacency,
    maxBridges: DEFAULT_MAX_BRIDGES,
  });
  if (bridge === undefined) return reject;

  const next = [...selected];
  const removed: string[] = [];
  if (selected.length < budget) {
    next.push(bridge.id);
  } else {
    // Internal degree per member: a member with any internal edge keeps its slot.
    // An edge weaker than `minInternalEdgeWeight` is a hub co-mention, not a
    // chain link, so it does not shield its member: `0` keeps every edge
    // protective, which is the historical behaviour.
    const minInternalEdgeWeight = clamp01(options.minInternalEdgeWeight ?? 0);
    const degree = new Map<string, number>();
    for (const id of selected) degree.set(id, 0);
    for (const { a, b, weight } of edges.values()) {
      if (!seen.has(a) || !seen.has(b)) continue;
      if (weight < minInternalEdgeWeight) continue;
      degree.set(a, (degree.get(a) ?? 0) + 1);
      degree.set(b, (degree.get(b) ?? 0) + 1);
    }
    let evictIndex = -1;
    for (let index = selected.length - 1; index >= 1; index -= 1) {
      if ((degree.get(selected[index] as string) ?? 0) === 0) {
        evictIndex = index;
        break;
      }
    }
    if (evictIndex === -1) return reject;
    removed.push(selected[evictIndex] as string);
    next[evictIndex] = bridge.id;
  }

  const after = computeSetFragmentation(next, inducedEdgeKeys(next, edges));
  if (after.internalEdges <= before.internalEdges) return reject;
  return {
    proposed: next,
    added: [bridge.id],
    removed,
    accepted: true,
    fragmentationBefore: before.fragmentation,
    fragmentationAfter: after.fragmentation,
    internalBefore: before.internalEdges,
    internalAfter: after.internalEdges,
  };
}

// ---------------------------------------------------------------------------
// Coherent subgraph window completion (the rank-#6 chain tail)
// ---------------------------------------------------------------------------

/** One unselected tail candidate with the score the caller ranked it by. */
export interface CoherentSubgraphTailCandidate {
  id: string;
  /** Score the candidate is ranked by (calibrated reranker probability). */
  score: number;
}

export interface CoherentSubgraphWindowOptions {
  /** Currently selected evidence ids in rank order (rank 0 is the anchor). */
  topIds: readonly string[];
  /** Unselected candidates below the window, best first (`#6..#10`). */
  tailCandidates: ReadonlyArray<CoherentSubgraphTailCandidate>;
  /** Score per selected id (calibrated reranker probability, else fusion). */
  topScores: ReadonlyMap<string, number>;
  /** Undirected evidence-neighbour map. */
  adjacency: ReadonlyMap<string, ReadonlyArray<AdjacencyNeighbor>>;
  /** Fragmentation floor for the common-neighbor pass; defaults to `0.25`. */
  minFragmentation?: number;
  /** Minimum undirected weight that counts as a chain-tail link; `0.30`. */
  minTailWeight?: number;
  /** Score ratio a chain-tail replacement must hold against its evictee; `0.55`. */
  minTailScoreRatio?: number;
  /**
   * Weakest internal edge weight that shields a rank `#4` / `#5` member from
   * eviction; `0` (default) keeps the historical "any edge protects" rule.
   *
   * A `0.25`-weight country-hub co-mention is not a chain link, yet under the
   * default rule it marked a top-5 distractor "connected" while the gold chain
   * tail sat at `#6..#8`. A caller with hub-weighted adjacency raises this so a
   * weakly connected member is still evictable for a strongly connected tail.
   */
  minInternalEdgeWeight?: number;
  /** Maximum substitutions; defaults to `2`. */
  maxSwaps?: number;
}

export interface CoherentSubgraphWindowResult {
  /** The completed set in rank order (a copy of `topIds` when nothing moved). */
  proposed: string[];
  /** Ids substituted into the set, in substitution order. */
  added: string[];
  /** Ids evicted by those substitutions, in substitution order. */
  removed: string[];
  /** Substitutions actually made. */
  swaps: number;
  /** Internal (induced) undirected edge count before / after. */
  internalBefore: number;
  internalAfter: number;
  /** True only when at least one swap strictly raised the internal edge count. */
  accepted: boolean;
}

/**
 * Completes a fragmented answer window with structurally connected evidence.
 *
 * Live Wave 37 forensics: 4-hop `nDCG@10` reached an all-time high (`0.738`)
 * while `AllSupport@5` stayed `0/16`, because isolated (`degree === 0`)
 * distractors sat at ranks `#4` / `#5` while graph-connected gold passages sat
 * right at `#6` (`[3, 1, 2, 6]`, `[2, 6, 1]`). The set's fragmentation was
 * `0.50`, below {@link DEFAULT_MIN_FRAGMENTATION}, so the `R_G` repair never
 * fired. Completion therefore runs two passes, each accepting *only* a
 * substitution that strictly increases the induced internal edge count:
 *
 * 1. **Common-neighbor repair** at `minFragmentation` (`0.25` default): up to
 *    `maxSwaps` rounds of {@link proposeFragmentationRepair}. The promoted
 *    bridge must connect `>= 2` selected passages and must either be one of the
 *    caller's own tail candidates or carry `totalWeight >= 0.70`; an id this
 *    completion already evicted is never re-added.
 * 2. **Top-10 chain-tail completion**: while a *non-anchor* member at rank
 *    `#4` / `#5` (the last two slots of a five-slot window) still has zero
 *    internal edges, the lowest-ranked such member is swapped for the best
 *    tail candidate that (a) links at least one remaining member at
 *    `weight >= minTailWeight` and (b) holds `minTailScoreRatio` of the
 *    evicted member's calibrated score. Order is deterministic:
 *    `(connectedCount desc, totalWeight desc, score desc, tailIndex asc, id asc)`.
 *
 * Wave 39B adds `minInternalEdgeWeight` (default `0`): an edge weaker than it
 * is a hub co-mention rather than a chain link, so a member connected *only*
 * through such edges is treated exactly like an isolated one and stays
 * evictable. The completion therefore never lets a `0.25` country-hub edge keep
 * a distractor in slot `#4` while the gold chain tail waits at `#6..#12`.
 * `0` is byte-identical to the previous behaviour.
 *
 * Rank 0 (the anchor) and every member that already carries an internal edge
 * are never evicted, the input is never mutated, and nothing here reads a
 * clock, a random source, the environment or a dataset name.
 */
export function completeCoherentSubgraphWindow(
  options: CoherentSubgraphWindowOptions,
): CoherentSubgraphWindowResult {
  let current: string[] = [];
  const seen = new Set<string>();
  for (const id of options.topIds ?? []) {
    const value = normalizeId(id);
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    current.push(value);
  }

  const edges = undirectedEdges(options.adjacency);
  /** Undirected neighbour weights per id (max weight per unordered pair). */
  const neighbourWeights = new Map<string, Map<string, number>>();
  for (const { a, b, weight } of edges.values()) {
    const forward = neighbourWeights.get(a) ?? new Map<string, number>();
    forward.set(b, weight);
    neighbourWeights.set(a, forward);
    const backward = neighbourWeights.get(b) ?? new Map<string, number>();
    backward.set(a, weight);
    neighbourWeights.set(b, backward);
  }
  const internalCount = (ids: readonly string[]): number => {
    const members = new Set(ids);
    let count = 0;
    for (const { a, b } of edges.values()) {
      if (members.has(a) && members.has(b)) count += 1;
    }
    return count;
  };
  const internalDegree = (ids: readonly string[], id: string): number => {
    const members = new Set(ids);
    let degree = 0;
    for (const other of neighbourWeights.get(id)?.keys() ?? []) {
      if (members.has(other)) degree += 1;
    }
    return degree;
  };
  /**
   * Internal degree that counts only edges at or above the shielding weight.
   *
   * The eviction shield must see the *chain*, not a hub co-mention: an edge
   * weaker than `minInternalEdgeWeight` (default `0` = every edge) does not
   * keep a member in the window.
   */
  const shieldingDegree = (ids: readonly string[], id: string): number => {
    const members = new Set(ids);
    let degree = 0;
    for (const [other, weight] of neighbourWeights.get(id) ?? []) {
      if (!members.has(other)) continue;
      if (weight < minInternalEdgeWeight) continue;
      degree += 1;
    }
    return degree;
  };

  const minFragmentation = clamp01(
    options.minFragmentation ?? DEFAULT_COHERENT_MIN_FRAGMENTATION,
  );
  const minTailWeight = clamp01(options.minTailWeight ?? DEFAULT_COHERENT_MIN_TAIL_WEIGHT);
  const minTailScoreRatio = clamp01(
    options.minTailScoreRatio ?? DEFAULT_COHERENT_MIN_TAIL_SCORE_RATIO,
  );
  const minInternalEdgeWeight = clamp01(options.minInternalEdgeWeight ?? 0);
  const maxSwaps = clampCount(options.maxSwaps, DEFAULT_COHERENT_MAX_SWAPS);

  const tail: CoherentSubgraphTailCandidate[] = [];
  const tailSeen = new Set<string>(current);
  for (const entry of options.tailCandidates ?? []) {
    if (entry === null || typeof entry !== "object") continue;
    const id = normalizeId(entry.id);
    if (id.length === 0 || tailSeen.has(id)) continue;
    tailSeen.add(id);
    tail.push({ id, score: finiteOr(entry.score, 0) });
  }
  const tailIds = new Set(tail.map((entry) => entry.id));
  const scoreOf = (id: string): number => finiteOr(options.topScores?.get(id), 0);

  const internalBefore = internalCount(current);
  const added: string[] = [];
  const removed: string[] = [];
  const evicted = new Set<string>();
  let swapsUsed = 0;

  // ---- Pass 1: common-neighbor repair at the lowered fragmentation floor ----
  while (swapsUsed < maxSwaps && current.length >= 3) {
    const [bridge] = findCommonNeighborBridges({
      selectedIds: current,
      adjacency: options.adjacency,
      maxBridges: DEFAULT_MAX_BRIDGES,
    });
    if (bridge === undefined || bridge.connectedCount < 2) break;
    if (evicted.has(bridge.id)) break;
    const repair = proposeFragmentationRepair({
      selected: current,
      adjacency: options.adjacency,
      k: current.length,
      minFragmentation,
      minInternalEdgeWeight,
    });
    const promoted = repair.added[0];
    if (!repair.accepted || promoted === undefined) break;
    // The repair only ever proposes the top common-neighbor bridge; a mismatch
    // means the two helpers disagree, so the round makes no progress.
    if (promoted !== bridge.id) break;
    if (repair.internalAfter <= internalCount(current)) break;
    if (!tailIds.has(promoted) && bridge.totalWeight < COHERENT_BRIDGE_MIN_TOTAL_WEIGHT) break;
    current = [...repair.proposed];
    added.push(promoted);
    for (const id of repair.removed) {
      removed.push(id);
      evicted.add(id);
    }
    swapsUsed += 1;
  }

  // ---- Pass 2: chain-tail completion of an isolated rank #4 / #5 member ----
  //
  // The window is `current`; only the last two slots of a five-slot window are
  // candidates for eviction, and only while they carry no internal edge. A
  // tail passage that links the surviving members at a real weight is the
  // missing hop; an isolated distractor at #4 / #5 is exactly what blocked it.
  while (swapsUsed < maxSwaps && current.length >= 3) {
    const floorIndex = Math.max(1, current.length - 2);
    let evictIndex = -1;
    for (let index = current.length - 1; index >= floorIndex; index -= 1) {
      const id = current[index];
      if (id === undefined) continue;
      // Wave 39B: only a *real* chain link shields a top-5 member. An edge
      // weaker than `minInternalEdgeWeight` is a hub co-mention, so the member
      // stays evictable and the connected chain tail at `#6..#12` can complete
      // the window instead of being blocked by a `0.25` country-hub edge.
      if (internalDegree(current, id) === 0 || shieldingDegree(current, id) === 0) {
        evictIndex = index;
        break;
      }
    }
    if (evictIndex === -1) break;
    const evictId = current[evictIndex] as string;
    const evictScore = scoreOf(evictId);
    // A member with no calibrated reading (`<= 0`) imposes no score floor: the
    // structural link is the only evidence available for it.
    const scoreFloor = evictScore > 0 ? minTailScoreRatio * evictScore : 0;
    const survivors = new Set(current);
    survivors.delete(evictId);

    const qualifying: Array<{
      id: string;
      score: number;
      connectedCount: number;
      totalWeight: number;
      tailIndex: number;
    }> = [];
    tail.forEach((entry, tailIndex) => {
      if (survivors.has(entry.id) || evicted.has(entry.id)) return;
      if (!(entry.score >= scoreFloor)) return;
      let connectedCount = 0;
      let totalWeight = 0;
      for (const [other, weight] of neighbourWeights.get(entry.id) ?? []) {
        if (!survivors.has(other)) continue;
        if (weight < minTailWeight) continue;
        if (weight < minInternalEdgeWeight) continue;
        connectedCount += 1;
        totalWeight += weight;
      }
      if (connectedCount < 1) return;
      qualifying.push({
        id: entry.id,
        score: entry.score,
        connectedCount,
        totalWeight,
        tailIndex,
      });
    });
    qualifying.sort((left, right) => {
      if (right.connectedCount !== left.connectedCount) {
        return right.connectedCount - left.connectedCount;
      }
      if (right.totalWeight !== left.totalWeight) return right.totalWeight - left.totalWeight;
      if (right.score !== left.score) return right.score - left.score;
      if (left.tailIndex !== right.tailIndex) return left.tailIndex - right.tailIndex;
      return compareCodeUnits(left.id, right.id);
    });

    let swapped = false;
    const beforeInternal = internalCount(current);
    for (const candidate of qualifying) {
      const next = [...current];
      next[evictIndex] = candidate.id;
      if (internalCount(next) <= beforeInternal) continue;
      current = next;
      added.push(candidate.id);
      removed.push(evictId);
      evicted.add(evictId);
      swapsUsed += 1;
      swapped = true;
      break;
    }
    if (!swapped) break;
  }

  const internalAfter = internalCount(current);
  return {
    proposed: current,
    added,
    removed,
    swaps: swapsUsed,
    internalBefore,
    internalAfter,
    accepted: swapsUsed > 0 && internalAfter > internalBefore,
  };
}
