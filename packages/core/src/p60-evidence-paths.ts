/**
 * Wave 60 (Spec 24 §§2, 7 & OB-14) — bounded citation-backed evidence paths,
 * edge-class trust hierarchy and relevance-guided multi-hop bridge expansion.
 *
 * This module is the pure query-side companion to the persistent code/ontology
 * graph projection. It answers three questions without touching storage:
 *
 * 1. **What is the proof?** {@link findBoundedEvidencePaths} finds the shortest
 *    and highest-support simple paths between source and target nodes up to
 *    `maxHops <= 4`, bounded by `maxFanout`, `maxPaths` and a monotonic
 *    deadline. Every returned edge carries the complete citation tuple
 *    `{ from, predicate, to, edgeClass, evidenceId, locator, quote }`; an edge
 *    without a retained evidence id, locator and quote is never allowed onto a
 *    proof path.
 * 2. **How much does each link mean?** {@link classifyEvidenceEdgeClass}
 *    separates explicit decision bindings and typed code/ontology links from
 *    `weak_cooccurrence`, and subtracts a deterministic hub-degree penalty so a
 *    high-degree generic node cannot hijack a path. Graph inference alone never
 *    grants authority: a path carries authority only when it includes a cited
 *    `explicit_decision_binding` edge.
 * 3. **Which hidden passage bridges the chain?**
 *    {@link expandMultiHopEvidenceSeeds} walks typed/bridge edges up to four
 *    hops from query seeds, using PPR relevance when the graph is healthy, to
 *    recover intermediate and terminal evidence passages that have no direct
 *    lexical overlap with the query.
 *
 * OB-14 reconciliation: PPR uses an explicit deterministic damping parameter
 * (`0.5` by default, overridable for ablations), a tolerance of `1e-6`, an
 * iteration cap, and deterministic node-id tie-breaking. The previously missing
 * sparse-graph guard is first-class here: when the live graph has fewer than
 * `minGraphNodes` (default `64`) nodes or mention coverage below
 * `minMentionCoverage` (default `0.05`), PPR does no seed work and returns
 * `pprSkipped: "graph_starved"`.
 *
 * Everything is pure and deterministic: no I/O, no clock except the injectable
 * deadline clock, no randomness, no model call, no locale-dependent ordering.
 */

import { normalizeSchemaPredicate } from "./coref.ts";
import type { EvidenceLocator } from "./evidence-locator.ts";
import { personalizedPageRank, type PprGraphEdge, type PprGraphNode } from "./ppr.ts";

// ---------------------------------------------------------------------------
// Public constants
// ---------------------------------------------------------------------------

/** OB-14 deterministic PPR damping. */
export const OB14_PPR_DAMPING = 0.5;
/** OB-14 PPR convergence tolerance. */
export const OB14_PPR_TOLERANCE = 1e-6;
/** OB-14 PPR iteration cap. */
export const OB14_PPR_MAX_ITERATIONS = 30;
/** Sparse-graph threshold from Spec 03 §5.3: fewer than 64 live nodes. */
export const DEFAULT_MIN_GRAPH_NODES = 64;
/** Sparse-graph threshold from Spec 03 §5.3: under 5% mention coverage. */
export const DEFAULT_MIN_MENTION_COVERAGE = 0.05;
/** Hard ceiling on evidence-path hops. */
export const MAX_EVIDENCE_PATH_HOPS = 4;
/** Default per-node fanout cap for both path search and bridge expansion. */
export const DEFAULT_MAX_FANOUT = 8;
/** Default number of ranked paths returned. */
export const DEFAULT_MAX_PATHS = 8;
/** Default wall-clock budget per bounded call. */
export const DEFAULT_DEADLINE_MS = 50;
/** Degree below which a node is not treated as a generic hub. */
export const DEFAULT_HUB_DEGREE_THRESHOLD = 6;
/** Linear hub damping slope applied above the degree threshold. */
export const DEFAULT_HUB_PENALTY_STRENGTH = 0.15;
/** Default relative-support floor below which a weak path is discarded. */
export const DEFAULT_MIN_RELATIVE_SUPPORT = 0.05;
/** PPR never grants authority; it is a relevance signal only. */
export const GRAPH_INFERENCE_GRANTS_AUTHORITY = false as const;

/**
 * Edge-class trust hierarchy. Explicit grounded decision bindings outrank
 * resolved typed links, which outrank weak co-occurrence association.
 */
export const EDGE_CLASS_TRUST: Readonly<Record<EvidenceEdgeClass, number>> = {
  explicit_decision_binding: 1,
  typed_code: 0.9,
  typed_ontology: 0.85,
  weak_cooccurrence: 0.15,
};

export type EvidenceEdgeClass =
  | "explicit_decision_binding"
  | "typed_code"
  | "typed_ontology"
  | "weak_cooccurrence";

export const EVIDENCE_EDGE_CLASSES: readonly EvidenceEdgeClass[] = [
  "explicit_decision_binding",
  "typed_code",
  "typed_ontology",
  "weak_cooccurrence",
] as const;

// ---------------------------------------------------------------------------
// Deterministic helpers
// ---------------------------------------------------------------------------

/** Code-unit comparison — locale-independent, so output bytes are stable. */
function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const number = finiteOr(value, fallback);
  if (number < min) return min;
  if (number > max) return max;
  return number;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const number = Math.floor(finiteOr(value, fallback));
  if (number < min) return min;
  if (number > max) return max;
  return number;
}

function clamp01(value: unknown, fallback = 0): number {
  return clampNumber(value, 0, 1, fallback);
}

function normalizeId(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function roundScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1e12) / 1e12;
}

function defaultNow(): number {
  return performance.now();
}

function resolveDeadline(
  options: { deadlineMs?: number; deadlineAt?: number },
  now: () => number,
): { startedAt: number; deadline: number } {
  const startedAt = now();
  let deadline = Number.POSITIVE_INFINITY;
  if (typeof options.deadlineAt === "number" && Number.isFinite(options.deadlineAt)) {
    deadline = options.deadlineAt;
  }
  const rawMs = options.deadlineMs === undefined ? DEFAULT_DEADLINE_MS : options.deadlineMs;
  if (typeof rawMs === "number") {
    if (Number.isFinite(rawMs)) {
      deadline = Math.min(deadline, startedAt + Math.max(0, rawMs));
    } else if (rawMs === Number.POSITIVE_INFINITY) {
      // Infinity intentionally disables the relative deadline.
    } else {
      // -Infinity or NaN expires immediately / falls back to the default cap.
      deadline = Math.min(
        deadline,
        rawMs === Number.NEGATIVE_INFINITY ? startedAt : startedAt + DEFAULT_DEADLINE_MS,
      );
    }
  }
  return { startedAt, deadline };
}

function pastDeadline(deadline: number, now: () => number): boolean {
  return deadline !== Number.POSITIVE_INFINITY && now() >= deadline;
}

// ---------------------------------------------------------------------------
// Edge classification and citations
// ---------------------------------------------------------------------------

const WEAK_COOCCURRENCE_PREDICATES: ReadonlySet<string> = new Set([
  "",
  "CO_OCCURS",
  "CO_OCCUR",
  "COOCCURS",
  "COOCCUR",
  "COOCCURRENCE",
  "CO_OCCURRENCE",
  "CO_OCCURENCE",
  "RELATED_TO",
  "RELATED",
  "ASSOCIATED_WITH",
  "ASSOCIATION",
  "MENTIONS",
  "MENTION",
  "MENTIONED_IN",
  "OCCURS_IN",
]);

const TYPED_CODE_PREDICATES: ReadonlySet<string> = new Set([
  "DEFINES",
  "DEFINE",
  "DEFINED_BY",
  "IMPORTS",
  "IMPORT",
  "IMPORTED_FROM",
  "CALLS",
  "CALL",
  "CALLED_BY",
  "RESOLVES_TO",
  "RESOLVED_CALL",
  "DECLARES",
  "DECLARED_BY",
  "EXPORTS",
  "EXPORTED_BY",
  "REFERENCES",
  "IMPLEMENTS",
  "EXTENDS",
  "TYPE_REFERENCES",
  "INSTANTIATES",
]);

/**
 * Predicates that explicitly bind a symbol/record to a decision or rule.
 * An unknown predicate never lands here — it defaults to `weak_cooccurrence`.
 */
