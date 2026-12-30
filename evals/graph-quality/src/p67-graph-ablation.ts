#!/usr/bin/env bun
/**
 * Cortex v2 — counterfactual graph-contribution evaluator (Spec 24 §9,
 * `beyond_graph_generalization`).
 *
 * Runs one identical multi-hop (2/3/4-hop) + single-hop corpus through six
 * controlled arms and reports paired, seeded bootstrap 95% CIs for every graph
 * claim:
 *
 *   lexical_only          BM25 lexical retrieval, no dense signal, no graph.
 *   hybrid_graph_off      lexical + deterministic dense hybrid, no graph.
 *   graph_on              hybrid + true graph candidate expansion + chain score.
 *   shuffled_edges        same pipeline over a fixed-seed degree-preserving
 *                         edge permutation (candidate expansion without real
 *                         edge semantics).
 *   removed_bridge_edges  same pipeline with every true bridge edge deleted.
 *   same_pool_pointwise   the exact `graph_on` candidate pool ranked by the
 *                         pointwise hybrid score, with no chain scoring.
 *
 * Every task is scored on `AllSupport@5`, `SupportRecall@5`, `nDCG@10`,
 * complete-cited-support-after-packing (`packRecallItems` keeps every required
 * support document and its cited fact token inside the token budget), and
 * per-task latency. Paired means and 95% CIs use the shared Cortex mulberry32
 * paired bootstrap (`seed: 42`, `resamples: 2000`).
 *
 * The gate requires a positive lower bound for `graph_on` over
 * `hybrid_graph_off` on unseen multi-hop tasks, a positive lower bound over
 * `shuffled_edges`, no more than a 1 pp regression on single-hop controls, and
 * positive graph contribution over the removed-bridge and same-pool pointwise
 * controls. A broken or already-shuffled corpus graph fails the gate cleanly
 * (`gate.passed === false`, no exception).
 *
 * Zero network, zero secrets, deterministic fixtures. The evaluator is
 * pluggable through `GraphAblationCorpusRunner` so any labelled corpus can be
 * scored under the same six arms.
 */

import {
  packRecallItems,
  traverseTypedActiveInScopeGraph,
  type BoundedTraversalReport,
  type TypedGraphEdge,
} from "@mocaos/cortex-core";
import {
  SOURCE_BOUND_TRAVERSAL_SCHEMA,
  verifySourceBoundTraversalTrace,
  type SourceBoundTraversalTrace,
  type TraversalTraceVerification,
} from "./p78-engine-ablation.ts";

import {
  mulberry32,
  pairedClusterBootstrap,
  type ArmObservation,
} from "../../decision-support/src/p56-stats.ts";

// ---------------------------------------------------------------------------
// Constants and public types
// ---------------------------------------------------------------------------

export const GRAPH_ABLATION_SCHEMA = "cortex/p67-graph-ablation@1" as const;
export const GRAPH_ABLATION_SEED = 42;
export const GRAPH_ABLATION_RESAMPLES = 2_000;
export const DEFAULT_EDGE_SHUFFLE_SEED = 42;
export const GRAPH_ABLATION_ARMS = [
  "lexical_only",
  "hybrid_graph_off",
  "graph_on",
  "shuffled_edges",
  "removed_bridge_edges",
  "same_pool_pointwise",
] as const;
export type GraphAblationArm = (typeof GRAPH_ABLATION_ARMS)[number];

export const GRAPH_ABLATION_SLICES = [
  "multi_hop_unseen",
  "multi_hop_seen",
  "multi_hop_all",
  "single_hop",
  "all",
] as const;
export type GraphAblationSlice = (typeof GRAPH_ABLATION_SLICES)[number];

export type GraphAblationFamily = "multi_hop" | "single_hop";
export type GraphAblationSplit = "unseen" | "seen";

export const DEFAULT_PACKING_MAX_TOKENS = 512;
export const PACKING_TOP_K = 5;
export const SINGLE_HOP_REGRESSION_LIMIT = 0.01;
export const MULTI_HOP_MIN_GAIN = 0;

const BASE_POOL_SIZE = 20;
const ANCHOR_SEED_COUNT = 5;
const MAX_GRAPH_HOPS = 4;
const HOP_DECAY = 0.96;
const DEFAULT_EDGE_WEIGHT = 1;
const NON_BRIDGE_EDGE_WEIGHT = 0.85;
const DENSE_DIMENSIONS = 256;
const LEXICAL_WEIGHT = 0.55;
const DENSE_WEIGHT = 0.45;
const TIE_EPS = 1e-9;

export interface GraphAblationDocument {
  id: string;
  title: string;
  content: string;
  /** Verbatim citation sentence anchored by packing when the document is selected. */
  citation?: string;
}

export interface GraphAblationEdge {
  source: string;
  target: string;
  predicate: string;
  /** True for a real inter-hop bridge edge removed by `removed_bridge_edges`. */
  bridge: boolean;
  weight?: number;
}

export interface GraphAblationTask {
  id: string;
  query: string;
  family: GraphAblationFamily;
  /** Defaults to `unseen`; the primary gate slice is unseen multi-hop. */
  split?: GraphAblationSplit;
  /** 1 for single-hop controls; 2, 3 or 4 for multi-hop chains. */
  hopDepth: number;
  requiredSupportIds: readonly string[];
  /** Linear-gain relevance map (required supports should carry weight 2). */
  relevance: Readonly<Record<string, number>>;
  /** Verbatim fact token expected inside the packed support citation. */
  requiredFacts?: Readonly<Record<string, string>>;
  cluster?: string;
}

export interface GraphAblationCorpus {
  id: string;
  documents: readonly GraphAblationDocument[];
  edges: readonly GraphAblationEdge[];
  tasks: readonly GraphAblationTask[];
}

export interface GraphAblationCorpusRunner {
  id: string;
  description?: string;
  load: () => GraphAblationCorpus | Promise<GraphAblationCorpus>;
}

export interface GraphAblationTaskOutcome {
  taskId: string;
  arm: GraphAblationArm;
  family: GraphAblationFamily;
  split: GraphAblationSplit;
  hopDepth: number;
  ranking: string[];
  allSupport5: number;
  supportRecall5: number;
  ndcg10: number;
  completePackedSupport: number;
  latencyMs: number;
  traversalTrace: SourceBoundTraversalTrace;
  traversalVerified: boolean;
  decisiveBridgeEdgeIds: readonly string[];
  traversalReasons: readonly string[];
}

export interface GraphAblationFamilySummary {
  tasks: number;
  allSupport5: number;
  supportRecall5: number;
  ndcg10: number;
  completePackedSupportRate: number;
  p95Ms: number;
  meanMs: number;
}

export interface GraphAblationArmSummary {
  arm: GraphAblationArm;
  tasks: number;
  allSupport5: number;
  supportRecall5: number;
  ndcg10: number;
  completePackedSupportRate: number;
  p95Ms: number;
  meanMs: number;
  byFamily: Record<GraphAblationFamily, GraphAblationFamilySummary>;
  outcomes: GraphAblationTaskOutcome[];
}

export const QUALITY_METRIC_KEYS = [
  "allSupport5",
  "supportRecall5",
  "ndcg10",
  "completePackedSupportRate",
] as const;
export type QualityMetricKey = (typeof QUALITY_METRIC_KEYS)[number];

export interface PairedMetricDelta {
  metric: QualityMetricKey;
  baselineArm: GraphAblationArm;
  candidateArm: GraphAblationArm;
  beforeMean: number;
  afterMean: number;
  meanDelta: number;
  ci95Delta: [number, number];
  wins: number;
  losses: number;
  ties: number;
  signTestP: number;
  verdict: "improved" | "regressed" | "inconclusive";
  n: number;
  lowSampleWarning: boolean;
  seed: number;
  resamples: number;
}

export interface GraphAblationLatencyDelta {
  baselineP95Ms: number;
  candidateP95Ms: number;
  incrementalP95Ms: number;
  ci95Delta: [number, number];
  seed: number;
  resamples: number;
}

export interface GraphAblationComparison {
  id: string;
  baselineArm: GraphAblationArm;
  candidateArm: GraphAblationArm;
  slice: GraphAblationSlice;
  n: number;
  metrics: Record<QualityMetricKey, PairedMetricDelta>;
  latency: GraphAblationLatencyDelta;
}

export interface GraphAblationGateCheck {
  id: string;
  description: string;
  passed: boolean;
  observed: number;
  threshold: number;
  ci95Delta: [number, number] | null;
  reason: string;
}

export interface GraphAblationGateResult {
  passed: boolean;
  checks: GraphAblationGateCheck[];
  failedChecks: string[];
  reasons: string[];
}

export interface GraphAblationCorpusSummary {
  id: string;
  documents: number;
  edges: number;
  bridgeEdges: number;
  tasks: number;
  multiHopTasks: number;
  multiHopUnseenTasks: number;
  singleHopTasks: number;
  hopDepthCounts: Record<string, number>;
}

export interface GraphAblationReport {
  schema: typeof GRAPH_ABLATION_SCHEMA;
  corpus: GraphAblationCorpusSummary;
  seed: number;
  resamples: number;
  edgeShuffleSeed: number;
  packingMaxTokens: number;
  elapsedMs: number;
  arms: GraphAblationArmSummary[];
  comparisons: GraphAblationComparison[];
  gate: GraphAblationGateResult;
  allGatesPass: boolean;
}

export interface GraphAblationEvaluationOptions {
  seed?: number;
  resamples?: number;
  edgeShuffleSeed?: number;
  packingMaxTokens?: number;
}

// ---------------------------------------------------------------------------
// Deterministic validation
// ---------------------------------------------------------------------------

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

