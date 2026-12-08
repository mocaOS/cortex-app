/**
 * Pure helpers behind the inspector's operational telemetry.
 *
 * The browser runtime is a build-free string bundle, so the same small
 * algorithms live there in ES5-ish form. Keeping them here as typed,
 * dependency-free functions lets the hermetic test suite verify the
 * classification rules (model tiers, community clusters) directly instead of
 * only asserting that some markup exists.
 */

export interface HealthModels {
  embedder?: string | null;
  reranker?: string | null;
  decisionModel?: string | null;
}

export type ModelSlotKey = "embedder" | "reranker" | "decisionModel";

export interface ModelSlot {
  /** Stable slot key from `/health`. */
  key: ModelSlotKey;
  /** Operator-facing slot name. */
  label: string;
  /** Sanitized model-space id — never a URL or credential. */
  id: string;
  configured: boolean;
  local: boolean;
}

export interface ModelTierSummary {
  /** 0 = fully local, N = number of remote model endpoints in the stack. */
  tier: number;
  /** Short badge label, e.g. `Tier 0 Local` or `4-Model Stack`. */
  label: string;
  /** Local-vs-remote classification of the embedder slot. */
  local: boolean;
  configured: number;
  remote: number;
  slots: ModelSlot[];
  /** One-line detail safe for a title attribute. */
  detail: string;
}

const MODEL_SLOTS: ReadonlyArray<{ key: ModelSlotKey; label: string }> = [
  { key: "embedder", label: "EMBEDDER" },
  { key: "reranker", label: "RERANKER" },
  { key: "decisionModel", label: "DECISION" },
];

const LOCAL_MODEL_PREFIXES = /^(?:cortex[-_:]|local[-_:]?|deterministic|hash[-_:])/iu;

/** Local-first ids are the built-in deterministic stack, not an endpoint. */
export function isLocalModelId(id: string): boolean {
  return LOCAL_MODEL_PREFIXES.test(id.trim());
}

/**
 * Reduce a model-space id to a short, leak-free label.
 *
 * `/health` documents that these are ids only, but a custom `id` is still
 * operator input: strip URL schemes, credentials, query strings and path
 * prefixes before it ever reaches the DOM.
 */