const EXPLICIT_DECISION_BINDING_PREDICATES: ReadonlySet<string> = new Set([
  "APPROVED_BY",
  "APPROVES",
  "APPROVAL_FOR",
  "AUTHORIZES",
  "AUTHORIZED_BY",
  "AUTHORIZATION_FOR",
  "BINDS",
  "BOUND_BY",
  "BINDING_FOR",
  "DECIDES",
  "DECIDED_BY",
  "DECISION_FOR",
  "EXCEPTION_FOR",
  "EXCEPTION_TO",
  "GRANTS_EXCEPTION",
  "REVOKES_EXCEPTION",
  "GOVERNS",
  "GOVERNED_BY",
  "PERMITS",
  "PERMITTED_BY",
  "POLICY_BINDS",
  "REQUIRES_APPROVAL",
  "SUBJECT_TO",
  "EXEMPT_FROM",
  "ALLOWS_EXCEPTION",
]);

function predicateKey(predicate: string): string {
  return predicate
    .normalize("NFKC")
    .trim()
    .toUpperCase()
    .replace(/[^\p{L}\p{N}]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
}

function isWeakLikePredicate(predicate: string): boolean {
  const key = predicateKey(predicate);
  if (WEAK_COOCCURRENCE_PREDICATES.has(key)) return true;
  return key.startsWith("CO_OCCUR") || key.startsWith("COOCCUR");
}

function isEvidenceEdgeClass(value: string): value is EvidenceEdgeClass {
  return (EVIDENCE_EDGE_CLASSES as readonly string[]).includes(value);
}

/**
 * Classifies one edge into the four-level trust hierarchy.
 *
 * A co-occurrence predicate is always `weak_cooccurrence`, even when a caller
 * declares a stronger class — weak association can never be promoted to an
 * explicit decision binding. An unknown predicate defaults to
 * `weak_cooccurrence` as well, matching the PPR edge-weight rule ("unknown
 * predicate defaults to the co_occurs factor").
 */
export function classifyEvidenceEdgeClass(
  predicate: string,
  declaredClass?: string | null,
): EvidenceEdgeClass {
  const rawPredicate = typeof predicate === "string" ? predicate.trim() : "";
  if (isWeakLikePredicate(rawPredicate)) return "weak_cooccurrence";

  const declared =
    typeof declaredClass === "string" ? declaredClass.trim().toLowerCase() : "";
  if (isEvidenceEdgeClass(declared)) {
    if (declared === "weak_cooccurrence") return "weak_cooccurrence";
    return declared;
  }

  const key = predicateKey(rawPredicate);
  if (TYPED_CODE_PREDICATES.has(key)) return "typed_code";
  if (EXPLICIT_DECISION_BINDING_PREDICATES.has(key)) return "explicit_decision_binding";
  const canonical = normalizeSchemaPredicate(rawPredicate);
  if (canonical !== null && canonical.isCanonical) return "typed_ontology";
  return "weak_cooccurrence";
}

/** The strongest authority a single cited edge may carry. */
export function isExplicitDecisionBindingEdge(edge: EvidenceEdgeCitation): boolean {
  return edge.edgeClass === "explicit_decision_binding";
}

export interface EvidenceGraphNode {
  id: string;
  type?: string;
}

/**
 * One persistent graph edge with its retained citation.
 *
 * All citation fields are required: `locator` is a structured source coordinate
 * (never a guessed string), `quote` is the verified verbatim span and
 * `evidenceId` is the immutable evidence record. Malformed/uncited runtime
 * inputs are dropped from proof paths and counted in the result stats.
 */
export interface EvidenceGraphEdge {
  from: string;
  predicate: string;
  to: string;
  /** Optional declared trust class; `co_occurs` predicates remain weak. */
  edgeClass?: EvidenceEdgeClass | string | null;
  evidenceId: string;
  locator: EvidenceLocator;
  quote: string;
  /** Optional base weight multiplier; defaults to `1`. */
  weight?: number;
  /** Optional owning scope, preserved on the output citation when supplied. */
  scopeId?: string;
  /** Optional source revision, preserved on the output citation when supplied. */
  revision?: string;
  /** Optional source file path, preserved on the output citation when supplied. */
  filePath?: string;
}

/** The exact citation tuple carried by every returned proof edge. */
export interface EvidenceEdgeCitation {
  from: string;
  predicate: string;
  to: string;
  edgeClass: EvidenceEdgeClass;
  evidenceId: string;
  locator: EvidenceLocator;
  quote: string;
  scopeId?: string;
  revision?: string;
  filePath?: string;
}

export interface EvidenceGraphInput {
  nodes?: readonly EvidenceGraphNode[];
  edges: readonly EvidenceGraphEdge[];
  /**
   * Optional total candidate evidence count for the mention-coverage guard.
   * When supplied without an explicit coverage ratio, coverage is the number
   * of distinct cited evidence ids in the graph divided by this count.
   */
  evidenceCount?: number;
  /** Optional explicit count of candidate evidence carrying entity mentions. */
  mentionCoveredEvidenceCount?: number;
  /** Optional explicit mention coverage ratio in `[0, 1]`. */
  mentionCoverage?: number;
}

export type EvidenceGraphSource = EvidenceGraphInput | readonly EvidenceGraphEdge[];

function resolveGraphSource(source: EvidenceGraphSource): EvidenceGraphInput {
  if (Array.isArray(source)) return { edges: source as readonly EvidenceGraphEdge[] };
  const input = source as EvidenceGraphInput;
  return {
    nodes: input.nodes,
    edges: Array.isArray(input.edges) ? input.edges : [],
    evidenceCount: input.evidenceCount,
    mentionCoveredEvidenceCount: input.mentionCoveredEvidenceCount,
    mentionCoverage: input.mentionCoverage,
  };
}

function isValidLocator(value: unknown): value is EvidenceLocator {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const kind = (value as { kind?: unknown }).kind;
  return typeof kind === "string" && kind.trim().length > 0;
}

/** Canonical, key-sorted deep clone so output bytes are input-order invariant. */
function canonicalClone(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalClone);
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort(compareCodeUnits)) {
      const entry = record[key];
      if (entry !== undefined) output[key] = canonicalClone(entry);
    }
    return output;
  }
  return value;
}

function canonicalLocator(locator: EvidenceLocator): EvidenceLocator {
  return canonicalClone(locator) as EvidenceLocator;
}

function normalizeBaseWeight(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 1;
  return Math.min(4, value);
}

// ---------------------------------------------------------------------------
// Hub-degree penalty
// ---------------------------------------------------------------------------

export interface HubPenaltyOptions {
  /** Degree at or below which no penalty is applied; default `6`. */
  hubDegreeThreshold?: number;
  /** Penalty slope above the threshold; default `0.15`. */
  hubPenaltyStrength?: number;
}

interface ResolvedHubSettings {
  threshold: number;
  strength: number;
}

function resolveHubSettings(options: HubPenaltyOptions = {}): ResolvedHubSettings {
  return {
    threshold: clampInt(
      options.hubDegreeThreshold,
      0,
      1_000_000,
      DEFAULT_HUB_DEGREE_THRESHOLD,
    ),
    strength: clampNumber(
      options.hubPenaltyStrength,
      0,
      1_000,
      DEFAULT_HUB_PENALTY_STRENGTH,
    ),
  };
}

/**
 * Deterministic hub damping: `1 / (1 + strength * max(0, degree - threshold))`.
 * A degree-2 bridge keeps weight `1`; a generic degree-60 hub falls far below
 * `1`, so paths through it cannot outrank a rare typed chain.
 */
export function hubDegreePenalty(
  degree: number,
  options: HubPenaltyOptions = {},
): number {
  const settings = resolveHubSettings(options);
  const normalizedDegree =
    Number.isFinite(degree) && degree > 0 ? Math.floor(degree) : 0;
  if (normalizedDegree <= settings.threshold) return 1;
  return 1 / (1 + settings.strength * (normalizedDegree - settings.threshold));
}

// ---------------------------------------------------------------------------
// Normalized graph
// ---------------------------------------------------------------------------

interface NormalizedEdge {
  citation: EvidenceEdgeCitation;
  baseWeight: number;
  effectiveWeight: number;
  edgeKey: string;
}

interface NormalizedGraph {
  source: EvidenceGraphInput;
  edges: NormalizedEdge[];
  nodeIds: string[];
  nodeSet: Set<string>;
  degree: Map<string, number>;
  skippedUncitedEdges: number;
  skippedMalformedEdges: number;
}

interface NormalizeEdgeResult {
  edge?: {
    citation: EvidenceEdgeCitation;
    baseWeight: number;
    citationKey: string;
  };
  uncited: boolean;
  malformed: boolean;
}