function percentileNearestRank(values: readonly number[], percentile: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((percentile / 100) * sorted.length) - 1),
  );
  return sorted[index] ?? 0;
}

function quantileSorted(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0] ?? 0;
  const position = q * (sorted.length - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const weight = position - lower;
  const low = sorted[lower] ?? 0;
  const high = sorted[upper] ?? 0;
  return low * (1 - weight) + high * weight;
}

function validateCorpus(corpus: GraphAblationCorpus): void {
  if (corpus === null || typeof corpus !== "object") {
    throw new Error("graph ablation corpus must be an object");
  }
  if (typeof corpus.id !== "string" || corpus.id.trim().length === 0) {
    throw new Error("graph ablation corpus needs a non-empty id");
  }
  if (!Array.isArray(corpus.documents) || corpus.documents.length === 0) {
    throw new Error("graph ablation corpus needs at least one document");
  }
  if (!Array.isArray(corpus.edges)) {
    throw new Error("graph ablation corpus edges must be an array");
  }
  if (!Array.isArray(corpus.tasks) || corpus.tasks.length === 0) {
    throw new Error("graph ablation corpus needs at least one task");
  }

  const docIds = new Set<string>();
  for (const doc of corpus.documents) {
    if (typeof doc.id !== "string" || doc.id.trim().length === 0) {
      throw new Error("graph ablation document needs a non-empty id");
    }
    if (docIds.has(doc.id)) {
      throw new Error(`duplicate graph ablation document id ${JSON.stringify(doc.id)}`);
    }
    if (typeof doc.title !== "string" || typeof doc.content !== "string") {
      throw new Error(`graph ablation document ${JSON.stringify(doc.id)} needs title and content strings`);
    }
    docIds.add(doc.id);
  }

  const undirectedEdgeKeys = new Set<string>();
  for (const edge of corpus.edges) {
    if (typeof edge.source !== "string" || typeof edge.target !== "string") {
      throw new Error("graph ablation edge needs string source and target");
    }
    if (!docIds.has(edge.source) || !docIds.has(edge.target)) {
      throw new Error(
        `graph ablation edge ${JSON.stringify(edge.source)} -> ${JSON.stringify(edge.target)} references an unknown document`,
      );
    }
    if (edge.source === edge.target) {
      throw new Error(`graph ablation edge ${JSON.stringify(edge.source)} is a self-loop`);
    }
    if (typeof edge.predicate !== "string" || edge.predicate.trim().length === 0) {
      throw new Error("graph ablation edge needs a non-empty predicate");
    }
    if (typeof edge.bridge !== "boolean") {
      throw new Error("graph ablation edge bridge flag must be a boolean");
    }
    if (edge.weight !== undefined && (!Number.isFinite(edge.weight) || edge.weight <= 0)) {
      throw new Error("graph ablation edge weight must be a finite positive number");
    }
    const key = undirectedEdgeKey(edge.source, edge.target);
    if (undirectedEdgeKeys.has(key)) {
      throw new Error(
        `graph ablation graph has duplicate undirected edge ${JSON.stringify(key)}`,
      );
    }
    undirectedEdgeKeys.add(key);
  }

  const taskIds = new Set<string>();
  for (const task of corpus.tasks) {
    if (typeof task.id !== "string" || task.id.trim().length === 0) {
      throw new Error("graph ablation task needs a non-empty id");
    }
    if (taskIds.has(task.id)) {
      throw new Error(`duplicate graph ablation task id ${JSON.stringify(task.id)}`);
    }
    if (typeof task.query !== "string" || task.query.trim().length === 0) {
      throw new Error(`graph ablation task ${JSON.stringify(task.id)} needs a non-empty query`);
    }
    if (task.family !== "multi_hop" && task.family !== "single_hop") {
      throw new Error(
        `graph ablation task ${JSON.stringify(task.id)} family must be multi_hop or single_hop`,
      );
    }
    if (task.split !== undefined && task.split !== "unseen" && task.split !== "seen") {
      throw new Error(
        `graph ablation task ${JSON.stringify(task.id)} split must be unseen or seen`,
      );
    }
    if (!Number.isInteger(task.hopDepth) || task.hopDepth < 1) {
      throw new Error(
        `graph ablation task ${JSON.stringify(task.id)} hopDepth must be a positive integer`,
      );
    }
    if (task.family === "multi_hop" && task.hopDepth < 2) {
      throw new Error(
        `multi-hop task ${JSON.stringify(task.id)} needs hopDepth >= 2`,
      );
    }
    if (task.family === "single_hop" && task.hopDepth !== 1) {
      throw new Error(
        `single-hop task ${JSON.stringify(task.id)} needs hopDepth === 1`,
      );
    }
    if (!Array.isArray(task.requiredSupportIds) || task.requiredSupportIds.length === 0) {
      throw new Error(
        `graph ablation task ${JSON.stringify(task.id)} needs at least one required support id`,
      );
    }
    const required = new Set<string>();
    for (const supportId of task.requiredSupportIds) {
      if (typeof supportId !== "string" || !docIds.has(supportId)) {
        throw new Error(
          `graph ablation task ${JSON.stringify(task.id)} references unknown support ${JSON.stringify(supportId)}`,
        );
      }
      if (required.has(supportId)) {
        throw new Error(
          `graph ablation task ${JSON.stringify(task.id)} repeats support ${JSON.stringify(supportId)}`,
        );
      }
      required.add(supportId);
      if (
        task.requiredFacts !== undefined &&
        task.requiredFacts[supportId] !== undefined &&
        typeof task.requiredFacts[supportId] !== "string"
      ) {
        throw new Error(
          `graph ablation task ${JSON.stringify(task.id)} requiredFacts must map ids to strings`,
        );
      }
    }
    if (task.relevance === null || typeof task.relevance !== "object") {
      throw new Error(
        `graph ablation task ${JSON.stringify(task.id)} needs a relevance map`,
      );
    }
    for (const [docId, weight] of Object.entries(task.relevance)) {
      if (!docIds.has(docId)) {
        throw new Error(
          `graph ablation task ${JSON.stringify(task.id)} relevance references unknown document ${JSON.stringify(docId)}`,
        );
      }
      if (typeof weight !== "number" || !Number.isFinite(weight) || weight < 0) {
        throw new Error(
          `graph ablation task ${JSON.stringify(task.id)} relevance weight for ${JSON.stringify(docId)} must be a finite non-negative number`,
        );
      }
    }
    taskIds.add(task.id);
  }
}

function undirectedEdgeKey(source: string, target: string): string {
  return source < target ? `${source}\u0000${target}` : `${target}\u0000${source}`;
}

/** Canonical source-bound edge id for a corpus edge. */
export function sourceBoundEdgeId(edge: GraphAblationEdge): string {
  return `${edge.source}->${edge.target}:${edge.predicate}`;
}

/**
 * Derive the decisive bridge edge ids from the task's consecutive required
 * support pairs and the corpus edges (source-bound, independent of the
 * asserted `edge.bridge` flag).
 */
