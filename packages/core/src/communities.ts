/**
 * Deterministic graph community detection.
 *
 * Wave 2 gave Cortex a derived bipartite graph (`auto_entity_links`) but no
 * notion of *theme*: a global "what are the main risks across all plants?"
 * query could only be answered by scoring chunks independently, which happily
 * returns eight chunks of the same document. Label propagation over the
 * entity/evidence graph exposes those clusters cheaply and deterministically,
 * so `graphInspect()` can show real communities and global recall can prefer
 * coverage over repetition.
 *
 * No model, no randomness: nodes are visited in sorted id order and ties are
 * broken by the lexicographically smallest label, so the same graph always
 * yields the same communities on every machine and every run.
 */

export interface CommunityGraphNode {
  id: string;
  type: "entity" | "evidence";
  /** Display name for entity nodes (ignored for evidence). */
  label?: string;
}

export interface CommunityGraphEdge {
  source: string;
  target: string;
  weight: number;
}

export interface CommunityGraph {
  nodes: readonly CommunityGraphNode[];
  edges: readonly CommunityGraphEdge[];
}

export interface GraphCommunity {
  id: string;
  label: string;
  entityNames: string[];
  evidenceIds: string[];
  size: number;
  /** Internal edge weight / total incident weight, rounded to 3 decimals. */
  cohesion: number;
}

export interface DetectCommunitiesOptions {
  /** Propagation rounds; the brief caps this at 15 for determinism and speed. */
  maxIterations?: number;
  /** Communities smaller than this are dropped (default 2). */
  minSize?: number;
  /** Hard cap on returned communities (default 24, largest first). */
  maxCommunities?: number;
}

const DEFAULT_MAX_ITERATIONS = 15;
const DEFAULT_MIN_SIZE = 2;
const DEFAULT_MAX_COMMUNITIES = 24;

interface AdjacencyEntry {
  id: string;
  weight: number;
}

/**
 * Detects communities with weighted label propagation.
 *
 * Each node starts with its own id as label. Each round, a node adopts the
 * label carrying the most incident edge weight among its neighbours; an exact
 * tie goes to the smallest label id. Rounds stop early once nothing changes.
 */