function normalizeEdge(raw: EvidenceGraphEdge): NormalizeEdgeResult {
  if (raw === null || typeof raw !== "object") {
    return { uncited: true, malformed: true };
  }
  const record = raw as unknown as Record<string, unknown>;
  const from = normalizeId(record.from);
  const predicate = normalizeId(record.predicate);
  const to = normalizeId(record.to);
  if (from.length === 0 || predicate.length === 0 || to.length === 0) {
    return { uncited: true, malformed: true };
  }
  const evidenceId = normalizeId(record.evidenceId);
  const quote = typeof record.quote === "string" ? record.quote.trim() : "";
  const locator = record.locator;
  if (evidenceId.length === 0 || quote.length === 0 || !isValidLocator(locator)) {
    return { uncited: true, malformed: false };
  }
  const declared =
    typeof record.edgeClass === "string" ? record.edgeClass : undefined;
  const edgeClass = classifyEvidenceEdgeClass(predicate, declared);
  const citation: EvidenceEdgeCitation = {
    from,
    predicate,
    to,
    edgeClass,
    evidenceId,
    locator: canonicalLocator(locator),
    quote,
  };
  const scopeId = normalizeId(record.scopeId);
  const revision = normalizeId(record.revision);
  const filePath = normalizeId(record.filePath);
  if (scopeId.length > 0) citation.scopeId = scopeId;
  if (revision.length > 0) citation.revision = revision;
  if (filePath.length > 0) citation.filePath = filePath;
  const baseWeight = normalizeBaseWeight(record.weight);
  const citationKey = [
    citation.from,
    citation.predicate,
    citation.to,
    citation.edgeClass,
    citation.evidenceId,
    citation.quote,
    JSON.stringify(citation.locator),
    String(baseWeight),
    citation.scopeId ?? "",
    citation.revision ?? "",
    citation.filePath ?? "",
  ].join("\u0000");
  return {
    edge: { citation, baseWeight, citationKey },
    uncited: false,
    malformed: false,
  };
}

function liveNodeIds(source: EvidenceGraphInput): string[] {
  const nodes = new Set<string>();
  for (const node of source.nodes ?? []) {
    const id = normalizeId(node?.id);
    if (id.length > 0) nodes.add(id);
  }
  for (const raw of source.edges) {
    if (raw === null || typeof raw !== "object") continue;
    const record = raw as unknown as Record<string, unknown>;
    const from = normalizeId(record.from);
    const to = normalizeId(record.to);
    if (from.length > 0) nodes.add(from);
    if (to.length > 0) nodes.add(to);
  }
  return [...nodes].sort(compareCodeUnits);
}

function computeDegrees(edges: readonly NormalizedEdge[]): Map<string, number> {
  const degree = new Map<string, number>();
  for (const edge of edges) {
    const from = edge.citation.from;
    const to = edge.citation.to;
    degree.set(from, (degree.get(from) ?? 0) + 1);
    degree.set(to, (degree.get(to) ?? 0) + 1);
  }
  return degree;
}

function normalizeGraph(
  source: EvidenceGraphInput,
  hubOptions: HubPenaltyOptions = {},
): NormalizedGraph {
  const liveNodes = liveNodeIds(source);
  const seen = new Set<string>();
  const normalized: Array<{
    citation: EvidenceEdgeCitation;
    baseWeight: number;
    citationKey: string;
  }> = [];
  let skippedUncitedEdges = 0;
  let skippedMalformedEdges = 0;
  for (const raw of source.edges) {
    const result = normalizeEdge(raw);
    if (result.malformed) {
      skippedMalformedEdges += 1;
      if (result.uncited) skippedUncitedEdges += 1;
      continue;
    }
    if (result.uncited || result.edge === undefined) {
      skippedUncitedEdges += 1;
      continue;
    }
    if (seen.has(result.edge.citationKey)) continue;
    seen.add(result.edge.citationKey);
    normalized.push(result.edge);
  }

  // Deterministic edge order before any accumulation or PPR matrix build.
  normalized.sort((a, b) => compareCodeUnits(a.citationKey, b.citationKey));
  const provisional: NormalizedEdge[] = normalized.map((entry) => ({
    citation: entry.citation,
    baseWeight: entry.baseWeight,
    effectiveWeight: 1,
    edgeKey: entry.citationKey,
  }));
  const degree = computeDegrees(provisional);
  const hubSettings = resolveHubSettings(hubOptions);
  const hubOptionsResolved: HubPenaltyOptions = {
    hubDegreeThreshold: hubSettings.threshold,
    hubPenaltyStrength: hubSettings.strength,
  };
  for (const edge of provisional) {
    const fromPenalty = hubDegreePenalty(
      degree.get(edge.citation.from) ?? 0,
      hubOptionsResolved,
    );
    const toPenalty = hubDegreePenalty(
      degree.get(edge.citation.to) ?? 0,
      hubOptionsResolved,
    );
    const trust = EDGE_CLASS_TRUST[edge.citation.edgeClass] ?? EDGE_CLASS_TRUST.weak_cooccurrence;
    edge.effectiveWeight = Math.min(
      1,
      trust * Math.min(fromPenalty, toPenalty) * edge.baseWeight,
    );
  }

  const nodeSet = new Set(liveNodes);
  for (const edge of provisional) {
    nodeSet.add(edge.citation.from);
    nodeSet.add(edge.citation.to);
  }
  const nodeIds = [...nodeSet].sort(compareCodeUnits);
  return {
    source,
    edges: provisional,
    nodeIds,
    nodeSet,
    degree,
    skippedUncitedEdges,
    skippedMalformedEdges,
  };
}

// ---------------------------------------------------------------------------
// Graph starvation guard (OB-14 / Spec 03 §5.3)
// ---------------------------------------------------------------------------

export type GraphStarvationReason = "node_count" | "mention_coverage";

export interface GraphStarvationOptions {
  /** Minimum live graph nodes; default `64`. */
  minGraphNodes?: number;
  /** Minimum mention coverage in `[0, 1]`; default `0.05`. */
  minMentionCoverage?: number;
  /** Explicit mention coverage override. */
  mentionCoverage?: number;
  /** Explicit candidate evidence total override. */
  evidenceCount?: number;
  /** Explicit covered-evidence count override. */
  mentionCoveredEvidenceCount?: number;
}

export interface GraphStarvationAssessment {
  starved: boolean;
  pprSkipped?: "graph_starved";
  starvedReasons: GraphStarvationReason[];
  nodeCount: number;
  mentionCoverage: number;
  minGraphNodes: number;
  minMentionCoverage: number;
}

function resolveMentionCoverage(
  source: EvidenceGraphInput,
  options: GraphStarvationOptions,
): number {
  const explicitCoverage =
    typeof options.mentionCoverage === "number" && Number.isFinite(options.mentionCoverage)
      ? options.mentionCoverage
      : typeof source.mentionCoverage === "number" && Number.isFinite(source.mentionCoverage)
        ? source.mentionCoverage
        : undefined;
  if (explicitCoverage !== undefined) return clamp01(explicitCoverage);

  const evidenceCountRaw = options.evidenceCount ?? source.evidenceCount;
  const evidenceCount =
    typeof evidenceCountRaw === "number" && Number.isFinite(evidenceCountRaw)
      ? Math.max(0, Math.floor(evidenceCountRaw))
      : undefined;
  if (evidenceCount !== undefined) {
    if (evidenceCount === 0) return 0;
    let coveredRaw = options.mentionCoveredEvidenceCount ?? source.mentionCoveredEvidenceCount;
    let covered: number;
    if (typeof coveredRaw === "number" && Number.isFinite(coveredRaw)) {
      covered = Math.max(0, Math.floor(coveredRaw));
    } else {
      const distinct = new Set<string>();
      for (const raw of source.edges) {
        if (raw === null || typeof raw !== "object") continue;
        const evidenceId = normalizeId((raw as unknown as Record<string, unknown>).evidenceId);
        if (evidenceId.length > 0) distinct.add(evidenceId);
      }
      covered = distinct.size;
    }
    return clamp01(covered / evidenceCount);
  }
  // No evidence universe supplied: coverage is unknown, not assumed empty.
  return 1;
}

/**
 * Evaluates the sparse-graph guard before any PPR seed work is paid for.
 * Starved when live nodes `< minGraphNodes` OR mention coverage
 * `< minMentionCoverage` (strict inequalities, per Spec 03 §5.3).
 */
