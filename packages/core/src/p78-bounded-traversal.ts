/**
 * Bounded, typed, active and in-scope graph traversal.
 *
 * The traversal is a pure function of its inputs; only the injected deadline
 * clock observes elapsed time. Edges are filtered by scope, activity and
 * validity before the bounded expansion starts. Outgoing edges are ordered by
 * required predicate match, bridge status, target reachability and rarity
 * (lower destination out-degree) before the per-node fanout cap is applied, so
 * a rare typed bridge behind a high-degree hub is not crowded out.
 */

export const P78_BOUNDED_TRAVERSAL_SCHEMA =
  "cortex/p78-bounded-traversal@1" as const;

export interface TypedGraphEdge {
  id: string;
  scopeId: string;
  from: string;
  to: string;
  predicate: string;
  active: boolean;
  validFromMs?: number;
  validUntilMs?: number | null;
  evidenceId: string;
  isBridge?: boolean;
}

export interface BoundedTraversalCaps {
  maxHops?: number;
  maxFanout?: number;
  maxPaths?: number;
  deadlineMs?: number;
}

export interface TraversedGraphPath {
  nodes: string[];
  edgeIds: string[];
  predicates: string[];
  hopCount: number;
  hubPenaltyScore: number;
}

export interface BoundedTraversalReport {
  schema: typeof P78_BOUNDED_TRAVERSAL_SCHEMA;
  paths: TraversedGraphPath[];
  deadlineHit: boolean;
  visitedStates: number;
  rejectedOutOfScopeEdges: number;
  rejectedInactiveEdges: number;
  elapsedMs: number;
}