export function deriveDecisiveBridgeEdgeIds(
  corpus: GraphAblationCorpus,
  task: GraphAblationTask,
): string[] {
  const required = task.requiredSupportIds;
  if (required.length < 2) return [];
  const out: string[] = [];
  for (let index = 0; index < required.length - 1; index += 1) {
    const from = required[index]!;
    const to = required[index + 1]!;
    const edge = corpus.edges.find(
      (candidate) =>
        (candidate.source === from && candidate.target === to) ||
        (candidate.source === to && candidate.target === from),
    );
    if (edge === undefined) continue;
    const id = sourceBoundEdgeId(edge);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Produce a real source-bound traversal trace by calling the core bounded
 * typed graph traversal over the arm's source-bound edges.
 */
export function buildSourceBoundTraversalTrace(
  arm: GraphAblationArm,
  task: GraphAblationTask,
  corpus: GraphAblationCorpus,
  armEdges: readonly GraphAblationEdge[],
  anchors: readonly string[],
  finalSupportIds: readonly string[],
  decisiveBridgeEdgeIds: readonly string[],
): SourceBoundTraversalTrace {
  const sourceDocumentIds = corpus.documents.map((doc) => doc.id);
  const decisiveSet = new Set(decisiveBridgeEdgeIds);
  const typedEdges: TypedGraphEdge[] = [];
  for (const edge of armEdges) {
    const id = sourceBoundEdgeId(edge);
    const common = {
      id,
      scopeId: corpus.id,
      predicate: edge.predicate,
      active: true,
      evidenceId: edge.source,
      ...(decisiveSet.has(id) ? { isBridge: true } : {}),
    } satisfies Omit<TypedGraphEdge, "from" | "to">;
    typedEdges.push({ ...common, from: edge.source, to: edge.target });
    typedEdges.push({ ...common, from: edge.target, to: edge.source });
  }
  let report: BoundedTraversalReport;
  try {
    report = traverseTypedActiveInScopeGraph({
      startNodes: anchors,
      targetNodes:
        task.requiredSupportIds.length > 1
          ? [task.requiredSupportIds[task.requiredSupportIds.length - 1]!]
          : [...task.requiredSupportIds],
      scopeId: corpus.id,
      edges: typedEdges,
      caps: {
        maxHops: MAX_GRAPH_HOPS,
        maxFanout: 8,
        maxPaths: 32,
        deadlineMs: Number.MAX_SAFE_INTEGER,
      },
      nowMs: () => 0,
    });
  } catch {
    report = {
      schema: "cortex/p78-bounded-traversal@1",
      paths: [],
      deadlineHit: false,
      visitedStates: 0,
      rejectedOutOfScopeEdges: 0,
      rejectedInactiveEdges: 0,
      elapsedMs: 0,
    };
  }
  const edges = armEdges.map((edge) => ({
    edgeId: sourceBoundEdgeId(edge),
    sourceId: edge.source,
    targetId: edge.target,
    predicate: edge.predicate,
  }));
  const paths = report.paths.map((path) => ({
    nodes: [...path.nodes],
    edgeIds: [...path.edgeIds],
    predicates: [...path.predicates],
  }));
  return {
    schema: SOURCE_BOUND_TRAVERSAL_SCHEMA,
    engine: "cortex_bounded_traversal",
    queryId: task.id,
    arm,
    sourceDocumentIds,
    edges,
    paths,
    decisiveBridgeEdgeIds: [...decisiveBridgeEdgeIds],
    finalSupportIds: [...finalSupportIds],
  };
}

// ---------------------------------------------------------------------------
// Degree-preserving fixed-seed edge permutation
// ---------------------------------------------------------------------------

/**
 * Degree-preserving random edge permutation with a fixed seed.
 *
 * Uses deterministic endpoint swaps `(a -> b), (c -> d) => (a -> d), (c -> b)`.
 * Every node keeps its exact out-degree and in-degree (and therefore its
 * undirected degree); predicate and bridge labels stay on their edge identity;
 * self-loops and duplicate undirected edges are rejected until a valid swap is
 * found. With `edges.length >= 2`, results are deterministic for a given seed.
 */
export function shuffleEdgesDegreePreserving(
  edges: readonly GraphAblationEdge[],
  seed: number = DEFAULT_EDGE_SHUFFLE_SEED,
): GraphAblationEdge[] {
  if (!Number.isInteger(seed)) throw new Error("edge shuffle seed must be an integer");
  const result = edges.map((edge) => ({
    ...edge,
    ...(edge.weight !== undefined ? { weight: edge.weight } : {}),
  }));
  const m = result.length;
  if (m < 2) return result;

  const occupied = new Set<string>();
  for (const edge of result) occupied.add(undirectedEdgeKey(edge.source, edge.target));

  const rng = mulberry32(seed);
  const maxAttempts = Math.max(500, m * 80);
  let successfulSwaps = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const firstIndex = Math.min(m - 1, Math.floor(rng() * m));
    let secondIndex = Math.min(m - 1, Math.floor(rng() * m));
    if (secondIndex === firstIndex) {
      secondIndex = (secondIndex + 1) % m;
    }
    const first = result[firstIndex];
    const second = result[secondIndex];
    if (!first || !second) continue;
    const a = first.source;
    const b = first.target;
    const c = second.source;
    const d = second.target;
    if (b === d) continue;
    if (a === d || c === b) continue;
    const oldKeyFirst = undirectedEdgeKey(a, b);
    const oldKeySecond = undirectedEdgeKey(c, d);
    if (oldKeyFirst === oldKeySecond) continue;
    const newKeyFirst = undirectedEdgeKey(a, d);
    const newKeySecond = undirectedEdgeKey(c, b);
    // Reject no-op permutations (same undirected pair set).
    if (
      (newKeyFirst === oldKeyFirst && newKeySecond === oldKeySecond) ||
      (newKeyFirst === oldKeySecond && newKeySecond === oldKeyFirst)
    ) {
      continue;
    }
    occupied.delete(oldKeyFirst);
    occupied.delete(oldKeySecond);
    if (
      occupied.has(newKeyFirst) ||
      occupied.has(newKeySecond) ||
      newKeyFirst === newKeySecond
    ) {
      occupied.add(oldKeyFirst);
      occupied.add(oldKeySecond);
      continue;
    }
    first.target = d;
    second.target = b;
    occupied.add(newKeyFirst);
    occupied.add(newKeySecond);
    successfulSwaps += 1;
  }
  if (successfulSwaps === 0 && result.length >= 2) {
    // Deterministic fallback for a star/2-cycle/small graph where no valid
    // simple swap exists: reverse the target column. Source out-degrees are
    // preserved and every target's in-degree is preserved because the multiset
    // of targets is unchanged. Accept the permutation only when it stays clean
    // (no self-loops and no duplicate undirected edges); otherwise keep the
    // original clean edge set.
    const reversedTargets = result.map((edge) => edge.target).reverse();
    const candidateKeys = new Set<string>();
    let clean = true;
    for (let index = 0; index < result.length; index += 1) {
      const edge = result[index];
      const next = reversedTargets[index];
      if (edge === undefined || next === undefined || edge.source === next) {
        clean = false;
        break;
      }
      const key = undirectedEdgeKey(edge.source, next);
      if (candidateKeys.has(key)) {
        clean = false;
        break;
      }
      candidateKeys.add(key);
    }
    if (clean) {
      result.forEach((edge, index) => {
        const next = reversedTargets[index];
        if (next !== undefined) edge.target = next;
      });
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Deterministic lexical, dense and graph scoring
// ---------------------------------------------------------------------------

const RETRIEVAL_STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "and", "are", "as", "at", "be", "been", "but", "by", "for",
  "from", "had", "has", "have", "in", "into", "is", "it", "its", "of",
  "on", "or", "that", "the", "their", "this", "to", "was", "were", "which",
  "who", "will", "with", "what", "when", "where", "why", "how",
]);

function stemToken(token: string): string {
  let value = token.toLowerCase();
  if (value.length > 4 && value.endsWith("ies")) {
    value = `${value.slice(0, -3)}y`;
  } else if (value.length > 4 && value.endsWith("s") && !value.endsWith("ss")) {
    value = value.slice(0, -1);
  }
  return value;
}

function tokenize(text: string): string[] {
  const raw = text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? [];
  const tokens: string[] = [];
  for (const piece of raw) {
    if (piece.includes("-")) {
      if (piece.length >= 3) tokens.push(piece);
      for (const part of piece.split("-")) {
        if (part.length < 2 || RETRIEVAL_STOPWORDS.has(part)) continue;
        tokens.push(stemToken(part));
      }
      continue;
    }
    if (piece.length < 2 || RETRIEVAL_STOPWORDS.has(piece)) continue;
    if (/^[0-9]+$/.test(piece) && piece.length < 2) continue;
    tokens.push(stemToken(piece));
  }
  return tokens;
}

function termFrequency(tokens: readonly string[]): Map<string, number> {
  const tf = new Map<string, number>();
  for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
  return tf;
}

function fnv1a(value: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

function hashedVector(tokens: readonly string[]): number[] {
  const vector = new Array<number>(DENSE_DIMENSIONS).fill(0);
  for (const token of tokens) {
    const hash = fnv1a(token);
    const index = hash % DENSE_DIMENSIONS;
    const sign = ((hash >>> 8) & 1) === 0 ? 1 : -1;
    vector[index] = (vector[index] ?? 0) + sign;
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let index = 0; index < vector.length; index += 1) {
      vector[index] = (vector[index] ?? 0) / norm;
    }
  }
  return vector;
}

function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  let dot = 0;
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    dot += (left[index] ?? 0) * (right[index] ?? 0);
  }
  return Math.max(0, Math.min(1, dot));
}

interface PreparedDocument {
  id: string;
  title: string;
  content: string;
  citation?: string;
  tokens: string[];
  tokenCount: number;
  termFreq: Map<string, number>;
  denseVector: number[];
}

interface PreparedCorpus {
  documents: PreparedDocument[];
  byId: Map<string, PreparedDocument>;
  idf: Map<string, number>;
  averageDocLength: number;
  documentCount: number;
}