export function assessGraphStarvation(
  graphSource: EvidenceGraphSource,
  options: GraphStarvationOptions = {},
): GraphStarvationAssessment {
  const source = resolveGraphSource(graphSource);
  const nodeCount = liveNodeIds(source).length;
  const mentionCoverage = resolveMentionCoverage(source, options);
  const minGraphNodes = clampInt(
    options.minGraphNodes,
    0,
    1_000_000,
    DEFAULT_MIN_GRAPH_NODES,
  );
  const minMentionCoverage = clamp01(options.minMentionCoverage, DEFAULT_MIN_MENTION_COVERAGE);
  const starvedReasons: GraphStarvationReason[] = [];
  if (nodeCount < minGraphNodes) starvedReasons.push("node_count");
  if (mentionCoverage < minMentionCoverage) starvedReasons.push("mention_coverage");
  const starved = starvedReasons.length > 0;
  const assessment: GraphStarvationAssessment = {
    starved,
    starvedReasons,
    nodeCount,
    mentionCoverage,
    minGraphNodes,
    minMentionCoverage,
  };
  if (starved) assessment.pprSkipped = "graph_starved";
  return assessment;
}

// ---------------------------------------------------------------------------
// Bounded OB-14 PPR
// ---------------------------------------------------------------------------

export type EvidencePprSeeds =
  | ReadonlyMap<string, number>
  | Readonly<Record<string, number>>
  | string
  | readonly string[];

export interface EvidencePprOptions extends HubPenaltyOptions, GraphStarvationOptions {
  /** Explicit damping; default `0.5` (OB-14), configurable for ablations. */
  damping?: number;
  /** Convergence tolerance; default `1e-6`. */
  tolerance?: number;
  /** Iteration cap; default `30`. */
  maxIterations?: number;
}

export interface Ob14PprSettings {
  damping: number;
  tolerance: number;
  maxIterations: number;
}

/** Resolves and clamps the explicit OB-14 PPR controls. */
export function resolveOb14PprSettings(options: EvidencePprOptions = {}): Ob14PprSettings {
  const damping = clampNumber(options.damping, 0, 0.999999, OB14_PPR_DAMPING);
  const tolerance = clampNumber(options.tolerance, 0, 1_000_000, OB14_PPR_TOLERANCE);
  const maxIterations = clampInt(options.maxIterations, 0, 1_000, OB14_PPR_MAX_ITERATIONS);
  return { damping, tolerance, maxIterations };
}

export interface EvidencePprResult {
  /** Scores in deterministic ranked order (ties break by node id ascending). */
  scores: Map<string, number>;
  ranked: Array<{ id: string; score: number }>;
  iterations: number;
  converged: boolean;
  damping: number;
  tolerance: number;
  maxIterations: number;
  nodeCount: number;
  mentionCoverage: number;
  graphStarved: boolean;
  pprSkipped?: "graph_starved";
  starvedReasons: GraphStarvationReason[];
  /** PPR is relevance only — it never grants authority from inference alone. */
  grantsAuthority: false;
  tieBreak: "node_id_asc";
}

function normalizePprSeeds(seeds: EvidencePprSeeds): Map<string, number> {
  const entries: Array<[string, number]> = [];
  const add = (idRaw: unknown, weightRaw: unknown): void => {
    const id = normalizeId(idRaw);
    if (id.length === 0) return;
    if (typeof weightRaw !== "number" || !Number.isFinite(weightRaw) || weightRaw <= 0) return;
    entries.push([id, weightRaw]);
  };
  if (typeof seeds === "string") {
    add(seeds, 1);
  } else if (Array.isArray(seeds)) {
    for (const id of seeds) add(id, 1);
  } else if (seeds instanceof Map) {
    for (const [id, weight] of seeds.entries()) add(id, weight);
  } else if (seeds !== null && typeof seeds === "object") {
    for (const [id, weight] of Object.entries(seeds as Record<string, number>)) {
      add(id, weight);
    }
  }
  entries.sort((a, b) => compareCodeUnits(a[0], b[0]));
  const normalized = new Map<string, number>();
  for (const [id, weight] of entries) {
    normalized.set(id, (normalized.get(id) ?? 0) + weight);
  }
  return normalized;
}

function starvedPprResult(
  assessment: GraphStarvationAssessment,
  settings: Ob14PprSettings,
): EvidencePprResult {
  return {
    scores: new Map<string, number>(),
    ranked: [],
    iterations: 0,
    converged: true,
    damping: settings.damping,
    tolerance: settings.tolerance,
    maxIterations: settings.maxIterations,
    nodeCount: assessment.nodeCount,
    mentionCoverage: assessment.mentionCoverage,
    graphStarved: true,
    pprSkipped: "graph_starved",
    starvedReasons: [...assessment.starvedReasons],
    grantsAuthority: GRAPH_INFERENCE_GRANTS_AUTHORITY,
    tieBreak: "node_id_asc",
  };
}

function computePprFromNormalized(
  graph: NormalizedGraph,
  assessment: GraphStarvationAssessment,
  seeds: EvidencePprSeeds,
  settings: Ob14PprSettings,
): EvidencePprResult {
  if (assessment.starved) return starvedPprResult(assessment, settings);

  const pprNodeSet = new Set(graph.nodeIds);
  // Only seed computation happens here: a starved graph already returned.
  const normalizedSeeds = normalizePprSeeds(seeds);
  const filteredSeeds: Record<string, number> = {};
  let hasSeed = false;
  for (const [id, weight] of normalizedSeeds) {
    if (!pprNodeSet.has(id)) continue;
    filteredSeeds[id] = weight;
    hasSeed = true;
  }

  if (!hasSeed) {
    const ranked = graph.nodeIds.map((id) => ({ id, score: 0 }));
    const scores = new Map<string, number>();
    for (const entry of ranked) scores.set(entry.id, entry.score);
    return {
      scores,
      ranked,
      iterations: 0,
      converged: true,
      damping: settings.damping,
      tolerance: settings.tolerance,
      maxIterations: settings.maxIterations,
      nodeCount: assessment.nodeCount,
      mentionCoverage: assessment.mentionCoverage,
      graphStarved: false,
      starvedReasons: [],
      grantsAuthority: GRAPH_INFERENCE_GRANTS_AUTHORITY,
      tieBreak: "node_id_asc",
    };
  }

  const nodes: PprGraphNode[] = graph.nodeIds.map((id) => ({ id }));
  const edges: PprGraphEdge[] = graph.edges.map((edge) => ({
    source: edge.citation.from,
    target: edge.citation.to,
    weight: edge.effectiveWeight,
  }));
  const ppr = personalizedPageRank(nodes, edges, filteredSeeds, {
    damping: settings.damping,
    tolerance: settings.tolerance,
    maxIterations: settings.maxIterations,
  });
  const ranked = [...ppr.scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || compareCodeUnits(a.id, b.id));
  const scores = new Map<string, number>();
  for (const entry of ranked) scores.set(entry.id, entry.score);
  return {
    scores,
    ranked,
    iterations: ppr.iterations,
    converged: ppr.converged,
    damping: settings.damping,
    tolerance: settings.tolerance,
    maxIterations: settings.maxIterations,
    nodeCount: assessment.nodeCount,
    mentionCoverage: assessment.mentionCoverage,
    graphStarved: false,
    starvedReasons: [],
    grantsAuthority: GRAPH_INFERENCE_GRANTS_AUTHORITY,
    tieBreak: "node_id_asc",
  };
}

/**
 * Bounded, deterministic OB-14 Personalized PageRank over the cited evidence
 * graph. Returns `pprSkipped: "graph_starved"` with zero iterations and no
 * seed normalization when the graph fails the sparse-graph guard.
 */
export function computeBoundedEvidencePpr(
  graphSource: EvidenceGraphSource,
  seeds: EvidencePprSeeds,
  options: EvidencePprOptions = {},
): EvidencePprResult {
  const source = resolveGraphSource(graphSource);
  const assessment = assessGraphStarvation(source, options);
  const settings = resolveOb14PprSettings(options);
  if (assessment.starved) return starvedPprResult(assessment, settings);
  const graph = normalizeGraph(source, options);
  return computePprFromNormalized(graph, assessment, seeds, settings);
}

// ---------------------------------------------------------------------------
// Evidence paths
// ---------------------------------------------------------------------------