export function detectCommunities(
  graph: CommunityGraph,
  options: DetectCommunitiesOptions = {},
): GraphCommunity[] {
  const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  const minSize = options.minSize ?? DEFAULT_MIN_SIZE;
  const maxCommunities = options.maxCommunities ?? DEFAULT_MAX_COMMUNITIES;
  // With no edges every node is a singleton; when the minimum community size
  // is 2+ no singleton can survive, so skip the full node-map/sort pass.
  if (graph.edges.length === 0 && minSize >= 2) return [];

  const byId = new Map<string, CommunityGraphNode>();
  for (const node of graph.nodes) {
    if (!byId.has(node.id)) byId.set(node.id, node);
  }
  const adjacency = new Map<string, AdjacencyEntry[]>();
  const totalWeight = new Map<string, number>();
  for (const id of byId.keys()) {
    adjacency.set(id, []);
    totalWeight.set(id, 0);
  }
  for (const edge of graph.edges) {
    if (!byId.has(edge.source) || !byId.has(edge.target) || edge.source === edge.target) continue;
    if (!Number.isFinite(edge.weight) || edge.weight <= 0) continue;
    adjacency.get(edge.source)?.push({ id: edge.target, weight: edge.weight });
    adjacency.get(edge.target)?.push({ id: edge.source, weight: edge.weight });
    totalWeight.set(edge.source, (totalWeight.get(edge.source) ?? 0) + edge.weight);
    totalWeight.set(edge.target, (totalWeight.get(edge.target) ?? 0) + edge.weight);
  }

  const ids = [...byId.keys()].sort();
  const label = new Map<string, string>();
  for (const id of ids) label.set(id, id);

  for (let round = 0; round < maxIterations; round += 1) {
    let changed = false;
    for (const id of ids) {
      const tally = new Map<string, number>();
      for (const entry of adjacency.get(id) ?? []) {
        const neighborLabel = label.get(entry.id);
        if (neighborLabel === undefined) continue;
        tally.set(neighborLabel, (tally.get(neighborLabel) ?? 0) + entry.weight);
      }
      if (tally.size === 0) continue;
      let bestLabel = label.get(id) as string;
      let bestWeight = -1;
      for (const [candidate, weight] of tally) {
        if (
          weight > bestWeight ||
          (weight === bestWeight && candidate < bestLabel)
        ) {
          bestLabel = candidate;
          bestWeight = weight;
        }
      }
      // Keep the current label on an exact tie with itself: a stable graph
      // must not oscillate between equally weighted neighbours.
      if (bestLabel !== label.get(id)) {
        label.set(id, bestLabel);
        changed = true;
      }
    }
    if (!changed) break;
  }

  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const groupLabel = label.get(id) as string;
    const bucket = groups.get(groupLabel) ?? [];
    bucket.push(id);
    groups.set(groupLabel, bucket);
  }

  const communities: GraphCommunity[] = [];
  for (const [groupLabel, members] of groups) {
    if (members.length < minSize) continue;
    const entityNames: string[] = [];
    const evidenceIds: string[] = [];
    let internalWeight = 0;
    let incidentWeight = 0;
    const memberSet = new Set(members);
    const degree = new Map<string, number>();
    for (const memberId of members) {
      for (const entry of adjacency.get(memberId) ?? []) {
        incidentWeight += entry.weight;
        degree.set(memberId, (degree.get(memberId) ?? 0) + entry.weight);
        if (memberSet.has(entry.id)) internalWeight += entry.weight;
      }
    }
    for (const memberId of members) {
      const node = byId.get(memberId);
      if (!node) continue;
      if (node.type === "entity") entityNames.push(node.label ?? memberId);
      else evidenceIds.push(memberId);
    }
    if (entityNames.length === 0) continue;
    // Label by the highest-degree entity so the cluster reads as its hub.
    let labelNode = entityNames[0] as string;
    let bestDegree = -1;
    for (const memberId of members) {
      const node = byId.get(memberId);
      if (node?.type !== "entity") continue;
      const value = degree.get(memberId) ?? 0;
      if (value > bestDegree || (value === bestDegree && memberId < groupLabel)) {
        bestDegree = value;
        labelNode = node.label ?? memberId;
      }
    }
    const cohesion =
      incidentWeight > 0 ? Math.round((internalWeight / incidentWeight) * 1000) / 1000 : 0;
    communities.push({
      id: `community:${slugify(labelNode) || slugify(groupLabel)}`,
      label: labelNode,
      entityNames: entityNames.sort(),
      evidenceIds: evidenceIds.sort(),
      size: members.length,
      cohesion,
    });
  }

  communities.sort(
    (a, b) =>
      b.size - a.size ||
      b.cohesion - a.cohesion ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  // Two clusters can share a hub label; keep ids unique and stable.
  const seen = new Map<string, number>();
  for (const community of communities) {
    const count = seen.get(community.id) ?? 0;
    seen.set(community.id, count + 1);
    if (count > 0) community.id = `${community.id}:${count}`;
  }
  return communities.slice(0, maxCommunities);
}

/** Compact community summary for `graphInspect()` / the `/ui` inspector. */
export interface GraphCommunitySummary {
  id: string;
  label: string;
  size: number;
  cohesion: number;
  entityNames: string[];
  evidenceIds: string[];
}

export function summarizeCommunities(
  communities: readonly GraphCommunity[],
  entityLimit = 8,
  evidenceLimit = 6,
): GraphCommunitySummary[] {
  return communities.map((community) => ({
    id: community.id,
    label: community.label,
    size: community.size,
    cohesion: community.cohesion,
    entityNames: community.entityNames.slice(0, entityLimit),
    evidenceIds: community.evidenceIds.slice(0, evidenceLimit),
  }));
}

// ---------------------------------------------------------------------------
// Salience-weighted subgraph selection
// ---------------------------------------------------------------------------

export interface CommunitySubgraphLimits {
  /** Maximum entity nodes to keep (default: all entities). */
  maxEntityNodes?: number;
  /** Maximum evidence nodes to keep (default: all evidence). */
  maxEvidenceNodes?: number;
  /** Maximum edges to keep (default: all edges between selected nodes). */
  maxEdges?: number;
}