interface TraversalState {
  node: string;
  nodes: string[];
  edgeIds: string[];
  predicates: string[];
  hubPenaltyScore: number;
  hopCount: number;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function integerCap(value: number | undefined, fallback: number): number {
  const resolved = value ?? fallback;
  if (!Number.isFinite(resolved)) return resolved === Infinity ? Number.MAX_SAFE_INTEGER : fallback;
  return Math.max(0, Math.floor(resolved));
}

export function traverseTypedActiveInScopeGraph(input: {
  startNodes: readonly string[];
  targetNodes: readonly string[];
  scopeId: string;
  requiredPredicates?: readonly string[];
  edges: readonly TypedGraphEdge[];
  asOfValidMs?: number;
  caps?: BoundedTraversalCaps;
  nowMs?: () => number;
}): BoundedTraversalReport {
  const maxHops = integerCap(input.caps?.maxHops, 4);
  const maxFanout = integerCap(input.caps?.maxFanout, 8);
  const maxPaths = integerCap(input.caps?.maxPaths, 8);
  const deadlineMs = input.caps?.deadlineMs ?? 50;
  const clock = input.nowMs ?? (() => performance.now());
  const startedAt = clock();

  const requiredPredicates = new Set(input.requiredPredicates ?? []);
  const targetNodes = new Set(input.targetNodes);

  let rejectedOutOfScopeEdges = 0;
  let rejectedInactiveEdges = 0;
  const activeEdges: TypedGraphEdge[] = [];

  for (const edge of input.edges) {
    if (edge.scopeId !== input.scopeId) {
      rejectedOutOfScopeEdges += 1;
      continue;
    }
    const inactive = !edge.active;
    const outOfClock =
      input.asOfValidMs != null &&
      ((edge.validFromMs != null && edge.validFromMs > input.asOfValidMs) ||
        (edge.validUntilMs != null && edge.validUntilMs <= input.asOfValidMs));
    if (inactive || outOfClock) {
      rejectedInactiveEdges += 1;
      continue;
    }
    activeEdges.push(edge);
  }

  const outDegree = new Map<string, number>();
  const adjacency = new Map<string, TypedGraphEdge[]>();
  const reverseAdjacency = new Map<string, string[]>();

  for (const edge of activeEdges) {
    outDegree.set(edge.from, (outDegree.get(edge.from) ?? 0) + 1);
    const outgoing = adjacency.get(edge.from);
    if (outgoing) outgoing.push(edge);
    else adjacency.set(edge.from, [edge]);
    const incoming = reverseAdjacency.get(edge.to);
    if (incoming) incoming.push(edge.from);
    else reverseAdjacency.set(edge.to, [edge.from]);
  }

  // Nodes from which some target is reachable; used only as an ordering hint.
  const canReachTarget = new Set<string>();
  const reachQueue: string[] = [];
  for (const target of targetNodes) {
    if (!canReachTarget.has(target)) {
      canReachTarget.add(target);
      reachQueue.push(target);
    }
  }
  for (let index = 0; index < reachQueue.length; index += 1) {
    const current = reachQueue[index];
    if (current === undefined) continue;
    const predecessors = reverseAdjacency.get(current);
    if (!predecessors) continue;
    for (const predecessor of predecessors) {
      if (canReachTarget.has(predecessor)) continue;
      canReachTarget.add(predecessor);
      reachQueue.push(predecessor);
    }
  }

  const cappedAdjacency = new Map<string, TypedGraphEdge[]>();
  for (const [node, outgoing] of adjacency) {
    outgoing.sort((left, right) => {
      const leftRequired = requiredPredicates.has(left.predicate) ? 1 : 0;
      const rightRequired = requiredPredicates.has(right.predicate) ? 1 : 0;
      if (leftRequired !== rightRequired) return rightRequired - leftRequired;

      const leftBridge = left.isBridge === true ? 1 : 0;
      const rightBridge = right.isBridge === true ? 1 : 0;
      if (leftBridge !== rightBridge) return rightBridge - leftBridge;

      const leftReaches = canReachTarget.has(left.to) ? 1 : 0;
      const rightReaches = canReachTarget.has(right.to) ? 1 : 0;
      if (leftReaches !== rightReaches) return rightReaches - leftReaches;

      const leftTarget = targetNodes.has(left.to) ? 1 : 0;
      const rightTarget = targetNodes.has(right.to) ? 1 : 0;
      if (leftTarget !== rightTarget) return rightTarget - leftTarget;

      const leftDegree = outDegree.get(left.to) ?? 0;
      const rightDegree = outDegree.get(right.to) ?? 0;
      if (leftDegree !== rightDegree) return leftDegree - rightDegree;

      const idOrder = compareStrings(left.id, right.id);
      if (idOrder !== 0) return idOrder;
      const toOrder = compareStrings(left.to, right.to);
      if (toOrder !== 0) return toOrder;
      return compareStrings(left.predicate, right.predicate);
    });
    cappedAdjacency.set(node, maxFanout === 0 ? [] : outgoing.slice(0, maxFanout));
  }

  const startNodes: string[] = [];
  const seenStarts = new Set<string>();
  for (const start of input.startNodes) {
    if (seenStarts.has(start)) continue;
    seenStarts.add(start);
    startNodes.push(start);
  }

  const paths: TraversedGraphPath[] = [];
  let deadlineHit = false;
  let visitedStates = 0;
  let stoppedOnDeadline = false;
  let stoppedOnPathCap = maxPaths === 0 || startNodes.length === 0;

  const deadlineExpired = (): boolean => {
    if (clock() - startedAt >= deadlineMs) {
      deadlineHit = true;
      stoppedOnDeadline = true;
      return true;
    }
    return false;
  };

  const pathVisited = new Set<string>();

  const visit = (state: TraversalState): void => {
    if (stoppedOnPathCap || stoppedOnDeadline) return;
    if (deadlineExpired()) return;
    visitedStates += 1;

    if (state.hopCount >= maxHops) return;
    const outgoing = cappedAdjacency.get(state.node);
    if (!outgoing || outgoing.length === 0) return;

    const degree = outDegree.get(state.node) ?? 0;
    const edgeHubPenalty = 1 / Math.log2(degree + 2);

    for (const edge of outgoing) {
      if (stoppedOnPathCap || stoppedOnDeadline) return;
      if (deadlineExpired()) return;
      if (pathVisited.has(edge.to)) continue;

      const nextNodes = [...state.nodes, edge.to];
      const nextEdgeIds = [...state.edgeIds, edge.id];
      const nextPredicates = [...state.predicates, edge.predicate];
      const nextHopCount = state.hopCount + 1;
      const nextHubPenaltyScore = state.hubPenaltyScore + edgeHubPenalty;

      if (targetNodes.has(edge.to)) {
        visitedStates += 1;
        paths.push({
          nodes: nextNodes,
          edgeIds: nextEdgeIds,
          predicates: nextPredicates,
          hopCount: nextHopCount,
          hubPenaltyScore: nextHubPenaltyScore,
        });
        if (paths.length >= maxPaths) {
          stoppedOnPathCap = true;
          return;
        }
        continue;
      }

      if (nextHopCount >= maxHops) continue;

      pathVisited.add(edge.to);
      visit({
        node: edge.to,
        nodes: nextNodes,
        edgeIds: nextEdgeIds,
        predicates: nextPredicates,
        hubPenaltyScore: nextHubPenaltyScore,
        hopCount: nextHopCount,
      });
      pathVisited.delete(edge.to);
    }
  };

  for (const start of startNodes) {
    if (stoppedOnPathCap || stoppedOnDeadline) break;
    if (deadlineExpired()) break;

    if (targetNodes.has(start)) {
      visitedStates += 1;
      paths.push({
        nodes: [start],
        edgeIds: [],
        predicates: [],
        hopCount: 0,
        hubPenaltyScore: 0,
      });
      if (paths.length >= maxPaths) {
        stoppedOnPathCap = true;
        break;
      }
    }

    if (maxHops === 0 || maxFanout === 0) continue;

    pathVisited.add(start);
    visit({
      node: start,
      nodes: [start],
      edgeIds: [],
      predicates: [],
      hubPenaltyScore: 0,
      hopCount: 0,
    });
    pathVisited.delete(start);
  }

  const elapsedMs = Math.max(0, clock() - startedAt);

  return {
    schema: P78_BOUNDED_TRAVERSAL_SCHEMA,
    paths,
    deadlineHit,
    visitedStates,
    rejectedOutOfScopeEdges,
    rejectedInactiveEdges,
    elapsedMs,
  };
}