export interface EvidencePath {
  /** Ordered node chain; `edges.length === nodes.length - 1`. */
  nodes: string[];
  /** Ordered supporting edges; every edge carries the full citation tuple. */
  edges: EvidenceEdgeCitation[];
  hops: number;
  /** Product of edge-class trust, hub penalty and base weight along the path. */
  supportScore: number;
  minEdgeWeight: number;
  weakestEdgeClass: EvidenceEdgeClass | null;
  /** Ordered evidence ids of {@link edges}. */
  evidenceIds: string[];
  /** True only when a cited explicit decision binding is present. */
  grantsAuthority: boolean;
  authorityBasis: "explicit_decision_binding" | "none";
  authorityEvidenceIds: string[];
}

export interface BoundedEvidencePathOptions extends EvidencePprOptions {
  from: string | readonly string[];
  to: string | readonly string[];
  /** Hop cap, clamped to `1..4`; default `4`. */
  maxHops?: number;
  /** Per-node outgoing edge cap; default `8`. */
  maxFanout?: number;
  /** Returned path cap per list; default `8`. */
  maxPaths?: number;
  /** Relative wall-clock budget in milliseconds; default `50`. */
  deadlineMs?: number;
  /** Absolute deadline in {@link now}'s time domain (also honored). */
  deadlineAt?: number;
  /** Injectable monotonic clock for deterministic deadline tests. */
  now?: () => number;
  /** Traversal direction; default `"directed"`. */
  direction?: "directed" | "undirected";
  /** Allow `weak_cooccurrence` edges in candidate paths; default `true`. */
  includeWeakCooccurrence?: boolean;
  /** Discard paths below `bestSupport * minRelativeSupport`; default `0.05`. */
  minRelativeSupport?: number;
  /** Hard safety cap on explored path states; default `20_000`. */
  maxStates?: number;
  /** Optional PPR reset seeds; defaults to {@link from}. */
  pprSeeds?: EvidencePprSeeds;
}

export interface BoundedEvidencePathStats {
  nodeCount: number;
  mentionCoverage: number;
  nodesVisited: number;
  edgesExamined: number;
  statesExplored: number;
  pathsConsidered: number;
  pathsReturned: number;
  fanoutPrunedEdges: number;
  skippedUncitedEdges: number;
  skippedMalformedEdges: number;
  maxHopsApplied: number;
  maxFanoutApplied: number;
  maxPathsApplied: number;
  truncated: boolean;
  deadlineExceeded: boolean;
  elapsedMs: number;
  graphStarved: boolean;
  starvedReasons: GraphStarvationReason[];
}

export interface BoundedEvidencePathsResult {
  /** Deterministically shortest credible path (min hops, then support/id). */
  shortestPath: EvidencePath | null;
  /** Shortest credible paths, capped at `maxPaths`. */
  shortestPaths: EvidencePath[];
  /** Highest-support credible paths, capped at `maxPaths`. */
  highestSupportPaths: EvidencePath[];
  /** Alias of {@link highestSupportPaths} in support order. */
  paths: EvidencePath[];
  ppr: EvidencePprResult;
  pprSkipped?: "graph_starved";
  graphStarved: boolean;
  damping: number;
  tolerance: number;
  maxIterations: number;
  stats: BoundedEvidencePathStats;
}

interface TraversalEdge {
  edge: NormalizedEdge;
  nextNode: string;
  orderWeight: number;
}

interface PathState {
  nodes: string[];
  edges: EvidenceEdgeCitation[];
  edgeKeys: string[];
  visited: Set<string>;
  nodePathKey: string;
  edgePathKey: string;
  hops: number;
  support: number;
  minEdgeWeight: number;
  weakestEdgeClass: EvidenceEdgeClass | null;
}

function weakestClass(
  current: EvidenceEdgeClass | null,
  next: EvidenceEdgeClass,
): EvidenceEdgeClass {
  if (current === null) return next;
  return EDGE_CLASS_TRUST[next] < EDGE_CLASS_TRUST[current] ? next : current;
}

function buildTraversalAdjacency(
  graph: NormalizedGraph,
  direction: "directed" | "undirected",
  orderWeight: (edge: NormalizedEdge, nextNode: string) => number,
): Map<string, TraversalEdge[]> {
  const adjacency = new Map<string, TraversalEdge[]>();
  const push = (node: string, entry: TraversalEdge): void => {
    const list = adjacency.get(node);
    if (list === undefined) adjacency.set(node, [entry]);
    else list.push(entry);
  };
  for (const edge of graph.edges) {
    push(edge.citation.from, {
      edge,
      nextNode: edge.citation.to,
      orderWeight: orderWeight(edge, edge.citation.to),
    });
    if (direction === "undirected" && edge.citation.to !== edge.citation.from) {
      push(edge.citation.to, {
        edge,
        nextNode: edge.citation.from,
        orderWeight: orderWeight(edge, edge.citation.from),
      });
    }
  }
  for (const list of adjacency.values()) {
    list.sort(
      (a, b) =>
        b.orderWeight - a.orderWeight ||
        compareCodeUnits(a.edge.edgeKey, b.edge.edgeKey) ||
        compareCodeUnits(a.nextNode, b.nextNode),
    );
  }
  return adjacency;
}

/**
 * Picks at most `maxFanout` traversable edges for one state, skipping edges
 * back into already-visited nodes before applying the cap. This keeps an
 * undirected reverse edge from consuming a fanout slot and stalling a chain.
 */
function selectTraversalEdges(
  fullList: readonly TraversalEdge[],
  maxFanout: number,
  visited: ReadonlySet<string>,
  includeWeak: boolean,
): { selected: TraversalEdge[]; pruned: boolean } {
  const selected: TraversalEdge[] = [];
  for (const traversal of fullList) {
    if (!includeWeak && traversal.edge.citation.edgeClass === "weak_cooccurrence") {
      continue;
    }
    if (visited.has(traversal.nextNode)) continue;
    if (selected.length >= maxFanout) return { selected, pruned: true };
    selected.push(traversal);
  }
  return { selected, pruned: false };
}

function normalizeIdList(value: string | readonly string[]): string[] {
  const ids = typeof value === "string" ? [value] : [...value];
  const unique = new Set<string>();
  for (const id of ids) {
    const normalized = normalizeId(id);
    if (normalized.length > 0) unique.add(normalized);
  }
  return [...unique].sort(compareCodeUnits);
}

function buildEvidencePath(state: PathState): EvidencePath {
  const authorityEvidenceIds: string[] = [];
  const seenAuthority = new Set<string>();
  for (const edge of state.edges) {
    if (edge.edgeClass !== "explicit_decision_binding") continue;
    if (seenAuthority.has(edge.evidenceId)) continue;
    seenAuthority.add(edge.evidenceId);
    authorityEvidenceIds.push(edge.evidenceId);
  }
  return {
    nodes: [...state.nodes],
    edges: [...state.edges],
    hops: state.hops,
    supportScore: roundScore(state.support),
    minEdgeWeight: roundScore(state.minEdgeWeight),
    weakestEdgeClass: state.weakestEdgeClass,
    evidenceIds: state.edges.map((edge) => edge.evidenceId),
    grantsAuthority: authorityEvidenceIds.length > 0,
    authorityBasis:
      authorityEvidenceIds.length > 0 ? "explicit_decision_binding" : "none",
    authorityEvidenceIds,
  };
}

function comparePathRank(a: PathState, b: PathState): number {
  return (
    b.support - a.support ||
    a.hops - b.hops ||
    compareCodeUnits(a.nodePathKey, b.nodePathKey) ||
    compareCodeUnits(a.edgePathKey, b.edgePathKey)
  );
}

function compareShortestRank(a: PathState, b: PathState): number {
  return (
    a.hops - b.hops ||
    b.support - a.support ||
    compareCodeUnits(a.nodePathKey, b.nodePathKey) ||
    compareCodeUnits(a.edgePathKey, b.edgePathKey)
  );
}

/**
 * Bounded edge-citing proof path discovery.
 *
 * Enumerates simple paths from any `from` node to any `to` node up to
 * `maxHops <= 4` under `maxFanout`, `maxPaths`, `maxStates` and the deadline.
 * Paths whose support falls below `minRelativeSupport` of the best path are
 * discarded, so a popular unrelated hub cannot displace a true typed chain.
 */