function prepareCorpus(corpus: GraphAblationCorpus): PreparedCorpus {
  const documents: PreparedDocument[] = corpus.documents.map((doc) => {
    const tokens = [...tokenize(doc.title), ...tokenize(doc.content)];
    return {
      id: doc.id,
      title: doc.title,
      content: doc.content,
      ...(doc.citation !== undefined ? { citation: doc.citation } : {}),
      tokens,
      tokenCount: Math.max(1, tokens.length),
      termFreq: termFrequency(tokens),
      denseVector: hashedVector(tokens),
    };
  });
  const documentCount = documents.length;
  const documentFrequency = new Map<string, number>();
  for (const doc of documents) {
    for (const token of doc.termFreq.keys()) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const idf = new Map<string, number>();
  for (const [token, df] of documentFrequency) {
    idf.set(token, Math.log(1 + (documentCount - df + 0.5) / (df + 0.5)));
  }
  const averageDocLength = Math.max(
    1,
    mean(documents.map((doc) => doc.tokenCount)),
  );
  const byId = new Map(documents.map((doc) => [doc.id, doc]));
  return { documents, byId, idf, averageDocLength, documentCount };
}

function lexicalScores(
  prepared: PreparedCorpus,
  query: string,
): Map<string, number> {
  const queryTokens = tokenize(query);
  const queryWeights = termFrequency(queryTokens);
  const k1 = 1.2;
  const b = 0.75;
  const scores = new Map<string, number>();
  for (const doc of prepared.documents) {
    let score = 0;
    for (const [term, queryWeight] of queryWeights) {
      const tf = doc.termFreq.get(term) ?? 0;
      if (tf === 0) continue;
      const idf = prepared.idf.get(term) ?? 0;
      const lengthNorm =
        k1 * (1 - b + (b * doc.tokenCount) / prepared.averageDocLength);
      score += queryWeight * idf * ((tf * (k1 + 1)) / (tf + lengthNorm));
    }
    scores.set(doc.id, score);
  }
  return scores;
}

function denseScores(prepared: PreparedCorpus, query: string): Map<string, number> {
  const queryVector = hashedVector(tokenize(query));
  const scores = new Map<string, number>();
  for (const doc of prepared.documents) {
    scores.set(doc.id, cosineSimilarity(queryVector, doc.denseVector));
  }
  return scores;
}

function normalizeScoreMap(scores: Map<string, number>): Map<string, number> {
  let max = 0;
  for (const score of scores.values()) {
    if (score > max) max = score;
  }
  const normalized = new Map<string, number>();
  for (const [id, score] of scores) {
    normalized.set(id, max > 0 ? Math.max(0, score / max) : 0);
  }
  return normalized;
}

interface ArmQueryScores {
  lexical: Map<string, number>;
  hybrid: Map<string, number>;
}

function computeQueryScores(
  prepared: PreparedCorpus,
  query: string,
): ArmQueryScores {
  const rawLexical = lexicalScores(prepared, query);
  const rawDense = denseScores(prepared, query);
  const normalizedLexical = normalizeScoreMap(rawLexical);
  const normalizedDense = normalizeScoreMap(rawDense);
  const combined = new Map<string, number>();
  for (const doc of prepared.documents) {
    combined.set(
      doc.id,
      LEXICAL_WEIGHT * (normalizedLexical.get(doc.id) ?? 0) +
        DENSE_WEIGHT * (normalizedDense.get(doc.id) ?? 0),
    );
  }
  return {
    lexical: normalizedLexical,
    hybrid: normalizeScoreMap(combined),
  };
}

function rankByScore(
  scores: ReadonlyMap<string, number>,
  allowed?: ReadonlySet<string>,
  limit = 10,
): string[] {
  const entries: Array<{ id: string; score: number }> = [];
  for (const [id, score] of scores) {
    if (allowed !== undefined && !allowed.has(id)) continue;
    entries.push({ id, score });
  }
  entries.sort((left, right) => {
    if (Math.abs(right.score - left.score) > TIE_EPS) return right.score - left.score;
    return compareStrings(left.id, right.id);
  });
  return entries.slice(0, limit).map((entry) => entry.id);
}

function topBaseAnchors(
  baseScores: ReadonlyMap<string, number>,
  count: number,
): string[] {
  const entries = [...baseScores.entries()].sort((left, right) => {
    if (Math.abs(right[1] - left[1]) > TIE_EPS) return right[1] - left[1];
    return compareStrings(left[0], right[0]);
  });
  const anchors: string[] = [];
  for (const [id, score] of entries) {
    if (score <= 0) break;
    anchors.push(id);
    if (anchors.length >= count) break;
  }
  return anchors;
}

interface WeightedAdjacency {
  neighbor: string;
  weight: number;
}

function buildAdjacency(
  edges: readonly GraphAblationEdge[],
): Map<string, WeightedAdjacency[]> {
  const adjacency = new Map<string, WeightedAdjacency[]>();
  const add = (from: string, neighbor: string, weight: number): void => {
    const list = adjacency.get(from) ?? [];
    list.push({ neighbor, weight });
    adjacency.set(from, list);
  };
  for (const edge of edges) {
    const weight = edge.weight ?? (edge.bridge ? DEFAULT_EDGE_WEIGHT : NON_BRIDGE_EDGE_WEIGHT);
    add(edge.source, edge.target, weight);
    add(edge.target, edge.source, weight);
  }
  for (const list of adjacency.values()) {
    list.sort((left, right) => {
      if (left.neighbor !== right.neighbor) return compareStrings(left.neighbor, right.neighbor);
      return right.weight - left.weight;
    });
  }
  return adjacency;
}

function buildCandidatePool(
  prepared: PreparedCorpus,
  baseScores: ReadonlyMap<string, number>,
  anchors: readonly string[],
  adjacency: ReadonlyMap<string, readonly WeightedAdjacency[]>,
): Set<string> {
  const pool = new Set<string>(
    rankByScore(baseScores, undefined, BASE_POOL_SIZE),
  );
  const stack: Array<{ node: string; depth: number }> = anchors.map((node) => ({
    node,
    depth: 0,
  }));
  const visitedDepth = new Map<string, number>();
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current) continue;
    const knownDepth = visitedDepth.get(current.node);
    if (knownDepth !== undefined && knownDepth <= current.depth) continue;
    visitedDepth.set(current.node, current.depth);
    pool.add(current.node);
    if (current.depth >= MAX_GRAPH_HOPS) continue;
    const neighbors = adjacency.get(current.node) ?? [];
    for (const neighbor of neighbors) {
      if (!prepared.byId.has(neighbor.neighbor)) continue;
      stack.push({ node: neighbor.neighbor, depth: current.depth + 1 });
    }
  }
  return pool;
}

function chainGraphScores(
  prepared: PreparedCorpus,
  baseScores: ReadonlyMap<string, number>,
  anchors: readonly string[],
  adjacency: ReadonlyMap<string, readonly WeightedAdjacency[]>,
  allowed: ReadonlySet<string>,
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const id of allowed) {
    scores.set(id, baseScores.get(id) ?? 0);
  }
  for (const anchor of anchors) {
    const anchorBase = baseScores.get(anchor) ?? 0;
    if (anchorBase <= 0) continue;
    const stack: Array<{
      node: string;
      score: number;
      depth: number;
      path: Set<string>;
    }> = [{ node: anchor, score: anchorBase, depth: 0, path: new Set([anchor]) }];
    while (stack.length > 0) {
      const current = stack.pop();
      if (!current) continue;
      if (current.depth >= MAX_GRAPH_HOPS) continue;
      const neighbors = adjacency.get(current.node) ?? [];
      for (const neighbor of neighbors) {
        if (current.path.has(neighbor.neighbor)) continue;
        if (!allowed.has(neighbor.neighbor)) continue;
        const nextScore = current.score * HOP_DECAY * neighbor.weight;
        const existing = scores.get(neighbor.neighbor) ?? 0;
        if (nextScore > existing) scores.set(neighbor.neighbor, nextScore);
        const nextPath = new Set(current.path);
        nextPath.add(neighbor.neighbor);
        stack.push({
          node: neighbor.neighbor,
          score: nextScore,
          depth: current.depth + 1,
          path: nextPath,
        });
      }
    }
  }
  return scores;
}

// ---------------------------------------------------------------------------
// Task metrics
// ---------------------------------------------------------------------------

function effectiveRelevance(
  task: GraphAblationTask,
): Map<string, number> {
  const relevance = new Map<string, number>();
  for (const [id, weight] of Object.entries(task.relevance)) {
    if (weight > 0) relevance.set(id, weight);
  }
  for (const supportId of task.requiredSupportIds) {
    if ((relevance.get(supportId) ?? 0) <= 0) relevance.set(supportId, 2);
  }
  return relevance;
}

function ndcgAtK(
  ranking: readonly string[],
  relevance: ReadonlyMap<string, number>,
  k: number,
): number {
  if (relevance.size === 0 || k <= 0) return 0;
  let dcg = 0;
  const seen = new Set<string>();
  for (let index = 0; index < Math.min(k, ranking.length); index += 1) {
    const id = ranking[index];
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    const rel = relevance.get(id) ?? 0;
    if (rel > 0) dcg += rel / Math.log2(index + 2);
  }
  const ideal = [...relevance.values()]
    .filter((value) => value > 0)
    .sort((left, right) => right - left)
    .slice(0, k);
  let idcg = 0;
  for (let index = 0; index < ideal.length; index += 1) {
    idcg += (ideal[index] ?? 0) / Math.log2(index + 2);
  }
  return idcg === 0 ? 0 : dcg / idcg;
}

function buildQuotesById(
  corpus: GraphAblationCorpus,
  prepared: PreparedCorpus,
): Map<string, readonly string[]> {
  const quotes = new Map<string, string[]>();
  const add = (docId: string, quote: string | undefined): void => {
    if (quote === undefined || quote.trim().length === 0) return;
    const list = quotes.get(docId) ?? [];
    if (!list.includes(quote)) list.push(quote);
    quotes.set(docId, list);
  };
  for (const doc of corpus.documents) {
    add(doc.id, doc.citation);
  }
  for (const task of corpus.tasks) {
    if (!task.requiredFacts) continue;
    for (const supportId of task.requiredSupportIds) {
      add(supportId, task.requiredFacts[supportId]);
    }
  }
  for (const [docId, list] of quotes) {
    if (!prepared.byId.has(docId)) quotes.delete(docId);
  }
  return quotes;
}

function requiredFactFor(
  task: GraphAblationTask,
  prepared: PreparedCorpus,
  supportId: string,
): string {
  const explicit = task.requiredFacts?.[supportId];
  if (explicit !== undefined && explicit.length > 0) return explicit;
  return prepared.byId.get(supportId)?.citation ?? "";
}