export function sanitizeModelId(value: unknown, maxLength = 32): string {
  if (value === undefined || value === null) return "—";
  let text = String(value).trim();
  if (!text) return "—";
  text = text.replace(/^[a-z][a-z0-9+.-]*:\/\//iu, "");
  text = text.replace(/[?#].*$/u, "");
  text = text.replace(/\b(?:sk|pk|key|token)[-_][A-Za-z0-9_-]{8,}\b/giu, "redacted");
  text = text.replace(/\b[A-Za-z0-9_-]{32,}\b/gu, "redacted");
  const segments = text.split(/[/\\]/u).filter(Boolean);
  const tail = segments.length ? (segments[segments.length - 1] ?? text) : text;
  const afterColon = tail.includes(":") ? tail.slice(tail.lastIndexOf(":") + 1) : tail;
  const cleaned = (afterColon || tail).replace(/^@/u, "");
  if (cleaned.length <= maxLength) return cleaned || "—";
  return cleaned.slice(0, Math.max(1, maxLength - 1)) + "…";
}

function slotOf(models: HealthModels, key: ModelSlotKey, label: string): ModelSlot {
  const raw = models[key];
  const configured = typeof raw === "string" && raw.trim().length > 0;
  const id = configured ? sanitizeModelId(raw) : "off";
  return {
    key,
    label,
    id,
    configured,
    local: !configured || isLocalModelId(String(raw ?? "")),
  };
}

/**
 * Classify the active model stack from `/health.models`.
 *
 * Tier 0 is the fully local deterministic stack. Every additional remote
 * endpoint raises the tier; the fully augmented embedder + reranker +
 * decision stack is the marketing-honest `4-Model Stack` (the fourth model is
 * the agent's own reasoning model, which Cortex never calls).
 */
export function modelTierSummary(models: HealthModels | null | undefined): ModelTierSummary {
  const source = models ?? {};
  const slots = MODEL_SLOTS.map((slot) => slotOf(source, slot.key, slot.label));
  const configured = slots.filter((slot) => slot.configured).length;
  const remote = slots.filter((slot) => slot.configured && !slot.local).length;
  const tier = remote;
  const label =
    remote === 0
      ? "Tier 0 Local"
      : remote === 1
        ? "Tier 1 Hybrid"
        : remote === 2
          ? "Tier 2 Stack"
          : "4-Model Stack";
  return {
    tier,
    label,
    local: remote === 0,
    configured,
    remote,
    slots,
    detail: slots.map((slot) => `${slot.label} ${slot.id}`).join(" · "),
  };
}

export interface ClusterNodeInput {
  id: string;
  type?: string;
  label?: string;
}

export interface ClusterEdgeInput {
  source: string | { id?: string };
  target: string | { id?: string };
}

/** One community/cluster over the displayed graph. */
export interface GraphCluster {
  /** 1-based display index, ordered by size. */
  id: number;
  label: string;
  nodeIds: string[];
  size: number;
  dominantType: string;
  typeCounts: Record<string, number>;
}

export interface CommunityInput {
  id?: string | number;
  label?: string;
  name?: string;
  members?: unknown[];
  nodeIds?: unknown[];
  nodes?: unknown[];
  entities?: unknown[];
}

/** Deterministic cluster palette shared with the canvas rendering. */
export const CLUSTER_PALETTE: readonly string[] = [
  "#38bdf8",
  "#f97316",
  "#a78bfa",
  "#22c55e",
  "#fbbf24",
  "#f472b6",
  "#2dd4bf",
  "#facc15",
  "#818cf8",
  "#fb7185",
];

function edgeEndpoint(endpoint: string | { id?: string }): string {
  if (typeof endpoint === "string") return endpoint;
  return typeof endpoint?.id === "string" ? endpoint.id : "";
}

function clusterLabelOf(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["label", "name", "title", "id"]) {
      const candidate = record[key];
      if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
      if (typeof candidate === "number") return String(candidate);
    }
  }
  return "";
}

function memberIdsOf(community: CommunityInput): string[] {
  const buckets = [community.members, community.nodeIds, community.nodes, community.entities];
  const out: string[] = [];
  for (const bucket of buckets) {
    if (!Array.isArray(bucket)) continue;
    for (const member of bucket) {
      const id =
        typeof member === "string"
          ? member
          : member && typeof member === "object" && typeof (member as { id?: unknown }).id === "string"
            ? ((member as { id: string }).id)
            : "";
      if (id && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

/**
 * Resolve `communities` from `/v1/graph` into a node → cluster map.
 *
 * The daemon may grow the exact shape later, so this accepts the three
 * shapes an operator is likely to see: an array of `{ id, label, members }`
 * objects, a `{ [nodeId]: communityId }` map, or an array aligned with the
 * node list. Anything unrecognized simply falls back to client-side
 * connected components, which is always available.
 */
function communityAssignments(
  nodes: readonly ClusterNodeInput[],
  communities: unknown,
): { byNode: Map<string, string>; labels: Map<string, string> } {
  const byNode = new Map<string, string>();
  const labels = new Map<string, string>();
  const known = new Set(nodes.map((node) => node.id));
  const assign = (nodeId: string, clusterId: string, label?: string): void => {
    if (!known.has(nodeId) || !clusterId) return;
    byNode.set(nodeId, clusterId);
    if (label) labels.set(clusterId, label);
  };

  if (Array.isArray(communities)) {
    communities.forEach((entry, index) => {
      if (typeof entry === "string") {
        // Aligned id list: position mirrors the displayed node order.
        const node = nodes[index];
        if (node) assign(node.id, entry, entry);
        return;
      }
      if (!entry || typeof entry !== "object") return;
      const community = entry as CommunityInput;
      const clusterId = clusterLabelOf(community.id) || `community-${index + 1}`;
      const label = clusterLabelOf(community.label) || clusterLabelOf(community.name);
      const members = memberIdsOf(community);
      members.forEach((nodeId) => assign(nodeId, clusterId, label));
    });
  } else if (communities && typeof communities === "object") {
    for (const [nodeId, clusterId] of Object.entries(communities as Record<string, unknown>)) {
      const resolved = clusterLabelOf(clusterId);
      if (resolved) assign(nodeId, resolved, resolved);
    }
  }
  return { byNode, labels };
}

/**
 * Group the displayed graph into communities.
 *
 * Uses `/v1/graph` communities when they cover the visible nodes; otherwise
 * runs an instant union-find over the links so connected components become
 * clusters with no extra request. Isolated nodes each get their own cluster.
 */
export function buildClusters(
  nodes: readonly ClusterNodeInput[],
  edges: readonly ClusterEdgeInput[],
  communities?: unknown,
): GraphCluster[] {
  const known = new Set(nodes.map((node) => node.id));
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root && parent.get(root) !== undefined) root = parent.get(root) as string;
    let cursor = id;
    while (cursor !== root) {
      const next = parent.get(cursor) as string;
      parent.set(cursor, root);
      cursor = next;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    const rootA = find(a);
    const rootB = find(b);
    if (rootA !== rootB) parent.set(rootB, rootA);
  };

  const { byNode, labels } = communityAssignments(nodes, communities);
  for (const node of nodes) parent.set(node.id, node.id);
  const useCommunities = byNode.size > 0;
  for (const edge of edges) {
    const source = edgeEndpoint(edge.source);
    const target = edgeEndpoint(edge.target);
    if (!known.has(source) || !known.has(target)) continue;
    // Remote communities own their members: only cluster the leftovers.
    if (useCommunities && (byNode.has(source) || byNode.has(target))) continue;
    union(source, target);
  }

  const groups = new Map<string, { label: string; nodeIds: string[] }>();
  for (const node of nodes) {
    const assigned = byNode.get(node.id);
    const key = assigned ? `community:${assigned}` : `component:${find(node.id)}`;
    let group = groups.get(key);
    if (!group) {
      group = { label: assigned ? labels.get(assigned) || `Community ${assigned}` : "", nodeIds: [] };
      groups.set(key, group);
    }
    group.nodeIds.push(node.id);
  }

  const byId = new Map(nodes.map((node) => [node.id, node]));
  const clusters = Array.from(groups.values()).map((group) => {
    const typeCounts: Record<string, number> = {};
    for (const nodeId of group.nodeIds) {
      const type = String(byId.get(nodeId)?.type || "belief").toLowerCase();
      typeCounts[type] = (typeCounts[type] ?? 0) + 1;
    }
    let dominantType = "belief";
    let best = -1;
    for (const [type, count] of Object.entries(typeCounts)) {
      if (count > best) {
        dominantType = type;
        best = count;
      }
    }
    return {
      id: 0,
      label: group.label,
      nodeIds: group.nodeIds,
      size: group.nodeIds.length,
      dominantType,
      typeCounts,
    };
  });

  clusters.sort((a, b) => b.size - a.size || a.nodeIds[0]!.localeCompare(b.nodeIds[0]!));
  return clusters.map((cluster, index) => ({
    ...cluster,
    id: index + 1,
    label: cluster.label || `Cluster ${index + 1}`,
  }));
}