export function findBoundedEvidencePaths(
  graphSource: EvidenceGraphSource,
  options: BoundedEvidencePathOptions,
): BoundedEvidencePathsResult {
  const source = resolveGraphSource(graphSource);
  const maxHops = clampInt(options.maxHops, 1, MAX_EVIDENCE_PATH_HOPS, MAX_EVIDENCE_PATH_HOPS);
  const maxFanout = clampInt(options.maxFanout, 1, 64, DEFAULT_MAX_FANOUT);
  const maxPaths = clampInt(options.maxPaths, 1, 64, DEFAULT_MAX_PATHS);
  const maxStates = clampInt(options.maxStates, 1, 100_000, 20_000);
  const minRelativeSupport = clamp01(options.minRelativeSupport, DEFAULT_MIN_RELATIVE_SUPPORT);
  const direction = options.direction === "undirected" ? "undirected" : "directed";
  const includeWeak = options.includeWeakCooccurrence !== false;
  const now = typeof options.now === "function" ? options.now : defaultNow;
  const { startedAt, deadline } = resolveDeadline(options, now);

  const assessment = assessGraphStarvation(source, options);
  const settings = resolveOb14PprSettings(options);
  const graph = normalizeGraph(source, options);
  const ppr = computePprFromNormalized(
    graph,
    assessment,
    options.pprSeeds ?? options.from,
    settings,
  );

  const fromNodes = normalizeIdList(options.from);
  const toNodes = normalizeIdList(options.to);
  const targetSet = new Set(toNodes);
  const adjacency = buildTraversalAdjacency(
    graph,
    direction,
    (edge) => edge.effectiveWeight,
  );

  const visitedNodes = new Set<string>();
  const candidateMap = new Map<string, PathState>();
  const queue: PathState[] = [];
  let head = 0;
  let edgesExamined = 0;
  let statesExplored = 0;
  let fanoutPrunedEdges = 0;
  let deadlineExceeded = false;
  let maxStatesReached = false;

  for (const from of fromNodes) {
    if (!graph.nodeSet.has(from)) continue;
    const initial: PathState = {
      nodes: [from],
      edges: [],
      edgeKeys: [],
      visited: new Set([from]),
      nodePathKey: from,
      edgePathKey: "",
      hops: 0,
      support: 1,
      minEdgeWeight: 1,
      weakestEdgeClass: null,
    };
    visitedNodes.add(from);
    if (targetSet.has(from)) {
      const signature = `${initial.nodePathKey}\u0002${initial.edgePathKey}`;
      candidateMap.set(signature, initial);
    }
    if (maxHops > 0) queue.push(initial);
  }

  let stopped = false;
  while (head < queue.length && !stopped) {
    const state = queue[head] as PathState;
    head += 1;
    if (state.hops >= maxHops) continue;
    if (pastDeadline(deadline, now)) {
      deadlineExceeded = true;
      break;
    }
    const current = state.nodes[state.nodes.length - 1] as string;
    const fullList = adjacency.get(current) ?? [];
    const selection = selectTraversalEdges(
      fullList,
      maxFanout,
      state.visited,
      includeWeak,
    );
    if (selection.pruned) fanoutPrunedEdges += 1;
    for (const traversal of selection.selected) {
      if (pastDeadline(deadline, now)) {
        deadlineExceeded = true;
        stopped = true;
        break;
      }
      const edge = traversal.edge;
      edgesExamined += 1;
      const nextNode = traversal.nextNode;
      if (statesExplored >= maxStates) {
        maxStatesReached = true;
        stopped = true;
        break;
      }

      const nextNodes = [...state.nodes, nextNode];
      const nextEdges = [...state.edges, edge.citation];
      const nextEdgeKeys = [...state.edgeKeys, edge.edgeKey];
      const nextVisited = new Set(state.visited);
      nextVisited.add(nextNode);
      const nextSupport = state.support * edge.effectiveWeight;
      const nextState: PathState = {
        nodes: nextNodes,
        edges: nextEdges,
        edgeKeys: nextEdgeKeys,
        visited: nextVisited,
        nodePathKey: nextNodes.join("\u0000"),
        edgePathKey: nextEdgeKeys.join("\u0001"),
        hops: state.hops + 1,
        support: nextSupport,
        minEdgeWeight: Math.min(state.minEdgeWeight, edge.effectiveWeight),
        weakestEdgeClass: weakestClass(state.weakestEdgeClass, edge.citation.edgeClass),
      };
      statesExplored += 1;
      visitedNodes.add(nextNode);
      if (targetSet.has(nextNode)) {
        const signature = `${nextState.nodePathKey}\u0002${nextState.edgePathKey}`;
        if (!candidateMap.has(signature)) candidateMap.set(signature, nextState);
      }
      if (nextState.hops < maxHops) queue.push(nextState);
    }
  }

  const allCandidates = [...candidateMap.values()];
  const ranked = allCandidates.sort(comparePathRank);
  const bestSupport = ranked[0]?.support ?? 0;
  const cutoff = bestSupport * minRelativeSupport;
  const credible = ranked.filter((candidate) => candidate.support >= cutoff);

  const supportOrdered = [...credible].sort(comparePathRank);
  const supportSelected = supportOrdered.slice(0, maxPaths).map(buildEvidencePath);
  const shortestOrdered = [...credible].sort(compareShortestRank);
  const shortestSelected = shortestOrdered.slice(0, maxPaths).map(buildEvidencePath);
  const shortestPath = shortestSelected[0] ?? null;

  const elapsedMs = roundScore(Math.max(0, now() - startedAt));
  const truncated =
    maxStatesReached ||
    deadlineExceeded ||
    fanoutPrunedEdges > 0 ||
    supportOrdered.length > supportSelected.length;
  const stats: BoundedEvidencePathStats = {
    nodeCount: assessment.nodeCount,
    mentionCoverage: assessment.mentionCoverage,
    nodesVisited: visitedNodes.size,
    edgesExamined,
    statesExplored,
    pathsConsidered: allCandidates.length,
    pathsReturned: supportSelected.length,
    fanoutPrunedEdges,
    skippedUncitedEdges: graph.skippedUncitedEdges,
    skippedMalformedEdges: graph.skippedMalformedEdges,
    maxHopsApplied: maxHops,
    maxFanoutApplied: maxFanout,
    maxPathsApplied: maxPaths,
    truncated,
    deadlineExceeded,
    elapsedMs,
    graphStarved: assessment.starved,
    starvedReasons: [...assessment.starvedReasons],
  };

  return {
    shortestPath,
    shortestPaths: shortestSelected,
    highestSupportPaths: supportSelected,
    paths: supportSelected,
    ppr,
    ...(ppr.pprSkipped === undefined ? {} : { pprSkipped: ppr.pprSkipped }),
    graphStarved: assessment.starved,
    damping: settings.damping,
    tolerance: settings.tolerance,
    maxIterations: settings.maxIterations,
    stats,
  };
}

// ---------------------------------------------------------------------------
// Query-guided multi-hop bridge expansion
// ---------------------------------------------------------------------------

export interface ExpandMultiHopEvidenceSeedsOptions extends EvidencePprOptions {
  /** Hop cap, clamped to `1..4`; default `4`. */
  maxHops?: number;
  /** Per-node outgoing edge cap; default `8`. */
  maxFanout?: number;
  /** Frontier beam cap per hop; default `16`. */
  maxSeeds?: number;
  /** Returned detailed path cap; default `32`. */
  maxPaths?: number;
  /** Recovered evidence id cap; default `64`. */
  maxEvidenceIds?: number;
  /** Relative wall-clock budget in milliseconds; default `50`. */
  deadlineMs?: number;
  /** Absolute deadline in the injected clock's time domain. */
  deadlineAt?: number;
  /** Injectable monotonic clock for deterministic deadline tests. */
  now?: () => number;
  /** Traversal direction; default `"undirected"` for bridge discovery. */
  direction?: "directed" | "undirected";
  /** Allow weak co-occurrence edges as a low-trust bridge; default `true`. */
  includeWeakCooccurrence?: boolean;
  /** Hard safety cap on explored states; default `20_000`. */
  maxStates?: number;
  /** Optional seed weights for the PPR reset distribution. */
  seedScores?: EvidencePprSeeds;
  /**
   * Optional original query. Used only to annotate each recovered passage with
   * whether its cited quote shares a lexical token with the query; it never
   * filters a structurally recovered bridge.
   */
  query?: string;
}

export interface ExpandedBridgePath extends EvidencePath {
  seedId: string;
  terminalEvidenceId: string;
  /** True when the terminal evidence id was not itself a seed evidence id. */
  hidden: boolean;
  /** Normalized PPR relevance of the terminal node (`0` when starved). */
  relevanceScore: number;
  /** False when the query shares no token with the edge quote. */
  lexicalOverlap?: boolean;
}