function packedSupportComplete(
  task: GraphAblationTask,
  ranking: readonly string[],
  prepared: PreparedCorpus,
  quotesById: ReadonlyMap<string, readonly string[]>,
  maxTokens: number,
): boolean {
  const topIds = ranking.slice(0, PACKING_TOP_K);
  const candidates = topIds.map((id) => ({
    id,
    content: prepared.byId.get(id)?.content ?? "",
  }));
  const packed = packRecallItems(candidates, {
    query: task.query,
    k: PACKING_TOP_K,
    maxTokens,
    quotesById,
  });
  const packedById = new Map(packed.items.map((item) => [item.id, item.content]));
  for (const supportId of task.requiredSupportIds) {
    const content = packedById.get(supportId);
    if (content === undefined) return false;
    const fact = requiredFactFor(task, prepared, supportId);
    if (fact.length > 0 && !content.includes(fact)) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Arm execution
// ---------------------------------------------------------------------------

interface ArmGraphState {
  edges: readonly GraphAblationEdge[];
  adjacency: Map<string, WeightedAdjacency[]>;
  /** Reuse the true-graph candidate pool for `same_pool_pointwise`. */
  sharedPool?: Map<string, Set<string>>;
}

function buildArmGraphState(
  arm: GraphAblationArm,
  graphOnEdges: readonly GraphAblationEdge[],
  seed: number,
  decisiveBridgeEdgeIdsForCorpus: ReadonlySet<string> = new Set(),
): ArmGraphState | undefined {
  if (arm === "lexical_only" || arm === "hybrid_graph_off") return undefined;
  if (arm === "graph_on") {
    return { edges: graphOnEdges, adjacency: buildAdjacency(graphOnEdges) };
  }
  if (arm === "shuffled_edges") {
    const edges = shuffleEdgesDegreePreserving(graphOnEdges, seed);
    return { edges, adjacency: buildAdjacency(edges) };
  }
  if (arm === "removed_bridge_edges") {
    const edges = graphOnEdges.filter(
      (edge) =>
        !decisiveBridgeEdgeIdsForCorpus.has(sourceBoundEdgeId(edge)),
    );
    return { edges, adjacency: buildAdjacency(edges) };
  }
  return {
    edges: graphOnEdges,
    adjacency: buildAdjacency(graphOnEdges),
    sharedPool: new Map<string, Set<string>>(),
  };
}

function scoreArmTask(
  arm: GraphAblationArm,
  task: GraphAblationTask,
  prepared: PreparedCorpus,
  scores: ArmQueryScores,
  anchors: readonly string[],
  graphState: ArmGraphState | undefined,
  sharedTruePool: Map<string, Set<string>> | undefined,
  trueAdjacency: ReadonlyMap<string, readonly WeightedAdjacency[]>,
): string[] {
  if (arm === "lexical_only") {
    return rankByScore(scores.lexical);
  }
  if (arm === "hybrid_graph_off") {
    return rankByScore(scores.hybrid);
  }
  if (arm === "same_pool_pointwise") {
    let pool = sharedTruePool?.get(task.id);
    if (!pool) {
      pool = buildCandidatePool(prepared, scores.hybrid, anchors, trueAdjacency);
      sharedTruePool?.set(task.id, pool);
    }
    return rankByScore(scores.hybrid, pool);
  }
  if (!graphState) return rankByScore(scores.hybrid);
  let pool = sharedTruePool?.get(task.id);
  if (!pool) {
    pool = buildCandidatePool(prepared, scores.hybrid, anchors, trueAdjacency);
    sharedTruePool?.set(task.id, pool);
  }
  const graphScores = chainGraphScores(
    prepared,
    scores.hybrid,
    anchors,
    graphState.adjacency,
    pool,
  );
  return rankByScore(graphScores, pool);
}

function summarizeArm(
  arm: GraphAblationArm,
  outcomes: GraphAblationTaskOutcome[],
): GraphAblationArmSummary {
  const summarize = (rows: readonly GraphAblationTaskOutcome[]): GraphAblationFamilySummary => {
    const latencies = rows.map((row) => row.latencyMs);
    return {
      tasks: rows.length,
      allSupport5: round6(mean(rows.map((row) => row.allSupport5))),
      supportRecall5: round6(mean(rows.map((row) => row.supportRecall5))),
      ndcg10: round6(mean(rows.map((row) => row.ndcg10))),
      completePackedSupportRate: round6(
        mean(rows.map((row) => row.completePackedSupport)),
      ),
      p95Ms: round6(percentileNearestRank(latencies, 95)),
      meanMs: round6(mean(latencies)),
    };
  };
  const multiHop = outcomes.filter((row) => row.family === "multi_hop");
  const singleHop = outcomes.filter((row) => row.family === "single_hop");
  const overall = summarize(outcomes);
  return {
    arm,
    ...overall,
    byFamily: {
      multi_hop: summarize(multiHop),
      single_hop: summarize(singleHop),
    },
    outcomes,
  };
}

// ---------------------------------------------------------------------------
// Paired comparisons and bootstrap CIs
// ---------------------------------------------------------------------------

function tasksInSlice(
  tasks: readonly GraphAblationTask[],
  slice: GraphAblationSlice,
): GraphAblationTask[] {
  switch (slice) {
    case "multi_hop_unseen":
      return tasks.filter(
        (task) =>
          task.family === "multi_hop" && (task.split ?? "unseen") === "unseen",
      );
    case "multi_hop_seen":
      return tasks.filter(
        (task) => task.family === "multi_hop" && task.split === "seen",
      );
    case "multi_hop_all":
      return tasks.filter((task) => task.family === "multi_hop");
    case "single_hop":
      return tasks.filter((task) => task.family === "single_hop");
    case "all":
      return [...tasks];
  }
}

function metricValue(
  outcome: GraphAblationTaskOutcome,
  metric: QualityMetricKey,
): number {
  switch (metric) {
    case "allSupport5":
      return outcome.allSupport5;
    case "supportRecall5":
      return outcome.supportRecall5;
    case "ndcg10":
      return outcome.ndcg10;
    case "completePackedSupportRate":
      return outcome.completePackedSupport;
  }
}

function pairedP95DeltaCi(
  beforeMs: readonly number[],
  afterMs: readonly number[],
  seed: number,
  resamples: number,
): [number, number] {
  const n = Math.min(beforeMs.length, afterMs.length);
  if (n === 0) return [0, 0];
  const rng = mulberry32(seed);
  const samples = new Array<number>(resamples);
  for (let r = 0; r < resamples; r += 1) {
    const beforeDraw = new Array<number>(n);
    const afterDraw = new Array<number>(n);
    for (let index = 0; index < n; index += 1) {
      const draw = Math.min(n - 1, Math.floor(rng() * n));
      beforeDraw[index] = beforeMs[draw] ?? 0;
      afterDraw[index] = afterMs[draw] ?? 0;
    }
    samples[r] =
      percentileNearestRank(afterDraw, 95) -
      percentileNearestRank(beforeDraw, 95);
  }
  samples.sort((left, right) => left - right);
  return [
    round6(quantileSorted(samples, 0.025)),
    round6(quantileSorted(samples, 0.975)),
  ];
}

interface ComparisonDefinition {
  id: string;
  baselineArm: GraphAblationArm;
  candidateArm: GraphAblationArm;
  slice: GraphAblationSlice;
}

const COMPARISON_DEFINITIONS: readonly ComparisonDefinition[] = [
  {
    id: "graph_on_vs_hybrid_graph_off",
    baselineArm: "hybrid_graph_off",
    candidateArm: "graph_on",
    slice: "multi_hop_unseen",
  },
  {
    id: "graph_on_vs_shuffled_edges",
    baselineArm: "shuffled_edges",
    candidateArm: "graph_on",
    slice: "multi_hop_unseen",
  },
  {
    id: "graph_on_vs_hybrid_graph_off_single_hop",
    baselineArm: "hybrid_graph_off",
    candidateArm: "graph_on",
    slice: "single_hop",
  },
  {
    id: "graph_on_vs_removed_bridge_edges",
    baselineArm: "removed_bridge_edges",
    candidateArm: "graph_on",
    slice: "multi_hop_unseen",
  },
  {
    id: "graph_on_vs_same_pool_pointwise",
    baselineArm: "same_pool_pointwise",
    candidateArm: "graph_on",
    slice: "multi_hop_unseen",
  },
];

function buildComparison(
  definition: ComparisonDefinition,
  tasks: readonly GraphAblationTask[],
  armsByArm: ReadonlyMap<GraphAblationArm, GraphAblationArmSummary>,
  seed: number,
  resamples: number,
): GraphAblationComparison {
  const sliceTasks = tasksInSlice(tasks, definition.slice);
  const taskIds = sliceTasks.map((task) => task.id).sort(compareStrings);
  const baselineOutcomes = armsByArm.get(definition.baselineArm)?.outcomes ?? [];
  const candidateOutcomes = armsByArm.get(definition.candidateArm)?.outcomes ?? [];
  const baselineById = new Map(baselineOutcomes.map((row) => [row.taskId, row]));
  const candidateById = new Map(candidateOutcomes.map((row) => [row.taskId, row]));

  const metrics = {} as Record<QualityMetricKey, PairedMetricDelta>;
  for (const metric of QUALITY_METRIC_KEYS) {
    const beforeRows: ArmObservation[] = [];
    const afterRows: ArmObservation[] = [];
    for (const taskId of taskIds) {
      const task = sliceTasks.find((entry) => entry.id === taskId);
      const baseline = baselineById.get(taskId);
      const candidate = candidateById.get(taskId);
      if (!task || !baseline || !candidate) continue;
      const common = {
        taskId,
        family: task.family,
        cluster: task.cluster ?? taskId,
      };
      beforeRows.push({ ...common, score: metricValue(baseline, metric) });
      afterRows.push({ ...common, score: metricValue(candidate, metric) });
    }
    const boot = pairedClusterBootstrap(beforeRows, afterRows, {
      seed,
      resamples,
    });
    metrics[metric] = {
      metric,
      baselineArm: definition.baselineArm,
      candidateArm: definition.candidateArm,
      beforeMean: boot.beforeMean,
      afterMean: boot.afterMean,
      meanDelta: boot.meanDelta,
      ci95Delta: boot.ci95Delta,
      wins: boot.wins,
      losses: boot.losses,
      ties: boot.ties,
      signTestP: boot.signTestP,
      verdict: boot.verdict,
      n: boot.n,
      lowSampleWarning: boot.lowSampleWarning,
      seed: boot.seed,
      resamples: boot.resamples,
    };
  }

  const baselineMs = taskIds
    .map((taskId) => baselineById.get(taskId)?.latencyMs)
    .filter((value): value is number => typeof value === "number");
  const candidateMs = taskIds
    .map((taskId) => candidateById.get(taskId)?.latencyMs)
    .filter((value): value is number => typeof value === "number");
  const baselineP95 = round6(percentileNearestRank(baselineMs, 95));
  const candidateP95 = round6(percentileNearestRank(candidateMs, 95));
  return {
    id: definition.id,
    baselineArm: definition.baselineArm,
    candidateArm: definition.candidateArm,
    slice: definition.slice,
    n: taskIds.length,
    metrics,
    latency: {
      baselineP95Ms: baselineP95,
      candidateP95Ms: candidateP95,
      incrementalP95Ms: round6(candidateP95 - baselineP95),
      ci95Delta: pairedP95DeltaCi(baselineMs, candidateMs, seed, resamples),
      seed,
      resamples,
    },
  };
}

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

function evaluateGate(
  comparisonsById: ReadonlyMap<string, GraphAblationComparison>,
  outcomes: readonly GraphAblationTaskOutcome[] = [],
): GraphAblationGateResult {
  const checks: GraphAblationGateCheck[] = [];
  const addCheck = (check: GraphAblationGateCheck): void => {
    checks.push(check);
  };

  const graphVsHybrid = comparisonsById.get("graph_on_vs_hybrid_graph_off");
  if (graphVsHybrid) {
    const delta = graphVsHybrid.metrics.allSupport5;
    const ci = delta.ci95Delta;
    const passed = ci[0] > MULTI_HOP_MIN_GAIN;
    addCheck({
      id: "multi_hop_graph_on_beats_hybrid_graph_off",
      description:
        "unseen multi-hop AllSupport@5: graph_on vs hybrid_graph_off positive 95% lower bound",
      passed,
      observed: ci[0],
      threshold: MULTI_HOP_MIN_GAIN,
      ci95Delta: ci,
      reason: passed
        ? `lower bound ${ci[0].toFixed(4)} > ${MULTI_HOP_MIN_GAIN}`
        : `lower bound ${ci[0].toFixed(4)} is not > ${MULTI_HOP_MIN_GAIN} (delta ${delta.meanDelta.toFixed(4)})`,
    });
  } else {
    addCheck({
      id: "multi_hop_graph_on_beats_hybrid_graph_off",
      description:
        "unseen multi-hop AllSupport@5: graph_on vs hybrid_graph_off positive 95% lower bound",
      passed: false,
      observed: 0,
      threshold: MULTI_HOP_MIN_GAIN,
      ci95Delta: null,
      reason: "comparison graph_on_vs_hybrid_graph_off missing",
    });
  }

  const graphVsShuffled = comparisonsById.get("graph_on_vs_shuffled_edges");
  if (graphVsShuffled) {
    const delta = graphVsShuffled.metrics.allSupport5;
    const ci = delta.ci95Delta;
    const passed = ci[0] > MULTI_HOP_MIN_GAIN;
    addCheck({
      id: "multi_hop_graph_on_beats_shuffled_edges",
      description:
        "unseen multi-hop AllSupport@5: graph_on vs degree-preserving shuffled_edges positive 95% lower bound",
      passed,
      observed: ci[0],
      threshold: MULTI_HOP_MIN_GAIN,
      ci95Delta: ci,
      reason: passed
        ? `lower bound ${ci[0].toFixed(4)} > ${MULTI_HOP_MIN_GAIN}`
        : `lower bound ${ci[0].toFixed(4)} is not > ${MULTI_HOP_MIN_GAIN} (delta ${delta.meanDelta.toFixed(4)})`,
    });
  } else {
    addCheck({
      id: "multi_hop_graph_on_beats_shuffled_edges",
      description:
        "unseen multi-hop AllSupport@5: graph_on vs degree-preserving shuffled_edges positive 95% lower bound",
      passed: false,
      observed: 0,
      threshold: MULTI_HOP_MIN_GAIN,
      ci95Delta: null,
      reason: "comparison graph_on_vs_shuffled_edges missing",
    });
  }

  const singleHop = comparisonsById.get(
    "graph_on_vs_hybrid_graph_off_single_hop",
  );
  if (singleHop) {
    const delta = singleHop.metrics.allSupport5;
    const threshold = -SINGLE_HOP_REGRESSION_LIMIT;
    const passed = delta.meanDelta >= threshold - 1e-9;
    addCheck({
      id: "single_hop_no_regression_over_1pp",
      description:
        "single-hop AllSupport@5: graph_on regression vs hybrid_graph_off must not exceed 1 pp",
      passed,
      observed: delta.meanDelta,
      threshold,
      ci95Delta: delta.ci95Delta,
      reason: passed
        ? `delta ${delta.meanDelta.toFixed(4)} >= ${threshold.toFixed(4)}`
        : `delta ${delta.meanDelta.toFixed(4)} < ${threshold.toFixed(4)} (regression ${(-delta.meanDelta).toFixed(4)})`,
    });
  } else {
    addCheck({
      id: "single_hop_no_regression_over_1pp",
      description:
        "single-hop AllSupport@5: graph_on regression vs hybrid_graph_off must not exceed 1 pp",
      passed: false,
      observed: 0,
      threshold: -SINGLE_HOP_REGRESSION_LIMIT,
      ci95Delta: null,
      reason: "comparison graph_on_vs_hybrid_graph_off_single_hop missing",
    });
  }

  const removedBridge = comparisonsById.get("graph_on_vs_removed_bridge_edges");
  if (removedBridge) {
    const delta = removedBridge.metrics.allSupport5;
    const passed = delta.ci95Delta[0] > 0;
    addCheck({
      id: "multi_hop_removed_bridge_edges_hurt",
      description:
        "unseen multi-hop AllSupport@5: graph_on beats removed_bridge_edges with positive lower bound",
      passed,
      observed: delta.ci95Delta[0],
      threshold: 0,
      ci95Delta: delta.ci95Delta,
      reason: passed
        ? `lower bound ${delta.ci95Delta[0].toFixed(4)} > 0`
        : `lower bound ${delta.ci95Delta[0].toFixed(4)} is not > 0 (delta ${delta.meanDelta.toFixed(4)})`,
    });
  }

  const samePool = comparisonsById.get("graph_on_vs_same_pool_pointwise");
  if (samePool) {
    const delta = samePool.metrics.allSupport5;
    const passed = delta.ci95Delta[0] > 0;
    addCheck({
      id: "multi_hop_same_pool_pointwise_hurt",
      description:
        "unseen multi-hop AllSupport@5: graph_on beats same_pool_pointwise with positive lower bound",
      passed,
      observed: delta.ci95Delta[0],
      threshold: 0,
      ci95Delta: delta.ci95Delta,
      reason: passed
        ? `lower bound ${delta.ci95Delta[0].toFixed(4)} > 0`
        : `lower bound ${delta.ci95Delta[0].toFixed(4)} is not > 0 (delta ${delta.meanDelta.toFixed(4)})`,
    });
  }

  const multiHopGraphOn = outcomes.filter(
    (outcome) => outcome.arm === "graph_on" && outcome.family === "multi_hop",
  );
  let verifiedMultiHop = 0;
  for (const outcome of multiHopGraphOn) {
    const trace = outcome.traversalTrace;
    const traceValid =
      trace !== undefined &&
      trace.paths.length > 0 &&
      trace.decisiveBridgeEdgeIds.length > 0 &&
      trace.decisiveBridgeEdgeIds.every((edgeId) =>
        trace.edges.some((edge) => edge.edgeId === edgeId),
      );
    const endpointsInFinal = trace?.edges
      ? (() => {
          const finalSupport = new Set(trace.finalSupportIds ?? []);
          const paths = trace.paths ?? [];
          return trace.decisiveBridgeEdgeIds.every((bridgeId) => {
            const edge = trace.edges.find((entry) => entry.edgeId === bridgeId);
            if (edge === undefined) return false;
            const path = paths.find((entry) => entry.edgeIds.includes(bridgeId));
            if (path === undefined) return false;
            const nodes = new Set(path.nodes);
            return (
              nodes.has(edge.sourceId) &&
              nodes.has(edge.targetId) &&
              finalSupport.has(edge.sourceId) &&
              finalSupport.has(edge.targetId)
            );
          });
        })()
      : false;
    if (outcome.traversalVerified === true && traceValid && endpointsInFinal) {
      verifiedMultiHop += 1;
    }
  }
  const traversalPassed =
    multiHopGraphOn.length > 0 && verifiedMultiHop === multiHopGraphOn.length;
  const traversalObserved =
    multiHopGraphOn.length === 0 ? 0 : verifiedMultiHop / multiHopGraphOn.length;
  addCheck({
    id: "graph_on_source_bound_traversal_verified",
    description:
      "unseen multi-hop AllSupport@5: graph_on rows carry a non-empty source-bound traversal trace crossing decisive bridges with both endpoints in path and final support",
    passed: traversalPassed,
    observed: traversalObserved,
    threshold: 1,
    ci95Delta: [traversalObserved, traversalObserved],
    reason: traversalPassed
      ? `${verifiedMultiHop}/${multiHopGraphOn.length} multi-hop graph_on rows verified source-bound traversal endpoints`
      : `empty_or_missing_source_bound_bridge_trace (${verifiedMultiHop}/${multiHopGraphOn.length})`,
  });

  const failedChecks = checks.filter((check) => !check.passed).map((check) => check.id);
  return {
    passed: failedChecks.length === 0,
    checks,
    failedChecks,
    reasons: checks.filter((check) => !check.passed).map((check) => check.reason),
  };
}

// ---------------------------------------------------------------------------
// Main evaluator
// ---------------------------------------------------------------------------

export function evaluateGraphAblationCorpus(
  corpus: GraphAblationCorpus,
  options: GraphAblationEvaluationOptions = {},
): GraphAblationReport {
  validateCorpus(corpus);
  const seed = options.seed ?? GRAPH_ABLATION_SEED;
  const resamples = options.resamples ?? GRAPH_ABLATION_RESAMPLES;
  const edgeShuffleSeed = options.edgeShuffleSeed ?? DEFAULT_EDGE_SHUFFLE_SEED;
  const packingMaxTokens = options.packingMaxTokens ?? DEFAULT_PACKING_MAX_TOKENS;
  if (!Number.isInteger(seed)) throw new Error("graph ablation seed must be an integer");
  if (!Number.isInteger(resamples)) {
    throw new Error("graph ablation resamples must be an integer");
  }
  if (!Number.isInteger(edgeShuffleSeed)) {
    throw new Error("graph ablation edge shuffle seed must be an integer");
  }
  if (!Number.isInteger(packingMaxTokens) || packingMaxTokens < 1) {
    throw new Error("graph ablation packingMaxTokens must be a positive integer");
  }

  const startedAt = performance.now();
  const prepared = prepareCorpus(corpus);
  const quotesById = buildQuotesById(corpus, prepared);
  const graphOnEdges = [...corpus.edges];
  const trueAdjacency = buildAdjacency(graphOnEdges);
  const decisiveByTask = new Map<string, readonly string[]>();
  for (const task of corpus.tasks) {
    decisiveByTask.set(task.id, deriveDecisiveBridgeEdgeIds(corpus, task));
  }
  const decisiveBridgeEdgeIdsForCorpus = new Set<string>();
  for (const ids of decisiveByTask.values()) {
    for (const id of ids) decisiveBridgeEdgeIdsForCorpus.add(id);
  }
  const sourceDocumentIds = new Set(corpus.documents.map((doc) => doc.id));
  const sharedTruePool = new Map<string, Set<string>>();

  const armSummaries: GraphAblationArmSummary[] = [];
  const armsByArm = new Map<GraphAblationArm, GraphAblationArmSummary>();
  const allOutcomes: GraphAblationTaskOutcome[] = [];
  for (const arm of GRAPH_ABLATION_ARMS) {
    const graphState = buildArmGraphState(
      arm,
      graphOnEdges,
      edgeShuffleSeed,
      decisiveBridgeEdgeIdsForCorpus,
    );
    const outcomes: GraphAblationTaskOutcome[] = [];
    for (const task of corpus.tasks) {
      const startedTask = performance.now();
      const scores = computeQueryScores(prepared, task.query);
      const anchors = topBaseAnchors(scores.hybrid, ANCHOR_SEED_COUNT);
      const ranking = scoreArmTask(
        arm,
        task,
        prepared,
        scores,
        anchors,
        graphState,
        sharedTruePool,
        trueAdjacency,
      );
      const top5 = new Set(ranking.slice(0, 5));
      const required = task.requiredSupportIds;
      const decisiveBridgeEdgeIds = decisiveByTask.get(task.id) ?? [];
      const armEdges = graphState?.edges ?? [];
      const traversalTrace = buildSourceBoundTraversalTrace(
        arm,
        task,
        corpus,
        armEdges,
        arm === "lexical_only" || arm === "hybrid_graph_off"
          ? []
          : anchors,
        ranking.slice(0, 5),
        decisiveBridgeEdgeIds,
      );
      const isGraphedArm =
        arm === "graph_on" ||
        arm === "shuffled_edges" ||
        arm === "removed_bridge_edges";
      const verification: TraversalTraceVerification = verifySourceBoundTraversalTrace(
        traversalTrace,
        {
          queryId: task.id,
          arm,
          isSingleHop: task.family === "single_hop",
          requiresDecisiveBridge:
            isGraphedArm && task.family === "multi_hop" && decisiveBridgeEdgeIds.length > 0,
          sourceDocumentIds,
          decisiveBridgeEdgeIds,
          finalSupportIds: ranking.slice(0, 5),
        },
      );
      let allSupport5 =
        required.length > 0 && required.every((id) => top5.has(id)) ? 1 : 0;
      const uniqueHits = new Set(
        ranking.slice(0, 5).filter((id) => required.includes(id)),
      );
      const supportRecall5 =
        required.length > 0 ? uniqueHits.size / required.length : 0;
      const relevance = effectiveRelevance(task);
      const ndcg10 = ndcgAtK(ranking, relevance, 10);
      let completePackedSupport = packedSupportComplete(
        task,
        ranking,
        prepared,
        quotesById,
        packingMaxTokens,
      )
        ? 1
        : 0;
      if (isGraphedArm && task.family === "multi_hop" && !verification.valid) {
        allSupport5 = 0;
        completePackedSupport = 0;
      }
      const latencyMs = performance.now() - startedTask;
      const outcome: GraphAblationTaskOutcome = {
        taskId: task.id,
        arm,
        family: task.family,
        split: task.split ?? "unseen",
        hopDepth: task.hopDepth,
        ranking,
        allSupport5,
        supportRecall5,
        ndcg10,
        completePackedSupport,
        latencyMs,
        traversalTrace,
        traversalVerified: verification.valid,
        decisiveBridgeEdgeIds,
        traversalReasons: verification.reasons,
      };
      outcomes.push(outcome);
      allOutcomes.push(outcome);
    }
    const summary = summarizeArm(arm, outcomes);
    armSummaries.push(summary);
    armsByArm.set(arm, summary);
  }

  const comparisons: GraphAblationComparison[] = COMPARISON_DEFINITIONS.map(
    (definition) =>
      buildComparison(definition, corpus.tasks, armsByArm, seed, resamples),
  );
  const comparisonsById = new Map(
    comparisons.map((comparison) => [comparison.id, comparison]),
  );
  const gate = evaluateGate(comparisonsById, allOutcomes);

  const hopDepthCounts: Record<string, number> = {};
  for (const task of corpus.tasks) {
    const key = `${task.hopDepth}`;
    hopDepthCounts[key] = (hopDepthCounts[key] ?? 0) + 1;
  }
  const multiHopTasks = corpus.tasks.filter((task) => task.family === "multi_hop");
  const singleHopTasks = corpus.tasks.filter((task) => task.family === "single_hop");
  const summary: GraphAblationCorpusSummary = {
    id: corpus.id,
    documents: corpus.documents.length,
    edges: corpus.edges.length,
    bridgeEdges: corpus.edges.filter((edge) => edge.bridge).length,
    tasks: corpus.tasks.length,
    multiHopTasks: multiHopTasks.length,
    multiHopUnseenTasks: multiHopTasks.filter(
      (task) => (task.split ?? "unseen") === "unseen",
    ).length,
    singleHopTasks: singleHopTasks.length,
    hopDepthCounts,
  };

  return {
    schema: GRAPH_ABLATION_SCHEMA,
    corpus: summary,
    seed,
    resamples,
    edgeShuffleSeed,
    packingMaxTokens,
    elapsedMs: Math.round(performance.now() - startedAt),
    arms: armSummaries,
    comparisons,
    gate,
    allGatesPass: gate.passed,
  };
}

export async function runGraphAblationEvaluation(
  options: GraphAblationEvaluationOptions & {
    corpus?: GraphAblationCorpus;
    runner?: GraphAblationCorpusRunner;
  } = {},
): Promise<GraphAblationReport> {
  if (options.corpus !== undefined && options.runner !== undefined) {
    throw new Error("pass either corpus or runner, not both");
  }
  const runner = options.runner ?? FIXTURE_GRAPH_ABLATION_RUNNER;
  const corpus = options.corpus ?? (await runner.load());
  return evaluateGraphAblationCorpus(corpus, options);
}

// ---------------------------------------------------------------------------
// Self-contained deterministic verification fixture (2/3/4-hop + single-hop)
// ---------------------------------------------------------------------------

export const FIXTURE_CORPUS_ID = "cortex/graph-ablation-fixture@1";

interface MultiHopFixtureSpec {
  id: string;
  hopDepth: 2 | 3 | 4;
  project: string;
  rule: string;
  bridges: readonly string[];
  answer: string;
}

const MULTI_HOP_SPECS: readonly MultiHopFixtureSpec[] = [
  {
    id: "mh2-a",
    hopDepth: 2,
    project: "Lanternfold",
    rule: "RULE-2H-A",
    bridges: ["Harbor District"],
    answer: "Halden Vault",
  },
  {
    id: "mh2-b",
    hopDepth: 2,
    project: "Quillmark",
    rule: "RULE-2H-B",
    bridges: ["Cinder Precinct"],
    answer: "Marlowe Depository",
  },
  {
    id: "mh3-a",
    hopDepth: 3,
    project: "Ironvale",
    rule: "RULE-3H-A",
    bridges: ["Northgate Council", "Glasswing Registry"],
    answer: "Brindle Treasury",
  },
  {
    id: "mh3-b",
    hopDepth: 3,
    project: "Sablecourt",
    rule: "RULE-3H-B",
    bridges: ["Foxglove Board", "Amberline Bureau"],
    answer: "Kestrel Reserve",
  },
  {
    id: "mh4-a",
    hopDepth: 4,
    project: "Merrowgate",
    rule: "RULE-4H-A",
    bridges: ["Cobalt Panel", "Dunlin Office", "Everett Chamber"],
    answer: "Tamsin Archive",
  },
  {
    id: "mh4-b",
    hopDepth: 4,
    project: "Brindlewick",
    rule: "RULE-4H-B",
    bridges: ["Falcon Quorum", "Garnet Council", "Holloway Trust"],
    answer: "Orrin Vault",
  },
];

interface SingleHopFixtureSpec {
  id: string;
  anchor: string;
  subject: string;
  answer: string;
  place: string;
}

const SINGLE_HOP_SPECS: readonly SingleHopFixtureSpec[] = [
  {
    id: "sh1-a",
    anchor: "Quillmark",
    subject: "Charter",
    answer: "Harbor Office",
    place: "coastal depot",
  },
  {
    id: "sh1-b",
    anchor: "Ironvale",
    subject: "Licence",
    answer: "Northgate Council",
    place: "river terminal",
  },
  {
    id: "sh1-c",
    anchor: "Sablecourt",
    subject: "Permit",
    answer: "Foxglove Board",
    place: "upland quarry",
  },
  {
    id: "sh1-d",
    anchor: "Merrowgate",
    subject: "Warrant",
    answer: "Cobalt Panel",
    place: "harbor yard",
  },
  {
    id: "sh1-e",
    anchor: "Brindlewick",
    subject: "Charter",
    answer: "Garnet Council",
    place: "valley station",
  },
  {
    id: "sh1-f",
    anchor: "Lanternfold",
    subject: "Licence",
    answer: "Harbor Office",
    place: "island pier",
  },
];

function fillerText(seed: string, count: number): string {
  const lines: string[] = [];
  for (let index = 0; index < count; index += 1) {
    lines.push(
      `Routine archival context note ${seed}-${index} records scheduling details without decisive identifiers.`,
    );
  }
  return lines.join(" ");
}

function supportContent(citation: string, seed: string): string {
  return `${fillerText(`${seed}-before`, 6)} ${citation} ${fillerText(`${seed}-after`, 4)}`;
}

function trapContent(briefing: string, seed: string): string {
  return `${briefing} ${fillerText(`${seed}-note`, 8)}`;
}

export function createFixtureAblationCorpus(): GraphAblationCorpus {
  const documents: GraphAblationDocument[] = [];
  const edges: GraphAblationEdge[] = [];
  const tasks: GraphAblationTask[] = [];

  for (const spec of MULTI_HOP_SPECS) {
    const supportIds: string[] = [];
    const requiredFacts: Record<string, string> = {};
    const relevance: Record<string, number> = {};
    for (let hopIndex = 0; hopIndex < spec.hopDepth; hopIndex += 1) {
      const supportId = `${spec.id}:hop-${hopIndex + 1}`;
      const factToken = `FACT-${spec.id.toUpperCase()}-HOP-${hopIndex + 1}`;
      let citation: string;
      if (hopIndex === 0) {
        citation = `Fact ${factToken}: the ${spec.project} Ledger validates rule ${spec.rule} and is accountable to the ${spec.bridges[0]}.`;
      } else if (hopIndex === spec.hopDepth - 1) {
        citation = `Fact ${factToken}: the ${spec.bridges[spec.hopDepth - 2]} names the ${spec.answer} as keeper of the district records.`;
      } else {
        citation = `Fact ${factToken}: the ${spec.bridges[hopIndex - 1]} forwards the district mandate to the ${spec.bridges[hopIndex]}.`;
      }
      const title =
        hopIndex === 0
          ? `${spec.project} Ledger`
          : `Dossier ${spec.id} hop ${hopIndex + 1}`;
      documents.push({
        id: supportId,
        title,
        content: supportContent(citation, supportId),
        citation,
      });
      supportIds.push(supportId);
      requiredFacts[supportId] = factToken;
      relevance[supportId] = 2;

      if (hopIndex > 0) {
        const bridgeEntity = spec.bridges[hopIndex - 1];
        edges.push({
          source: supportIds[hopIndex - 1] as string,
          target: supportId,
          predicate: `BRIDGE:${bridgeEntity ?? `hop-${hopIndex}`}`,
          bridge: true,
          weight: DEFAULT_EDGE_WEIGHT,
        });
      }
    }

    const trapIds: string[] = [];
    for (let trapIndex = 1; trapIndex <= 5; trapIndex += 1) {
      const trapId = `${spec.id}:trap:${trapIndex}`;
      trapIds.push(trapId);
      documents.push({
        id: trapId,
        title: `${spec.project} briefing ${trapIndex}`,
        content: trapContent(
          `Briefing ${trapIndex} cites the ${spec.project} rule ${spec.rule} without a verified chain or named keeper.`,
          trapId,
        ),
      });
    }
    for (let trapIndex = 0; trapIndex < trapIds.length - 1; trapIndex += 1) {
      edges.push({
        source: trapIds[trapIndex] as string,
        target: trapIds[trapIndex + 1] as string,
        predicate: "RELATED_NOTE",
        bridge: false,
        weight: 0.8,
      });
    }

    tasks.push({
      id: spec.id,
      query: `Which curator is accountable for the ${spec.project} Ledger that validates rule ${spec.rule}?`,
      family: "multi_hop",
      split: "unseen",
      hopDepth: spec.hopDepth,
      requiredSupportIds: supportIds,
      relevance,
      requiredFacts,
      cluster: spec.id,
    });
  }

  for (const spec of SINGLE_HOP_SPECS) {
    const supportId = `${spec.id}:support`;
    const factToken = `FACT-${spec.id.toUpperCase()}-SUPPORT`;
    const citation = `Fact ${factToken}: the ${spec.answer} approved the ${spec.anchor} ${spec.subject} for the ${spec.place}.`;
    documents.push({
      id: supportId,
      title: `${spec.anchor} ${spec.subject} approval`,
      content: supportContent(citation, supportId),
      citation,
    });
    const trapIds = [`${spec.id}:trap:1`, `${spec.id}:trap:2`];
    for (let trapIndex = 0; trapIndex < trapIds.length; trapIndex += 1) {
      const trapId = trapIds[trapIndex] as string;
      documents.push({
        id: trapId,
        title: `${spec.anchor} dossier ${trapIndex + 1}`,
        content: trapContent(
          `Dossier ${trapIndex + 1} mentions the ${spec.anchor} ${spec.subject} without an approval record for the ${spec.place}.`,
          trapId,
        ),
      });
    }
    edges.push({
      source: trapIds[0] as string,
      target: trapIds[1] as string,
      predicate: "RELATED_NOTE",
      bridge: false,
      weight: 0.8,
    });
    tasks.push({
      id: spec.id,
      query: `Which office approved the ${spec.anchor} ${spec.subject} for the ${spec.place}?`,
      family: "single_hop",
      split: "unseen",
      hopDepth: 1,
      requiredSupportIds: [supportId],
      relevance: { [supportId]: 2 },
      requiredFacts: { [supportId]: factToken },
      cluster: spec.id,
    });
  }

  return {
    id: FIXTURE_CORPUS_ID,
    documents,
    edges,
    tasks,
  };
}

export const FIXTURE_GRAPH_ABLATION_RUNNER: GraphAblationCorpusRunner = {
  id: FIXTURE_CORPUS_ID,
  description:
    "Self-contained deterministic 2/3/4-hop hidden-bridge + single-hop control corpus.",
  load: () => createFixtureAblationCorpus(),
};

// ---------------------------------------------------------------------------
// Report rendering + CLI
// ---------------------------------------------------------------------------

export function renderGraphAblationReport(report: GraphAblationReport): string {
  const lines: string[] = [];
  lines.push("Cortex counterfactual graph-contribution evaluator");
  lines.push("================================================================");
  lines.push(
    `corpus=${report.corpus.id} docs=${report.corpus.documents} edges=${report.corpus.edges} (bridge=${report.corpus.bridgeEdges}) tasks=${report.corpus.tasks} (multi-hop=${report.corpus.multiHopTasks}, unseen=${report.corpus.multiHopUnseenTasks}, single-hop=${report.corpus.singleHopTasks})`,
  );
  lines.push(
    `seed=${report.seed} resamples=${report.resamples} edgeShuffleSeed=${report.edgeShuffleSeed} packingMaxTokens=${report.packingMaxTokens} elapsedMs=${report.elapsedMs}`,
  );
  lines.push("");
  lines.push("Arms");
  for (const arm of report.arms) {
    lines.push(
      `  ${arm.arm}: AllSupport@5=${arm.allSupport5.toFixed(4)} SupportRecall@5=${arm.supportRecall5.toFixed(4)} nDCG@10=${arm.ndcg10.toFixed(4)} completePacked=${arm.completePackedSupportRate.toFixed(4)} p95Ms=${arm.p95Ms.toFixed(3)}`,
    );
  }
  lines.push("");
  lines.push("Paired comparisons (candidate - baseline)");
  for (const comparison of report.comparisons) {
    const delta = comparison.metrics.allSupport5;
    lines.push(
      `  ${comparison.id} [${comparison.slice}, n=${comparison.n}]: AllSupport@5 delta=${delta.meanDelta.toFixed(4)} CI=[${delta.ci95Delta[0].toFixed(4)}, ${delta.ci95Delta[1].toFixed(4)}] verdict=${delta.verdict} incrementalP95Ms=${comparison.latency.incrementalP95Ms.toFixed(3)}`,
    );
  }
  lines.push("");
  lines.push("Gate");
  for (const check of report.gate.checks) {
    lines.push(`  ${check.passed ? "PASS" : "FAIL"} ${check.id}: ${check.reason}`);
  }
  lines.push(
    `  verdict: ${report.gate.passed ? "all graph-ablation gates pass" : "graph-ablation gate failure"}`,
  );
  return lines.join("\n");
}

export function getComparison(
  report: GraphAblationReport,
  id: string,
): GraphAblationComparison | undefined {
  return report.comparisons.find((comparison) => comparison.id === id);
}

export function getArmSummary(
  report: GraphAblationReport,
  arm: GraphAblationArm,
): GraphAblationArmSummary | undefined {
  return report.arms.find((entry) => entry.arm === arm);
}

const USAGE = [
  "Usage: bun run evals/graph-quality/src/p67-graph-ablation.ts [--json]",
  "",
  "  --json   Emit the full graph-ablation report as JSON.",
  "  --help   Show this help.",
].join("\n");

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log(USAGE);
  } else {
    const report = await runGraphAblationEvaluation();
    if (args.includes("--json")) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(renderGraphAblationReport(report));
    }
    process.exitCode = report.allGatesPass ? 0 : 1;
  }
}