function normalizeSubgraphLimit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function compareStrings(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

/**
 * Selects a bounded community subgraph by structural salience, not ID order.
 *
 * Truncating entities/evidence by `ORDER BY id` silently keeps whichever ids
 * were created first and can drop every high-degree institutional hub added
 * late in a corpus. Here each node's salience is its total incident edge
 * weight, with incident edge count as the first tie-break and the node id as
 * the final deterministic tie-break. Entity and evidence caps are applied to
 * their own pools; edges are then restricted to selected endpoints and kept in
 * descending weight order (source/target id tie-break). Pure and deterministic:
 * the same inputs always produce the same subgraph.
 */
export function selectSalientCommunitySubgraph(
  nodes: readonly CommunityGraphNode[],
  edges: readonly CommunityGraphEdge[],
  limits: CommunitySubgraphLimits = {},
): CommunityGraph {
  const nodeById = new Map<string, CommunityGraphNode>();
  for (const node of nodes) {
    if (!nodeById.has(node.id)) nodeById.set(node.id, node);
  }
  const degree = new Map<string, number>();
  const weightSum = new Map<string, number>();
  const validEdges: CommunityGraphEdge[] = [];
  for (const edge of edges) {
    if (!edge) continue;
    if (edge.source === edge.target) continue;
    if (!Number.isFinite(edge.weight) || edge.weight <= 0) continue;
    if (!nodeById.has(edge.source) || !nodeById.has(edge.target)) continue;
    validEdges.push(edge);
    degree.set(edge.source, (degree.get(edge.source) ?? 0) + 1);
    degree.set(edge.target, (degree.get(edge.target) ?? 0) + 1);
    weightSum.set(edge.source, (weightSum.get(edge.source) ?? 0) + edge.weight);
    weightSum.set(edge.target, (weightSum.get(edge.target) ?? 0) + edge.weight);
  }

  const bySalience = (a: CommunityGraphNode, b: CommunityGraphNode): number => {
    const aw = weightSum.get(a.id) ?? 0;
    const bw = weightSum.get(b.id) ?? 0;
    if (bw !== aw) return bw - aw;
    const ad = degree.get(a.id) ?? 0;
    const bd = degree.get(b.id) ?? 0;
    if (bd !== ad) return bd - ad;
    return compareStrings(a.id, b.id);
  };

  const entityNodes = [...nodeById.values()]
    .filter((node) => node.type === "entity")
    .sort(bySalience);
  const evidenceNodes = [...nodeById.values()]
    .filter((node) => node.type === "evidence")
    .sort(bySalience);

  const maxEntityNodes = normalizeSubgraphLimit(limits.maxEntityNodes, entityNodes.length);
  const maxEvidenceNodes = normalizeSubgraphLimit(limits.maxEvidenceNodes, evidenceNodes.length);
  const selectedEntities = entityNodes.slice(0, maxEntityNodes);
  const selectedEvidence = evidenceNodes.slice(0, maxEvidenceNodes);
  const selectedNodes = [...selectedEntities, ...selectedEvidence].sort((a, b) =>
    compareStrings(a.id, b.id),
  );
  const selectedIds = new Set(selectedNodes.map((node) => node.id));

  const candidateEdges = validEdges
    .filter((edge) => selectedIds.has(edge.source) && selectedIds.has(edge.target))
    .sort(
      (a, b) =>
        b.weight - a.weight ||
        compareStrings(a.source, b.source) ||
        compareStrings(a.target, b.target),
    );
  const maxEdges = normalizeSubgraphLimit(limits.maxEdges, candidateEdges.length);
  return {
    nodes: selectedNodes,
    edges: candidateEdges.slice(0, maxEdges),
  };
}

// ---------------------------------------------------------------------------
// Structural community-quality diagnostics
// ---------------------------------------------------------------------------

export type NodeLookupMap =
  | ReadonlyMap<string, string>
  | Readonly<Record<string, string>>;

/** Minimal community shape needed to evaluate a partition. */
export interface CommunityQualityCommunity {
  id: string;
  entityNames: readonly string[];
  evidenceIds: readonly string[];
  /**
   * Explicit full membership as node ids (entities + evidence). When present
   * these take precedence over display labels in `entityNames`.
   */
  memberIds?: readonly string[];
  /**
   * Explicit entity node ids when `entityNames` carries display labels only.
   * Evidence nodes still come from `evidenceIds`.
   */
  entityIds?: readonly string[];
}

function lookupNodeMap(
  map: NodeLookupMap | undefined,
  key: string,
): string | undefined {
  if (!map) return undefined;
  if (map instanceof Map) return map.get(key);
  if (Object.prototype.hasOwnProperty.call(map, key)) {
    return (map as Record<string, string>)[key];
  }
  return undefined;
}

export interface CommunityQualityReport {
  /** Weighted Newman modularity in roughly `[-0.5, 1]`, rounded to 4 decimals. */
  modularity: number;
  /** Mean internal edge density over communities of size >= 2, in `[0, 1]`. */
  avgInternalEdgeDensity: number;
  /** Fraction of total edge weight crossing community boundaries, in `[0, 1]`. */
  crossCommunityEdgeRatio: number;
  /**
   * Size-weighted average purity of communities against `nodeDomainById`
   * (dominant-domain share per community), rounded to 4 decimals. Present only
   * when a domain map is supplied.
   */
  weightedTopicPurity?: number;
}

function roundMetric(value: number, digits = 4): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

/**
 * Evaluates the structural quality of a community partition honestly.
 *
 * Mock-embedding similarity can make a bad partition look coherent, so these
 * diagnostics compare the *declared* partition against the real edge graph:
 *
 * - `modularity`: weighted undirected Newman modularity,
 *   `sum_c (W_c / m - (K_c / 2m)^2)`, where `W_c` is internal edge weight,
 *   `K_c` the summed degree of community `c` and `m` total edge weight;
 * - `avgInternalEdgeDensity`: mean `internal distinct pairs / n(n-1)/2` across
 *   communities with at least two members;
 * - `crossCommunityEdgeRatio`: edge weight whose endpoints land in different
 *   communities / total edge weight. Unassigned nodes each become their own
 *   singleton community, so edges touching them count as crossing;
 * - `weightedTopicPurity` (optional): member-weighted dominant-domain share
 *   when `nodeDomainById` labels nodes (members without a label are skipped;
 *   only declared communities are evaluated).
 *
 * Pure and deterministic. Invalid edges (self-loop, non-finite or <= 0
 * weight) are ignored. A node listed in more than one community belongs to
 * the first community in input order (it is not added to later communities).
 * Members come from explicit `memberIds` / `entityIds` when given; otherwise
 * `evidenceIds` plus `entityNames` mapped through `nodeLabelToId` (display
 * labels fall back to themselves when no map entry exists).
 *
 * Unassigned nodes present in `edges` are treated as singleton communities,
 * including their `-(k_i / 2m)^2` modularity term, so partial partitions never
 * inflate modularity.
 */
export function evaluateCommunityQuality(
  communities: readonly CommunityQualityCommunity[],
  edges: readonly CommunityGraphEdge[],
  nodeDomainById?: NodeLookupMap,
  nodeLabelToId?: NodeLookupMap,
): CommunityQualityReport {
  const declaredCount = communities.length;
  const communityByNode = new Map<string, number>();
  const membersByCommunity: Array<Set<string>> = communities.map(() => new Set<string>());
  for (let index = 0; index < declaredCount; index += 1) {
    const community = communities[index];
    if (!community) continue;
    const members = membersByCommunity[index] as Set<string>;
    const addMember = (raw: unknown): void => {
      if (typeof raw !== "string") return;
      const id = raw.trim();
      if (id.length === 0) return;
      // First community wins strictly: do not add to later communities.
      if (communityByNode.has(id)) return;
      communityByNode.set(id, index);
      members.add(id);
    };
    const hasExplicitIds =
      Array.isArray(community.memberIds) || Array.isArray(community.entityIds);
    if (Array.isArray(community.evidenceIds)) {
      for (const id of community.evidenceIds) addMember(id);
    }
    if (Array.isArray(community.memberIds)) {
      for (const id of community.memberIds) addMember(id);
    }
    if (Array.isArray(community.entityIds)) {
      for (const id of community.entityIds) addMember(id);
    }
    if (!hasExplicitIds && Array.isArray(community.entityNames)) {
      for (const label of community.entityNames) {
        if (typeof label !== "string") continue;
        const mapped = lookupNodeMap(nodeLabelToId, label.trim());
        addMember(mapped ?? label);
      }
    }
  }

  const validEdges: CommunityGraphEdge[] = [];
  let totalWeight = 0;
  const nodeDegree = new Map<string, number>();
  for (const edge of edges) {
    if (!edge) continue;
    if (edge.source === edge.target) continue;
    if (!Number.isFinite(edge.weight) || edge.weight <= 0) continue;
    validEdges.push(edge);
    totalWeight += edge.weight;
    nodeDegree.set(edge.source, (nodeDegree.get(edge.source) ?? 0) + edge.weight);
    nodeDegree.set(edge.target, (nodeDegree.get(edge.target) ?? 0) + edge.weight);
  }

  // Every unassigned node that appears in a valid edge is its own singleton
  // community: its degree penalty is counted and its edges cross boundaries.
  const unassignedIds: string[] = [];
  for (const nodeId of nodeDegree.keys()) {
    if (!communityByNode.has(nodeId)) unassignedIds.push(nodeId);
  }
  unassignedIds.sort(compareStrings);
  for (const nodeId of unassignedIds) {
    const index = membersByCommunity.length;
    communityByNode.set(nodeId, index);
    membersByCommunity.push(new Set<string>([nodeId]));
  }
  const totalCommunityCount = membersByCommunity.length;

  const internalWeight: number[] = Array.from({ length: totalCommunityCount }, () => 0);
  const internalPairs: Array<Set<string>> = Array.from(
    { length: totalCommunityCount },
    () => new Set<string>(),
  );
  let crossWeight = 0;
  for (const edge of validEdges) {
    const sourceCommunity = communityByNode.get(edge.source);
    const targetCommunity = communityByNode.get(edge.target);
    if (sourceCommunity !== undefined && sourceCommunity === targetCommunity) {
      internalWeight[sourceCommunity] =
        (internalWeight[sourceCommunity] ?? 0) + edge.weight;
      const pairKey =
        edge.source < edge.target
          ? `${edge.source}\u0000${edge.target}`
          : `${edge.target}\u0000${edge.source}`;
      internalPairs[sourceCommunity]?.add(pairKey);
    } else {
      crossWeight += edge.weight;
    }
  }

  const communityDegree: number[] = Array.from({ length: totalCommunityCount }, () => 0);
  for (const [nodeId, communityIndex] of communityByNode) {
    communityDegree[communityIndex] =
      (communityDegree[communityIndex] ?? 0) + (nodeDegree.get(nodeId) ?? 0);
  }

  let modularity = 0;
  if (totalWeight > 0) {
    const twoM = 2 * totalWeight;
    for (let index = 0; index < totalCommunityCount; index += 1) {
      if ((membersByCommunity[index]?.size ?? 0) === 0) continue;
      const internalShare = (internalWeight[index] ?? 0) / totalWeight;
      const degreeShare = (communityDegree[index] ?? 0) / twoM;
      modularity += internalShare - degreeShare * degreeShare;
    }
  }

  let densitySum = 0;
  let densityCommunities = 0;
  for (let index = 0; index < declaredCount; index += 1) {
    const size = membersByCommunity[index]?.size ?? 0;
    if (size < 2) continue;
    const possiblePairs = (size * (size - 1)) / 2;
    const density = possiblePairs > 0 ? (internalPairs[index]?.size ?? 0) / possiblePairs : 0;
    densitySum += Math.max(0, Math.min(1, density));
    densityCommunities += 1;
  }
  const avgInternalEdgeDensity =
    densityCommunities > 0 ? densitySum / densityCommunities : 0;
  const crossCommunityEdgeRatio = totalWeight > 0 ? crossWeight / totalWeight : 0;

  let weightedTopicPurity: number | undefined;
  if (nodeDomainById) {
    let weightedSum = 0;
    let totalLabelled = 0;
    for (let index = 0; index < declaredCount; index += 1) {
      const members = membersByCommunity[index];
      if (!members || members.size === 0) continue;
      const tally = new Map<string, number>();
      let labelled = 0;
      for (const nodeId of members) {
        const domain = lookupNodeMap(nodeDomainById, nodeId);
        if (typeof domain !== "string" || domain.length === 0) continue;
        tally.set(domain, (tally.get(domain) ?? 0) + 1);
        labelled += 1;
      }
      if (labelled === 0) continue;
      let dominant = 0;
      for (const count of tally.values()) {
        if (count > dominant) dominant = count;
      }
      weightedSum += (dominant / labelled) * labelled;
      totalLabelled += labelled;
    }
    weightedTopicPurity = totalLabelled > 0 ? weightedSum / totalLabelled : 0;
  }

  return {
    modularity: roundMetric(modularity),
    avgInternalEdgeDensity: roundMetric(avgInternalEdgeDensity),
    crossCommunityEdgeRatio: roundMetric(crossCommunityEdgeRatio),
    ...(weightedTopicPurity !== undefined
      ? { weightedTopicPurity: roundMetric(weightedTopicPurity) }
      : {}),
  };
}

function slugify(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
}