export interface BridgeExpansionStats {
  nodeCount: number;
  mentionCoverage: number;
  nodesVisited: number;
  edgesExamined: number;
  statesExplored: number;
  pathsConsidered: number;
  pathsReturned: number;
  evidenceIdsRecovered: number;
  fanoutPrunedEdges: number;
  beamPrunedStates: number;
  skippedUncitedEdges: number;
  skippedMalformedEdges: number;
  maxHopsApplied: number;
  maxFanoutApplied: number;
  maxSeedsApplied: number;
  maxPathsApplied: number;
  truncated: boolean;
  deadlineExceeded: boolean;
  elapsedMs: number;
  graphStarved: boolean;
  starvedReasons: GraphStarvationReason[];
}

export interface ExpandMultiHopEvidenceSeedsResult {
  /** All recovered evidence ids (intermediate + terminal), ranked. */
  evidenceIds: string[];
  /** Recovered evidence ids first encountered before the deepest hop. */
  intermediateEvidenceIds: string[];
  /** Recovered evidence ids at the deepest reached hop. */
  terminalEvidenceIds: string[];
  /** Recovered evidence ids grouped by hop depth (1..maxHopObserved). */
  byHop: Array<{ hop: number; evidenceIds: string[] }>;
  /** Ordered path details; each edge carries the full citation tuple. */
  paths: ExpandedBridgePath[];
  visitedNodes: string[];
  ppr: EvidencePprResult;
  pprSkipped?: "graph_starved";
  graphStarved: boolean;
  damping: number;
  tolerance: number;
  maxIterations: number;
  /** True when at least one recovered path contains a cited explicit binding. */
  grantsAuthority: boolean;
  authorityEvidenceIds: string[];
  stats: BridgeExpansionStats;
}

const QUERY_STOPWORDS: ReadonlySet<string> = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "what",
  "when",
  "where",
  "which",
  "who",
  "how",
  "why",
  "into",
  "over",
  "under",
  "about",
  "does",
  "did",
  "was",
  "were",
  "are",
  "is",
  "of",
  "to",
  "in",
  "on",
  "at",
  "by",
  "or",
  "not",
]);

