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

function slugify(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
}