function lexicalTokens(text: string): string[] {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

function queryLexicalOverlap(
  query: string | undefined,
  quote: string,
): boolean | undefined {
  if (typeof query !== "string" || query.trim().length === 0) return undefined;
  const allQueryTokens = lexicalTokens(query).filter((token) => token.length >= 3);
  const filtered = allQueryTokens.filter((token) => !QUERY_STOPWORDS.has(token));
  const queryTokens = filtered.length > 0 ? filtered : allQueryTokens;
  if (queryTokens.length === 0) return false;
  const quoteTokens = new Set(lexicalTokens(quote));
  for (const token of queryTokens) {
    if (quoteTokens.has(token)) return true;
  }
  return false;
}

interface ExpansionSeed {
  seedId: string;
  node: string;
  weight: number;
}

interface ExpansionState {
  seedId: string;
  nodes: string[];
  edges: EvidenceEdgeCitation[];
  edgeKeys: string[];
  visited: Set<string>;
  nodePathKey: string;
  edgePathKey: string;
  hops: number;
  support: number;
  minEdgeWeight: number;
  weakestEdgeClass: EvidenceEdgeClass | null;
  priority: number;
  relevanceScore: number;
}

function buildExpandedPath(
  state: ExpansionState,
  terminalEvidenceId: string,
  hidden: boolean,
  query: string | undefined,
): ExpandedBridgePath {
  const base = buildEvidencePath(state);
  const terminalEdge = state.edges[state.edges.length - 1];
  const overlap =
    terminalEdge === undefined ? undefined : queryLexicalOverlap(query, terminalEdge.quote);
  const expanded: ExpandedBridgePath = {
    ...base,
    seedId: state.seedId,
    terminalEvidenceId,
    hidden,
    relevanceScore: roundScore(state.relevanceScore),
  };
  if (overlap !== undefined) expanded.lexicalOverlap = overlap;
  return expanded;
}

/**
 * Walks typed/bridge edges up to four hops from lexical/dense/mention seeds to
 * recover hidden bridge passages with zero direct lexical overlap. PPR relevance
 * guides frontier ordering when the graph is healthy; when the graph is starved
 * the walk still proceeds structurally with `pprSkipped: "graph_starved"`.
 */
export function expandMultiHopEvidenceSeeds(
  graphSource: EvidenceGraphSource,
  seedIds: string | readonly string[],
  options: ExpandMultiHopEvidenceSeedsOptions = {},
): ExpandMultiHopEvidenceSeedsResult {
  const source = resolveGraphSource(graphSource);
  const maxHops = clampInt(options.maxHops, 1, MAX_EVIDENCE_PATH_HOPS, MAX_EVIDENCE_PATH_HOPS);
  const maxFanout = clampInt(options.maxFanout, 1, 64, DEFAULT_MAX_FANOUT);
  const maxSeeds = clampInt(options.maxSeeds, 1, 64, 16);
  const maxPaths = clampInt(options.maxPaths, 1, 256, 32);
  const maxEvidenceIds = clampInt(options.maxEvidenceIds, 1, 512, 64);
  const maxStates = clampInt(options.maxStates, 1, 100_000, 20_000);
  const direction = options.direction === "directed" ? "directed" : "undirected";
  const includeWeak = options.includeWeakCooccurrence !== false;
  const now = typeof options.now === "function" ? options.now : defaultNow;
  const { startedAt, deadline } = resolveDeadline(options, now);

  const assessment = assessGraphStarvation(source, options);
  const settings = resolveOb14PprSettings(options);
  const graph = normalizeGraph(source, options);

  const seedList = normalizeIdList(seedIds);
  const evidenceIndex = new Map<string, NormalizedEdge[]>();
  for (const edge of graph.edges) {
    const list = evidenceIndex.get(edge.citation.evidenceId);
    if (list === undefined) evidenceIndex.set(edge.citation.evidenceId, [edge]);
    else list.push(edge);
  }
  const initialEvidenceIds = new Set<string>();
  for (const seed of seedList) {
    if (evidenceIndex.has(seed)) initialEvidenceIds.add(seed);
  }

  const resolvedSeeds: ExpansionSeed[] = [];
  const seenSeedNode = new Set<string>();
  for (const seedId of seedList) {
    if (graph.nodeSet.has(seedId) && !seenSeedNode.has(seedId)) {
      seenSeedNode.add(seedId);
      resolvedSeeds.push({ seedId, node: seedId, weight: 1 });
    }
    const evidenceEdges = evidenceIndex.get(seedId);
    if (evidenceEdges !== undefined) {
      for (const edge of evidenceEdges) {
        for (const endpoint of [edge.citation.from, edge.citation.to]) {
          const key = `${seedId}\u0000${endpoint}`;
          if (seenSeedNode.has(key)) continue;
          seenSeedNode.add(key);
          resolvedSeeds.push({ seedId, node: endpoint, weight: 1 });
        }
      }
    }
  }
  resolvedSeeds.sort(
    (a, b) =>
      compareCodeUnits(a.seedId, b.seedId) || compareCodeUnits(a.node, b.node),
  );

  const seedWeights = new Map<string, number>();
  if (options.seedScores !== undefined) {
    const explicit = normalizePprSeeds(options.seedScores);
    for (const seed of resolvedSeeds) {
      const weight =
        explicit.get(seed.seedId) ?? explicit.get(seed.node) ?? seed.weight;
      seedWeights.set(seed.node, Math.max(seedWeights.get(seed.node) ?? 0, weight));
    }
  } else {
    for (const seed of resolvedSeeds) {
      seedWeights.set(seed.node, Math.max(seedWeights.get(seed.node) ?? 0, seed.weight));
    }
  }

  const ppr = computePprFromNormalized(
    graph,
    assessment,
    options.seedScores !== undefined ? options.seedScores : seedWeights,
    settings,
  );
  const pprGuidance = !ppr.graphStarved && ppr.ranked.length > 0;
  const topPpr = pprGuidance ? ppr.ranked[0]?.score ?? 0 : 0;
  const pprScore = (node: string): number => {
    if (!pprGuidance || topPpr <= 0) return 0;
    return clamp01((ppr.scores.get(node) ?? 0) / topPpr);
  };
  const relevanceFactor = (node: string): number => {
    if (!pprGuidance) return 1;
    return 0.5 + 0.5 * pprScore(node);
  };

  const adjacency = buildTraversalAdjacency(
    graph,
    direction,
    (edge, nextNode) => edge.effectiveWeight * relevanceFactor(nextNode),
  );

  const visitedNodes = new Set<string>();
  const candidateMap = new Map<string, ExpansionState>();
  const candidateEvidence = new Map<string, string>();
  let frontier: ExpansionState[] = [];
  for (const seed of resolvedSeeds) {
    visitedNodes.add(seed.node);
    const priority = relevanceFactor(seed.node);
    frontier.push({
      seedId: seed.seedId,
      nodes: [seed.node],
      edges: [],
      edgeKeys: [],
      visited: new Set([seed.node]),
      nodePathKey: seed.node,
      edgePathKey: "",
      hops: 0,
      support: 1,
      minEdgeWeight: 1,
      weakestEdgeClass: null,
      priority,
      relevanceScore: pprScore(seed.node),
    });
  }

  let edgesExamined = 0;
  let statesExplored = 0;
  let fanoutPrunedEdges = 0;
  let beamPrunedStates = 0;
  let deadlineExceeded = false;
  let maxStatesReached = false;

  let layer = 0;
  let stopped = false;
  while (frontier.length > 0 && layer < maxHops && !stopped) {
    layer += 1;
    frontier.sort(
      (a, b) =>
        b.priority - a.priority ||
        b.support - a.support ||
        compareCodeUnits(a.seedId, b.seedId) ||
        compareCodeUnits(a.nodePathKey, b.nodePathKey) ||
        compareCodeUnits(a.edgePathKey, b.edgePathKey),
    );
    if (frontier.length > maxSeeds) {
      beamPrunedStates += frontier.length - maxSeeds;
      frontier = frontier.slice(0, maxSeeds);
    }
    const nextFrontier: ExpansionState[] = [];
    for (const state of frontier) {
      if (pastDeadline(deadline, now)) {
        deadlineExceeded = true;
        stopped = true;
        break;
      }
      const current = state.nodes[state.nodes.length - 1] as string;
      const fullList = adjacency.get(current) ?? [];
      const selection = selectTraversalEdges(
        fullList,
        maxFanout,
        state.visited,
        includeWeak,
      );
      if (selection.pruned) fanoutPrunedEdges += 1;
      for (const traversal of selection.selected) {
        if (pastDeadline(deadline, now)) {
          deadlineExceeded = true;
          stopped = true;
          break;
        }
        const edge = traversal.edge;
        edgesExamined += 1;
        const nextNode = traversal.nextNode;
        if (statesExplored >= maxStates) {
          maxStatesReached = true;
          stopped = true;
          break;
        }
        const nextNodes = [...state.nodes, nextNode];
        const nextEdges = [...state.edges, edge.citation];
        const nextEdgeKeys = [...state.edgeKeys, edge.edgeKey];
        const nextVisited = new Set(state.visited);
        nextVisited.add(nextNode);
        const nextSupport = state.support * edge.effectiveWeight;
        const nextRelevance = pprScore(nextNode);
        const nextState: ExpansionState = {
          seedId: state.seedId,
          nodes: nextNodes,
          edges: nextEdges,
          edgeKeys: nextEdgeKeys,
          visited: nextVisited,
          nodePathKey: nextNodes.join("\u0000"),
          edgePathKey: nextEdgeKeys.join("\u0001"),
          hops: state.hops + 1,
          support: nextSupport,
          minEdgeWeight: Math.min(state.minEdgeWeight, edge.effectiveWeight),
          weakestEdgeClass: weakestClass(state.weakestEdgeClass, edge.citation.edgeClass),
          priority: nextSupport * relevanceFactor(nextNode),
          relevanceScore: nextRelevance,
        };
        statesExplored += 1;
        visitedNodes.add(nextNode);
        const signature = `${nextState.nodePathKey}\u0002${nextState.edgePathKey}`;
        if (!candidateMap.has(signature)) {
          candidateMap.set(signature, nextState);
          candidateEvidence.set(signature, edge.citation.evidenceId);
        }
        if (nextState.hops < maxHops) nextFrontier.push(nextState);
      }
      if (stopped) break;
    }
    frontier = nextFrontier;
  }

  const candidates = [...candidateMap.entries()].map(([signature, state]) => ({
    signature,
    state,
    terminalEvidenceId: candidateEvidence.get(signature) as string,
  }));
  candidates.sort(
    (a, b) =>
      b.state.support - a.state.support ||
      a.state.hops - b.state.hops ||
      b.state.relevanceScore - a.state.relevanceScore ||
      compareCodeUnits(a.state.nodePathKey, b.state.nodePathKey) ||
      compareCodeUnits(a.state.edgePathKey, b.state.edgePathKey),
  );

  const evidenceIds: string[] = [];
  const bestHopByEvidence = new Map<string, number>();
  const seenEvidence = new Set<string>();
  for (const candidate of candidates) {
    const evidenceId = candidate.terminalEvidenceId;
    if (seenEvidence.has(evidenceId)) continue;
    if (evidenceIds.length >= maxEvidenceIds) break;
    seenEvidence.add(evidenceId);
    evidenceIds.push(evidenceId);
    bestHopByEvidence.set(evidenceId, candidate.state.hops);
  }
  let maxHopObserved = 0;
  for (const hop of bestHopByEvidence.values()) {
    if (hop > maxHopObserved) maxHopObserved = hop;
  }
  const intermediateEvidenceIds = evidenceIds.filter(
    (id) => (bestHopByEvidence.get(id) ?? 0) < maxHopObserved,
  );
  const terminalEvidenceIds = evidenceIds.filter(
    (id) => (bestHopByEvidence.get(id) ?? 0) === maxHopObserved,
  );
  const byHop: Array<{ hop: number; evidenceIds: string[] }> = [];
  for (let hop = 1; hop <= maxHopObserved; hop += 1) {
    const ids = evidenceIds.filter((id) => (bestHopByEvidence.get(id) ?? 0) === hop);
    if (ids.length > 0) byHop.push({ hop, evidenceIds: ids });
  }

  const paths = candidates.slice(0, maxPaths).map((candidate) => {
    const evidenceId = candidate.terminalEvidenceId;
    return buildExpandedPath(
      candidate.state,
      evidenceId,
      !initialEvidenceIds.has(evidenceId),
      options.query,
    );
  });

  const authorityEvidenceIds: string[] = [];
  const seenAuthority = new Set<string>();
  for (const candidate of candidates) {
    for (const edge of candidate.state.edges) {
      if (edge.edgeClass !== "explicit_decision_binding") continue;
      if (seenAuthority.has(edge.evidenceId)) continue;
      seenAuthority.add(edge.evidenceId);
      authorityEvidenceIds.push(edge.evidenceId);
    }
  }

  const uniqueRecovered = new Set(candidates.map((candidate) => candidate.terminalEvidenceId));
  const elapsedMs = roundScore(Math.max(0, now() - startedAt));
  const truncated =
    maxStatesReached ||
    deadlineExceeded ||
    fanoutPrunedEdges > 0 ||
    beamPrunedStates > 0 ||
    candidates.length > paths.length ||
    uniqueRecovered.size > evidenceIds.length;
  const stats: BridgeExpansionStats = {
    nodeCount: assessment.nodeCount,
    mentionCoverage: assessment.mentionCoverage,
    nodesVisited: visitedNodes.size,
    edgesExamined,
    statesExplored,
    pathsConsidered: candidates.length,
    pathsReturned: paths.length,
    evidenceIdsRecovered: evidenceIds.length,
    fanoutPrunedEdges,
    beamPrunedStates,
    skippedUncitedEdges: graph.skippedUncitedEdges,
    skippedMalformedEdges: graph.skippedMalformedEdges,
    maxHopsApplied: maxHops,
    maxFanoutApplied: maxFanout,
    maxSeedsApplied: maxSeeds,
    maxPathsApplied: maxPaths,
    truncated,
    deadlineExceeded,
    elapsedMs,
    graphStarved: assessment.starved,
    starvedReasons: [...assessment.starvedReasons],
  };

  return {
    evidenceIds,
    intermediateEvidenceIds,
    terminalEvidenceIds,
    byHop,
    paths,
    visitedNodes: [...visitedNodes].sort(compareCodeUnits),
    ppr,
    ...(ppr.pprSkipped === undefined ? {} : { pprSkipped: ppr.pprSkipped }),
    graphStarved: assessment.starved,
    damping: settings.damping,
    tolerance: settings.tolerance,
    maxIterations: settings.maxIterations,
    grantsAuthority: authorityEvidenceIds.length > 0,
    authorityEvidenceIds,
    stats,
  };
}
