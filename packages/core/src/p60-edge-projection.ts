/**
 * Spec 24 §7 — rebuildable scoped edge projection and incremental zero-LLM
 * mention promotion for the governed write path.
 *
 * The projection is strictly additive beside the v2.2.0 schema:
 *
 *  - `projected_code_entities` stores qualified code symbols, files, imports
 *    and promoted auto entities keyed by `(scope_id, evidence_id)`;
 *  - `projected_code_edges` stores typed code edges, explicit decision
 *    bindings, typed ontology edges and weak co-occurrence separately through
 *    `edge_class`, so weak co-occurrence can never masquerade as a typed
 *    relationship or an approval;
 *  - `sentence_pair_stats` stores per-evidence sentence-window counts for
 *    mentions and unordered pairs, from which PMI is computed on the write
 *    path (`promoteIncrementalMentions` / `upsertProjectedEdgesForEvidence`).
 *
 * Every row is keyed by `(scope_id, evidence_id)` and carries file, revision,
 * exact locator and retained evidence. Additive triggers scrub the projection
 * rows atomically even when an old v2.2.0 binary retracts or deletes an
 * evidence row. Reads (`listProjectedEdges`, `listProjectedEntities`,
 * `snapshotProjectedProjection`, digests) issue SELECT statements only and
 * never call `ensureProjectedEdgeTables` or any write helper: reads work
 * without a model or worker and have zero writes.
 */

import { extractAutoEntities, isNoiseAutoEntity } from "./auto-graph.ts";
import { canonicalize, sha256Hex } from "./crypto.ts";
import { bindParams, type DatabaseHandle } from "./sqlite.ts";
import { splitIntoSentences } from "./subject-mentions.ts";

// ---------------------------------------------------------------------------
// Public constants and types
// ---------------------------------------------------------------------------

export const PROJECTED_EDGE_SCHEMA = "cortex/projected-edge@1" as const;

export const PROJECTED_EDGE_CLASSES = [
  "typed_code",
  "explicit_decision_binding",
  "typed_ontology",
  "weak_cooccurrence",
] as const;

export type ProjectedEdgeClass = (typeof PROJECTED_EDGE_CLASSES)[number];

export const PROJECTED_RESOLUTIONS = [
  "resolved",
  "unresolved",
  "ambiguous",
  "candidate",
  "unresolved_candidate",
] as const;

export type ProjectedResolution = (typeof PROJECTED_RESOLUTIONS)[number];

export type ProjectedEntityClass =
  | "code_symbol"
  | "code_file"
  | "code_import"
  | "auto_entity";

export const DECISION_BINDING_PREDICATE = "governed_by" as const;
export const WEAK_COOCCURRENCE_PREDICATE = "co_occurs" as const;
export const AUTO_ENTITY_CREATED_BY = "system:auto-kg" as const;

/** Defaults for the incremental sentence-window mention promotion. */
export const DEFAULT_MENTION_PROMOTION_OPTIONS = Object.freeze({
  sentenceWindow: 1,
  minCooccurrence: 2,
  minPmi: 0.25,
  minEntityMentions: 1,
});

export interface SentencePairPromotionOptions {
  /**
   * Mirror qualified mentions/edges into the visible curated `entities` /
   * `relations` tables (default `true`). The governed write path sets `false`
   * so incremental projection stays additive beside the visible Auto-KG graph
   * until `promoteAutoGraph()` lifts it.
   */
  syncVisible?: boolean;
  /** Consecutive sentences per extraction window; default 1 (same sentence). */
  sentenceWindow?: number;
  /** Minimum sentence-window co-occurrence count for a pair; default 2. */
  minCooccurrence?: number;
  /** Alias for `minCooccurrence`. */
  minSentenceCount?: number;
  /** Minimum PMI (natural log) for a weak `co_occurs` edge; default 0.25. */
  minPmi?: number;
  /** Alias for `minPmi`. */
  pmiThreshold?: number;
  /** Minimum mentions for each endpoint; default 1. */
  minEntityMentions?: number;
  /** Bound on processed sentence windows per evidence (optional). */
  maxWindowsPerEvidence?: number;
  /** Bound on clean entities per window (optional; cap 24). */
  maxMentionsPerWindow?: number;
  /** Bound on emitted mention stat rows per evidence (optional). */
  maxMentionsPerEvidence?: number;
  /** Bound on emitted pair stat rows per evidence (optional). */
  maxPairsPerEvidence?: number;
  /** Bound on relevant pairs reconciled per scope (optional). */
  maxPairsPerScope?: number;
  /**
   * Optional write-proportional filter: when supplied (as governed writes and
   * single-evidence helpers do), weak projection reconciliation inspects only
   * these touched evidence rows, pair keys and mention names plus currently
   * promoted weak edges — staying O(write) rather than O(scope).
   */
  affectedEvidenceIds?: readonly string[];
  affectedPairKeys?: readonly string[];
  affectedMentionNames?: readonly string[];
  /**
   * Internal flag used only when `syncVisible: true` and an external SQL
   * trigger may have scrubbed `sentence_pair_stats` before cleanup ran.
   */
  allowVisibleOrphanSweep?: boolean;
}

interface ResolvedMentionOptions {
  sentenceWindow: number;
  minCooccurrence: number;
  minPmi: number;
  minEntityMentions: number;
  syncVisible: boolean;
  maxWindowsPerEvidence: number;
  maxMentionsPerWindow: number;
  maxMentionsPerEvidence: number;
  maxPairsPerEvidence: number;
  maxPairsPerScope: number | undefined;
}

/** Database handle or WriteGateway (whose `db` property is the handle). */
export type ProjectionTarget = DatabaseHandle | { db: DatabaseHandle };

export class ProjectedProjectionError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ProjectedProjectionError";
    this.code = code;
  }
}

export interface ProjectedCodeSymbolInput {
  id: string;
  name: string;
  kind?: string;
  exported?: boolean;
  filePath?: string;
  startLine?: number;
  endLine?: number;
  signature?: string;
}

export interface ProjectedCodeImportInput {
  specifier: string;
  symbols?: readonly string[];
  line?: number;
  isRelative?: boolean;
}

export interface ProjectedCodeEdgeInput {
  fromSymbol: string;
  toSymbol: string;
  predicate: string;
  filePath?: string;
  gitRevision?: string;
  line?: number;
  startLine?: number;
  endLine?: number;
  quote?: string;
  resolution?: ProjectedResolution;
  resolutionReason?: string;
}

export interface ProjectedCodeGraphInput {
  filePath?: string;
  language?: string;
  symbols?: readonly ProjectedCodeSymbolInput[];
  imports?: readonly ProjectedCodeImportInput[];
  edges?: readonly ProjectedCodeEdgeInput[];
  warnings?: readonly string[];
}

export interface ProjectedEdgeInput {
  scopeId?: string;
  edgeClass: ProjectedEdgeClass;
  predicate: string;
  fromEntityId: string;
  toEntityId: string;
  fromQualifiedName?: string;
  toQualifiedName?: string;
  resolution?: ProjectedResolution;
  weight?: number;
  pmi?: number;
  sentenceCount?: number;
  targetBeliefId?: string;
  filePath?: string;
  revision?: string;
  locator?: string;
  startLine?: number;
  endLine?: number;
  quote?: string;
  contentHash?: string;
  metadata?: Record<string, unknown>;
}

export interface ProjectedEvidenceInput {
  scopeId: string;
  evidenceId: string;
  content?: string | null;
  filePath?: string;
  revision?: string;
  locator?: string;
  contentHash?: string;
  recordedAt?: number;
  now?: number;
  sourceUri?: string;
  metadata?: Record<string, unknown>;
  codeGraph?: ProjectedCodeGraphInput;
  edges?: readonly ProjectedEdgeInput[];
  mentionOptions?: SentencePairPromotionOptions;
  /** When false, metadata grounding citations are not auto-bound. */
  bindGroundings?: boolean;
  /** When false, the caller reconciles weak co-occurrence once per scope. */
  reconcileWeak?: boolean;
}

export interface IncrementalMentionInput {
  scopeId: string;
  evidenceId: string;
  content: string;
  filePath?: string;
  revision?: string;
  locator?: string;
  contentHash?: string;
  recordedAt?: number;
  now?: number;
  sourceUri?: string;
  metadata?: Record<string, unknown>;
  options?: SentencePairPromotionOptions;
}

export interface BindSymbolToDecisionInput {
  scopeId: string;
  /** A `code:symbol:*` node id (raw symbol ids are prefixed). */
  symbolNodeId: string;
  beliefId: string;
  evidenceId: string;
  locator?: string;
  now?: number;
  metadata?: Record<string, unknown>;
}

export type BindSymbolToDecisionReason =
  | "invalid_input"
  | "scope_mismatch"
  | "evidence_not_found"
  | "evidence_retracted"
  | "symbol_not_found"
  | "belief_not_found"
  | "belief_inactive"
  | "evidence_not_grounded";

export interface BindSymbolToDecisionResult {
  bound: boolean;
  scopeId: string;
  symbolNodeId: string;
  beliefId: string;
  evidenceId: string;
  edgeId?: string;
  reason?: BindSymbolToDecisionReason;
}

export interface UpsertProjectedEdgesResult {
  scopeId: string;
  evidenceId: string;
  skipped: boolean;
  entities: number;
  edges: number;
  sentenceStats: number;
  promotedEntities: number;
  promotedEdges: number;
  bindings: number;
  affectedPairKeys?: string[];
  affectedMentionNames?: string[];
}

export interface DeleteProjectedEdgesResult {
  scopeId: string;
  evidenceId: string;
  entities: number;
  edges: number;
  sentenceStats: number;
  promotedEdges: number;
  affectedPairKeys?: string[];
  affectedMentionNames?: string[];
}

export interface DeleteProjectedBindingsResult {
  scopeId: string;
  beliefIds: string[];
  deleted: number;
}

export interface RebuildProjectedEdgesResult {
  scopes: string[];
  evidenceProcessed: number;
  entities: number;
  edges: number;
  sentenceStats: number;
  bindings: number;
  edgeSetDigest: string;
  digest: string;
}

export interface RetainedEvidenceRow {
  id: string;
  scopeId: string;
  content: string | null;
  contentHash: string;
  sourceUri?: string;
  sourceClass: string;
  recordedAt: number;
  status: string;
  metadata: Record<string, unknown>;
}

export interface RebuildProjectedEdgesOptions {
  scopeId?: string;
  /** Reset visible Auto-KG `co_occurs` rows before replay (default `true`). */
  resetVisibleGraph?: boolean;
  now?: number;
  includeArchived?: boolean;
  mentionOptions?: SentencePairPromotionOptions;
  /** Optional caller-supplied deterministic projection override per row. */
  projectionForEvidence?: (
    row: RetainedEvidenceRow,
  ) => Partial<ProjectedEvidenceInput> | undefined;
  bindGroundings?: boolean;
}

export interface ProjectedEntityRow {
  scopeId: string;
  evidenceId: string;
  entityId: string;
  entityClass: ProjectedEntityClass;
  entityKind?: string;
  qualifiedName: string;
  displayName: string;
  filePath: string;
  revision: string;
  locator: string;
  startLine?: number;
  endLine?: number;
  contentHash?: string;
  metadata?: unknown;
  createdAt: number;
}

export interface ProjectedEdgeRow {
  scopeId: string;
  evidenceId: string;
  edgeId: string;
  edgeClass: ProjectedEdgeClass;
  predicate: string;
  fromEntityId: string;
  toEntityId: string;
  fromQualifiedName?: string;
  toQualifiedName?: string;
  resolution: ProjectedResolution;
  weight?: number;
  pmi?: number;
  sentenceCount?: number;
  targetBeliefId?: string;
  pairKey?: string;
  filePath: string;
  revision: string;
  locator: string;
  startLine?: number;
  endLine?: number;
  quote?: string;
  contentHash?: string;
  metadata?: unknown;
  createdAt: number;
}

export interface ProjectedEntityQuery {
  scopeId?: string;
  evidenceId?: string;
  entityClass?: ProjectedEntityClass;
  entityKind?: string;
  entityId?: string;
  filePath?: string;
  limit?: number;
}

export interface ProjectedEdgeQuery {
  scopeId?: string;
  evidenceId?: string;
  edgeClass?: ProjectedEdgeClass;
  predicates?: readonly string[];
  fromEntityId?: string;
  toEntityId?: string;
  filePath?: string;
  resolution?: ProjectedResolution;
  includeWeak?: boolean;
  limit?: number;
}

export interface IncrementalMentionResult {
  scopeId: string;
  evidenceId: string;
  sentenceStats: number;
  promotedEntities: number;
  promotedEdges: number;
  qualifiedPairs: number;
  pmiThreshold: number;
}

export interface ProjectedProjectionSnapshot {
  entities: Array<Record<string, unknown>>;
  edges: Array<Record<string, unknown>>;
  sentenceStats: Array<Record<string, unknown>>;
}

// ---------------------------------------------------------------------------
// SQLite tables (strictly additive) and scrub triggers
// ---------------------------------------------------------------------------

const PROJECTED_TABLES_DDL = `
CREATE TABLE IF NOT EXISTS projected_code_entities (
  scope_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  entity_class TEXT NOT NULL CHECK (entity_class IN ('code_symbol', 'code_file', 'code_import', 'auto_entity')),
  entity_kind TEXT,
  qualified_name TEXT NOT NULL,
  display_name TEXT NOT NULL,
  file_path TEXT NOT NULL,
  revision TEXT NOT NULL,
  locator TEXT NOT NULL,
  start_line INTEGER,
  end_line INTEGER,
  content_hash TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, evidence_id, entity_id)
);
CREATE INDEX IF NOT EXISTS idx_projected_entities_scope_entity
  ON projected_code_entities(scope_id, entity_id);
CREATE INDEX IF NOT EXISTS idx_projected_entities_scope_evidence
  ON projected_code_entities(scope_id, evidence_id);
CREATE INDEX IF NOT EXISTS idx_projected_entities_scope_file
  ON projected_code_entities(scope_id, file_path);
CREATE INDEX IF NOT EXISTS idx_projected_entities_scope_class
  ON projected_code_entities(scope_id, entity_class);

CREATE TABLE IF NOT EXISTS projected_code_edges (
  scope_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  edge_id TEXT NOT NULL,
  edge_class TEXT NOT NULL CHECK (edge_class IN ('typed_code', 'explicit_decision_binding', 'typed_ontology', 'weak_cooccurrence')),
  predicate TEXT NOT NULL,
  from_entity_id TEXT NOT NULL,
  to_entity_id TEXT NOT NULL,
  from_qualified_name TEXT,
  to_qualified_name TEXT,
  resolution TEXT NOT NULL DEFAULT 'resolved' CHECK (resolution IN ('resolved', 'unresolved', 'ambiguous', 'candidate', 'unresolved_candidate')),
  weight REAL,
  pmi REAL,
  sentence_count INTEGER,
  target_belief_id TEXT,
  pair_key TEXT,
  file_path TEXT NOT NULL,
  revision TEXT NOT NULL,
  locator TEXT NOT NULL,
  start_line INTEGER,
  end_line INTEGER,
  quote TEXT,
  content_hash TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, evidence_id, edge_id),
  CHECK (edge_class <> 'weak_cooccurrence' OR predicate = 'co_occurs'),
  CHECK (edge_class <> 'weak_cooccurrence' OR resolution = 'unresolved'),
  CHECK (edge_class <> 'explicit_decision_binding' OR (predicate = 'governed_by' AND target_belief_id IS NOT NULL AND from_entity_id LIKE 'code:symbol:%')),
  CHECK (edge_class <> 'typed_code' OR predicate IN ('DEFINES', 'IMPORTS', 'CALLS'))
);
CREATE INDEX IF NOT EXISTS idx_projected_edges_scope_class
  ON projected_code_edges(scope_id, edge_class, predicate);
CREATE INDEX IF NOT EXISTS idx_projected_edges_scope_from
  ON projected_code_edges(scope_id, from_entity_id);
CREATE INDEX IF NOT EXISTS idx_projected_edges_scope_to
  ON projected_code_edges(scope_id, to_entity_id);
CREATE INDEX IF NOT EXISTS idx_projected_edges_scope_evidence
  ON projected_code_edges(scope_id, evidence_id);
CREATE INDEX IF NOT EXISTS idx_projected_edges_scope_pair
  ON projected_code_edges(scope_id, edge_class, pair_key);
CREATE INDEX IF NOT EXISTS idx_projected_edges_target_belief
  ON projected_code_edges(scope_id, target_belief_id);

CREATE TABLE IF NOT EXISTS sentence_pair_stats (
  scope_id TEXT NOT NULL,
  evidence_id TEXT NOT NULL,
  stat_kind TEXT NOT NULL CHECK (stat_kind IN ('sentence', 'mention', 'pair')),
  left_name TEXT NOT NULL DEFAULT '',
  right_name TEXT NOT NULL DEFAULT '',
  pair_key TEXT NOT NULL DEFAULT '',
  left_display TEXT NOT NULL DEFAULT '',
  right_display TEXT NOT NULL DEFAULT '',
  sentence_count INTEGER NOT NULL DEFAULT 0 CHECK (sentence_count >= 0),
  first_sentence_index INTEGER,
  pmi REAL,
  file_path TEXT NOT NULL DEFAULT '',
  revision TEXT NOT NULL DEFAULT '',
  locator TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, evidence_id, stat_kind, left_name, right_name)
);
CREATE INDEX IF NOT EXISTS idx_sentence_stats_scope_pair
  ON sentence_pair_stats(scope_id, stat_kind, pair_key);
CREATE INDEX IF NOT EXISTS idx_sentence_stats_scope_mention
  ON sentence_pair_stats(scope_id, stat_kind, left_name);
CREATE INDEX IF NOT EXISTS idx_sentence_stats_scope_kind_count
  ON sentence_pair_stats(scope_id, stat_kind, sentence_count);
CREATE INDEX IF NOT EXISTS idx_sentence_stats_evidence
  ON sentence_pair_stats(scope_id, evidence_id);
`;

const PROJECTED_TRIGGERS_DDL = `
CREATE TRIGGER IF NOT EXISTS trg_projected_evidence_retracted
AFTER UPDATE OF status ON evidence
WHEN NEW.status = 'retracted'
BEGIN
  DELETE FROM projected_code_entities WHERE scope_id = NEW.scope_id AND evidence_id = NEW.id;
  DELETE FROM projected_code_edges WHERE scope_id = NEW.scope_id AND evidence_id = NEW.id;
  DELETE FROM sentence_pair_stats WHERE scope_id = NEW.scope_id AND evidence_id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_projected_evidence_deleted
AFTER DELETE ON evidence
BEGIN
  DELETE FROM projected_code_entities WHERE scope_id = OLD.scope_id AND evidence_id = OLD.id;
  DELETE FROM projected_code_edges WHERE scope_id = OLD.scope_id AND evidence_id = OLD.id;
  DELETE FROM sentence_pair_stats WHERE scope_id = OLD.scope_id AND evidence_id = OLD.id;
END;
`;

const PROJECTED_BELIEF_TRIGGERS_DDL = `
CREATE TRIGGER IF NOT EXISTS trg_projected_belief_retracted
AFTER UPDATE OF standing ON beliefs
WHEN NEW.standing IN ('retracted', 'superseded')
BEGIN
  DELETE FROM projected_code_edges
   WHERE scope_id = NEW.scope_id
     AND edge_class = 'explicit_decision_binding'
     AND target_belief_id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS trg_projected_belief_deleted
AFTER DELETE ON beliefs
BEGIN
  DELETE FROM projected_code_edges
   WHERE scope_id = OLD.scope_id
     AND edge_class = 'explicit_decision_binding'
     AND target_belief_id = OLD.id;
END;
`;

const projectedTablesReady = new WeakSet<DatabaseHandle>();
const projectedTriggersReady = new WeakSet<DatabaseHandle>();
const projectedBeliefTriggersReady = new WeakSet<DatabaseHandle>();

export function ensureProjectedEdgeTables(target: ProjectionTarget): void {
  const db = resolveDb(target);
  if (!projectedTablesReady.has(db)) {
    db.exec(PROJECTED_TABLES_DDL);
    if (tableExists(db, "projected_code_edges") && !tableHasColumn(db, "projected_code_edges", "quote")) {
      db.exec("ALTER TABLE projected_code_edges ADD COLUMN quote TEXT");
    }
    projectedTablesReady.add(db);
  }
  if (!projectedTriggersReady.has(db) && tableExists(db, "evidence")) {
    db.exec(PROJECTED_TRIGGERS_DDL);
    projectedTriggersReady.add(db);
  }
  if (!projectedBeliefTriggersReady.has(db) && tableExists(db, "beliefs")) {
    db.exec(PROJECTED_BELIEF_TRIGGERS_DDL);
    projectedBeliefTriggersReady.add(db);
  }
}

// ---------------------------------------------------------------------------
// Small database / value helpers
// ---------------------------------------------------------------------------

function resolveDb(target: ProjectionTarget): DatabaseHandle {
  const candidate = target as Partial<DatabaseHandle> & { db?: DatabaseHandle };
  if (
    typeof candidate.exec === "function" &&
    typeof candidate.prepare === "function" &&
    typeof candidate.transaction === "function"
  ) {
    return target as DatabaseHandle;
  }
  if (candidate.db && typeof candidate.db.prepare === "function") return candidate.db;
  throw new TypeError("Projection target must be a DatabaseHandle or an object with .db");
}

function tableExists(db: DatabaseHandle, name: string): boolean {
  const row = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get<{ present: number }>(name);
  return Boolean(row?.present);
}

function tableHasColumn(db: DatabaseHandle, table: string, column: string): boolean {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all<{ name?: string }>();
    return rows.some((row) => row.name === column);
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const num = Number(value);
    if (Number.isFinite(num)) return num;
  }
  return undefined;
}

function readInt(value: unknown): number | undefined {
  const num = readFiniteNumber(value);
  return num === undefined ? undefined : Math.trunc(num);
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function parseMetadataJson(json: string | null | undefined): Record<string, unknown> {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json) as unknown;
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function metadataJsonOrNull(value: Record<string, unknown> | undefined): string | null {
  if (!value) return null;
  const cleaned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) cleaned[key] = entry;
  }
  return Object.keys(cleaned).length > 0 ? canonicalize(cleaned) : null;
}

function resolveMentionOptions(
  options: SentencePairPromotionOptions | undefined,
): ResolvedMentionOptions {
  const defaults = DEFAULT_MENTION_PROMOTION_OPTIONS;
  const minPmi =
    options?.minPmi ?? options?.pmiThreshold ?? defaults.minPmi;
  const minCooccurrence =
    options?.minCooccurrence ?? options?.minSentenceCount ?? defaults.minCooccurrence;
  return {
    sentenceWindow: clampInt(options?.sentenceWindow, defaults.sentenceWindow, 1, 8),
    minCooccurrence: clampInt(minCooccurrence, defaults.minCooccurrence, 1, 1_000),
    minPmi:
      typeof minPmi === "number" && Number.isFinite(minPmi) ? minPmi : defaults.minPmi,
    minEntityMentions: clampInt(
      options?.minEntityMentions,
      defaults.minEntityMentions,
      1,
      1_000,
    ),
    syncVisible: options?.syncVisible !== false,
    maxWindowsPerEvidence: clampInt(
      options?.maxWindowsPerEvidence,
      100_000,
      1,
      100_000,
    ),
    maxMentionsPerWindow: clampInt(options?.maxMentionsPerWindow, 24, 1, 24),
    maxMentionsPerEvidence: clampInt(
      options?.maxMentionsPerEvidence,
      100_000,
      1,
      100_000,
    ),
    maxPairsPerEvidence: clampInt(options?.maxPairsPerEvidence, 100_000, 1, 100_000),
    maxPairsPerScope:
      typeof options?.maxPairsPerScope === "number" && Number.isFinite(options.maxPairsPerScope)
        ? Math.max(1, Math.trunc(options.maxPairsPerScope))
        : undefined,
  };
}

function round6(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1_000_000) / 1_000_000;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function pairKeyFor(leftName: string, rightName: string): string {
  const pair = leftName <= rightName ? [leftName, rightName] : [rightName, leftName];
  return JSON.stringify(pair);
}

function parsePairKey(pairKey: string): [string, string] | undefined {
  try {
    const parsed = JSON.parse(pairKey) as unknown;
    if (Array.isArray(parsed) && parsed.length === 2 &&
        typeof parsed[0] === "string" && typeof parsed[1] === "string") {
      return [parsed[0], parsed[1]];
    }
  } catch {
    // non-JSON pair keys are ignored
  }
  return undefined;
}

function autoEntityId(scopeId: string, normalizedName: string): string {
  return `ent_auto_${sha256Hex(`${scopeId}\u0000${normalizedName}`).slice(0, 16)}`;
}

function autoRelationId(scopeId: string, leftName: string, rightName: string): string {
  return `rel_auto_${sha256Hex(`${scopeId}\u0000${leftName}\u0000${rightName}`).slice(0, 16)}`;
}

function normalizeSymbolNodeId(value: string): string {
  return value.startsWith("code:symbol:") ? value : `code:symbol:${value}`;
}

/** Local copy of graph-queries.ts's internal lexical promotion gate. */
function isPromotableMentionName(name: string): boolean {
  if (name.length < 2 || name.length > 80) return false;
  if (/[\u0000-\u001f\u007f\ufffd]/u.test(name)) return false;
  const letters = (name.match(/\p{L}/gu) ?? []).length;
  if (letters < 2) return false;
  const alnum = (name.match(/[\p{L}\p{N}]/gu) ?? []).length;
  if (alnum / name.length < 0.5) return false;
  if (letters < 3 && /[^\p{L}\p{N}\s]/u.test(name)) return false;
  return true;
}

interface EvidenceDbRow {
  id: string;
  scope_id: string;
  content: string | null;
  content_hash: string;
  source_uri: string | null;
  source_class: string;
  recorded_at: number;
  status: string;
  metadata_json: string | null;
}

function loadEvidenceRow(db: DatabaseHandle, evidenceId: string): EvidenceDbRow | undefined {
  if (!tableExists(db, "evidence")) return undefined;
  return db
    .prepare(
      `SELECT id, scope_id, content, content_hash, source_uri, source_class,
              recorded_at, status, metadata_json
       FROM evidence WHERE id = ?`,
    )
    .get<EvidenceDbRow>(evidenceId);
}

function sourceBaseFor(
  sourceUri: string | undefined,
  filePath: string,
  evidenceId: string,
): string {
  return sourceUri ?? filePath ?? `evidence:${evidenceId}`;
}

function codeLocatorFor(base: string, line: number | null, endLine?: number | null): string {
  if (line === null) return base;
  if (endLine !== undefined && endLine !== null && endLine !== line) {
    return `${base}#L${line}-${endLine}`;
  }
  return `${base}#L${line}`;
}

function isLocatedAtFile(filePath: string): boolean {
  const slash = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return slash >= 0 ? slash < filePath.length - 1 : filePath.length > 0;
}

interface ProjectedEntityWrite {
  scopeId: string;
  evidenceId: string;
  entityId: string;
  entityClass: ProjectedEntityClass;
  entityKind: string | null;
  qualifiedName: string;
  displayName: string;
  filePath: string;
  revision: string;
  locator: string;
  startLine: number | null;
  endLine: number | null;
  contentHash: string | null;
  metadataJson: string | null;
  createdAt: number;
}

function upsertProjectedEntity(db: DatabaseHandle, row: ProjectedEntityWrite): void {
  db.prepare(
    `INSERT OR REPLACE INTO projected_code_entities
     (scope_id, evidence_id, entity_id, entity_class, entity_kind, qualified_name,
      display_name, file_path, revision, locator, start_line, end_line,
      content_hash, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ...bindParams([
      row.scopeId,
      row.evidenceId,
      row.entityId,
      row.entityClass,
      row.entityKind,
      row.qualifiedName,
      row.displayName,
      row.filePath,
      row.revision,
      row.locator,
      row.startLine,
      row.endLine,
      row.contentHash,
      row.metadataJson,
      row.createdAt,
    ]),
  );
}

interface ProjectedEdgeWrite {
  scopeId: string;
  evidenceId: string;
  edgeId: string;
  edgeClass: ProjectedEdgeClass;
  predicate: string;
  fromEntityId: string;
  toEntityId: string;
  fromQualifiedName: string | null;
  toQualifiedName: string | null;
  resolution: ProjectedResolution;
  weight: number | null;
  pmi: number | null;
  sentenceCount: number | null;
  targetBeliefId: string | null;
  pairKey: string | null;
  filePath: string;
  revision: string;
  locator: string;
  startLine: number | null;
  endLine: number | null;
  quote: string | null;
  contentHash: string | null;
  metadataJson: string | null;
  createdAt: number;
}

function upsertProjectedEdge(db: DatabaseHandle, row: ProjectedEdgeWrite): void {
  db.prepare(
    `INSERT OR REPLACE INTO projected_code_edges
     (scope_id, evidence_id, edge_id, edge_class, predicate, from_entity_id,
      to_entity_id, from_qualified_name, to_qualified_name, resolution, weight,
      pmi, sentence_count, target_belief_id, pair_key, file_path, revision,
      locator, start_line, end_line, quote, content_hash, metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ...bindParams([
      row.scopeId,
      row.evidenceId,
      row.edgeId,
      row.edgeClass,
      row.predicate,
      row.fromEntityId,
      row.toEntityId,
      row.fromQualifiedName,
      row.toQualifiedName,
      row.resolution,
      row.weight,
      row.pmi,
      row.sentenceCount,
      row.targetBeliefId,
      row.pairKey,
      row.filePath,
      row.revision,
      row.locator,
      row.startLine,
      row.endLine,
      row.quote,
      row.contentHash,
      row.metadataJson,
      row.createdAt,
    ]),
  );
}

interface SentenceStatWrite {
  scopeId: string;
  evidenceId: string;
  statKind: "sentence" | "mention" | "pair";
  leftName: string;
  rightName: string;
  pairKey: string;
  leftDisplay: string;
  rightDisplay: string;
  sentenceCount: number;
  firstSentenceIndex: number | null;
  pmi: number | null;
  filePath: string;
  revision: string;
  locator: string;
  updatedAt: number;
}

function upsertSentenceStat(db: DatabaseHandle, row: SentenceStatWrite): void {
  db.prepare(
    `INSERT OR REPLACE INTO sentence_pair_stats
     (scope_id, evidence_id, stat_kind, left_name, right_name, pair_key,
      left_display, right_display, sentence_count, first_sentence_index,
      pmi, file_path, revision, locator, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    ...bindParams([
      row.scopeId,
      row.evidenceId,
      row.statKind,
      row.leftName,
      row.rightName,
      row.pairKey,
      row.leftDisplay,
      row.rightDisplay,
      row.sentenceCount,
      row.firstSentenceIndex,
      row.pmi,
      row.filePath,
      row.revision,
      row.locator,
      row.updatedAt,
    ]),
  );
}

interface EvidenceContext {
  scopeId: string;
  evidenceId: string;
  filePath: string;
  revision: string;
  contentHash: string;
  sourceUri: string | undefined;
  recordedAt: number;
  locator: string | undefined;
}

function coerceCodeGraph(value: unknown, fallbackFilePath: string): ProjectedCodeGraphInput | undefined {
  let candidate: unknown = value;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return undefined;
    }
  }
  if (!isRecord(candidate)) return undefined;
  const symbols = candidate.symbols;
  const edges = candidate.edges;
  const imports = candidate.imports;
  const hasShape =
    Array.isArray(symbols) ||
    Array.isArray(edges) ||
    Array.isArray(imports) ||
    typeof candidate.filePath === "string";
  if (!hasShape) return undefined;
  return {
    ...(candidate as unknown as ProjectedCodeGraphInput),
    filePath:
      readString(candidate.filePath) ??
      readString(candidate.path) ??
      fallbackFilePath,
  };
}

/** Rebuild the code-graph projection source from retained evidence metadata. */
export function deriveCodeGraphFromMetadata(
  metadata: Record<string, unknown>,
  fallbackFilePath: string,
): ProjectedCodeGraphInput | undefined {
  const metadataFile =
    readString(metadata.gitPath) ??
    readString(metadata.filePath) ??
    readString(metadata.path) ??
    fallbackFilePath;
  const directKeys = [
    "projectedCodeGraph",
    "codeGraphProjection",
    "codeGraphExtraction",
    "codeGraph",
    "codeGraphData",
    "codeGraphSource",
  ];
  for (const key of directKeys) {
    if (metadata[key] === undefined) continue;
    const graph = coerceCodeGraph(metadata[key], metadataFile);
    if (graph) return graph;
  }
  const projection = metadata.projection;
  if (isRecord(projection)) {
    for (const key of directKeys) {
      if (projection[key] === undefined) continue;
      const graph = coerceCodeGraph(projection[key], metadataFile);
      if (graph) return graph;
    }
    const nested = coerceCodeGraph(projection, metadataFile);
    if (nested && (Array.isArray(projection.symbols) || Array.isArray(projection.edges))) {
      return nested;
    }
  }
  // Top-level serializable extraction shape.
  if (Array.isArray(metadata.symbols) || Array.isArray(metadata.edges)) {
    return {
      filePath: metadataFile,
      language: readString(metadata.language),
      symbols: Array.isArray(metadata.symbols)
        ? (metadata.symbols as ProjectedCodeSymbolInput[])
        : [],
      imports: Array.isArray(metadata.imports)
        ? (metadata.imports as ProjectedCodeImportInput[])
        : [],
      edges: Array.isArray(metadata.edges)
        ? (metadata.edges as ProjectedCodeEdgeInput[])
        : [],
    };
  }
  // p60-symbols/feeder-friendly parallel arrays.
  const rawSymbols = metadata.codeSymbols;
  const rawEdges =
    metadata.codeEdges ?? metadata.codeGraphEdges ?? metadata.projectedCodeEdges;
  if (Array.isArray(rawEdges) && rawEdges.every((entry) => isRecord(entry))) {
    const symbols = Array.isArray(rawSymbols)
      ? rawSymbols.filter((entry): entry is ProjectedCodeSymbolInput => isRecord(entry) && typeof entry.id === "string")
      : [];
    return {
      filePath: metadataFile,
      language: readString(metadata.codeLanguage) ?? readString(metadata.language),
      symbols,
      imports: Array.isArray(metadata.codeImports)
        ? (metadata.codeImports as ProjectedCodeImportInput[])
        : [],
      edges: rawEdges as unknown as ProjectedCodeEdgeInput[],
    };
  }
  return undefined;
}

function symbolDisplayName(symbol: ProjectedCodeSymbolInput): string {
  return readString(symbol.name) ?? readString(symbol.id) ?? "symbol";
}

function codeGraphLanguageMetadata(
  graph: ProjectedCodeGraphInput,
): Record<string, unknown> | undefined {
  const language = readString(graph.language);
  return language ? { language } : undefined;
}

function projectCodeGraph(
  db: DatabaseHandle,
  ctx: EvidenceContext,
  graph: ProjectedCodeGraphInput,
  recordedAt: number,
): { entities: number; edges: number } {
  const scopeId = ctx.scopeId;
  const evidenceId = ctx.evidenceId;
  const filePath =
    readString(graph.filePath) ?? ctx.filePath;
  const sourceBase = sourceBaseFor(ctx.sourceUri, filePath, evidenceId);
  const symbols = Array.isArray(graph.symbols) ? graph.symbols : [];
  const imports = Array.isArray(graph.imports) ? graph.imports : [];
  const graphEdges = Array.isArray(graph.edges) ? graph.edges : [];

  const symbolById = new Map<string, ProjectedCodeSymbolInput>();
  const nameCounts = new Map<string, number>();
  for (const symbol of symbols) {
    const id = readString(symbol?.id);
    const name = readString(symbol?.name);
    if (!id || !name) continue;
    if (!symbolById.has(id)) symbolById.set(id, symbol);
    nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
  }

  const seenEntities = new Set<string>();
  const qualifiedByNode = new Map<string, string>();
  let entityCount = 0;
  const writeEntity = (row: ProjectedEntityWrite): void => {
    const key = row.entityId;
    if (seenEntities.has(key)) return;
    seenEntities.add(key);
    upsertProjectedEntity(db, row);
    entityCount += 1;
  };

  const fileNodeId = `code:file:${filePath}`;
  const fileDisplay = isLocatedAtFile(filePath)
    ? (filePath.split(/[\\/]/).pop() as string)
    : filePath;
  writeEntity({
    scopeId,
    evidenceId,
    entityId: fileNodeId,
    entityClass: "code_file",
    entityKind: "file",
    qualifiedName: filePath,
    displayName: fileDisplay,
    filePath,
    revision: ctx.revision,
    locator: sourceBase,
    startLine: null,
    endLine: null,
    contentHash: ctx.contentHash || null,
    metadataJson: metadataJsonOrNull(codeGraphLanguageMetadata(graph)),
    createdAt: recordedAt,
  });
  qualifiedByNode.set(fileNodeId, filePath);

  for (const symbol of symbols) {
    const rawId = readString(symbol?.id);
    const name = readString(symbol?.name);
    if (!rawId || !name) continue;
    const symbolFile = readString(symbol.filePath) ?? filePath;
    const startLine = readInt(symbol.startLine) ?? null;
    const endLine = readInt(symbol.endLine) ?? startLine;
    const entityId = normalizeSymbolNodeId(rawId);
    const qualifiedName = `${symbolFile}#${name}`;
    const locator = codeLocatorFor(
      sourceBaseFor(ctx.sourceUri, symbolFile, evidenceId),
      startLine ?? 1,
      endLine,
    );
    writeEntity({
      scopeId,
      evidenceId,
      entityId,
      entityClass: "code_symbol",
      entityKind: readString(symbol.kind) ?? "symbol",
      qualifiedName,
      displayName: symbolDisplayName(symbol),
      filePath: symbolFile,
      revision: ctx.revision,
      locator,
      startLine,
      endLine,
      contentHash: ctx.contentHash || null,
      metadataJson: metadataJsonOrNull({
        exported: typeof symbol.exported === "boolean" ? symbol.exported : undefined,
        signature: readString(symbol.signature),
        language: readString(graph.language),
      }),
      createdAt: recordedAt,
    });
    qualifiedByNode.set(entityId, qualifiedName);
  }

  for (const entry of imports) {
    const specifier = readString(entry?.specifier);
    if (!specifier) continue;
    const line = readInt(entry.line) ?? null;
    const locator = codeLocatorFor(sourceBase, line ?? 1);
    const importNodeId = `code:import:${specifier}`;
    writeEntity({
      scopeId,
      evidenceId,
      entityId: importNodeId,
      entityClass: "code_import",
      entityKind: "import",
      qualifiedName: specifier,
      displayName: specifier,
      filePath,
      revision: ctx.revision,
      locator,
      startLine: line,
      endLine: line,
      contentHash: ctx.contentHash || null,
      metadataJson: metadataJsonOrNull({
        relative: typeof entry.isRelative === "boolean" ? entry.isRelative : undefined,
      }),
      createdAt: recordedAt,
    });
    qualifiedByNode.set(importNodeId, specifier);
    for (const local of entry.symbols ?? []) {
      const name = readString(local);
      if (!name) continue;
      const targetNodeId = `code:import:${specifier}#${name}`;
      writeEntity({
        scopeId,
        evidenceId,
        entityId: targetNodeId,
        entityClass: "code_import",
        entityKind: "imported_symbol",
        qualifiedName: `${specifier}#${name}`,
        displayName: name,
        filePath,
        revision: ctx.revision,
        locator,
        startLine: line,
        endLine: line,
        contentHash: ctx.contentHash || null,
        metadataJson: metadataJsonOrNull({ relative: entry.isRelative }),
        createdAt: recordedAt,
      });
      qualifiedByNode.set(targetNodeId, `${specifier}#${name}`);
    }
  }

  interface EndpointInfo {
    nodeId: string;
    qualifiedName: string;
    knownSymbol: boolean;
    targetName?: string;
  }
  const mapEndpoint = (raw: string): EndpointInfo => {
    const trimmed = raw.trim();
    if (trimmed.startsWith("code:")) {
      const existingQualified = qualifiedByNode.get(trimmed);
      const derivedQualified = trimmed.startsWith("code:symbol:")
        ? trimmed.slice("code:symbol:".length)
        : trimmed.startsWith("code:file:")
          ? trimmed.slice("code:file:".length)
          : trimmed.startsWith("code:external:")
            ? trimmed.slice("code:external:".length)
            : trimmed;
      const symbolPayload = trimmed.startsWith("code:symbol:")
        ? trimmed.slice("code:symbol:".length)
        : trimmed;
      return {
        nodeId: trimmed,
        qualifiedName: existingQualified ?? derivedQualified,
        knownSymbol:
          trimmed.startsWith("code:symbol:") &&
          (symbolById.has(trimmed) || symbolById.has(symbolPayload)),
      };
    }
    if (trimmed.startsWith("file:")) {
      const path = trimmed.slice("file:".length);
      return { nodeId: `code:file:${path}`, qualifiedName: path, knownSymbol: false };
    }
    if (symbolById.has(trimmed)) {
      const symbol = symbolById.get(trimmed) as ProjectedCodeSymbolInput;
      const symbolFile = readString(symbol.filePath) ?? filePath;
      return {
        nodeId: normalizeSymbolNodeId(trimmed),
        qualifiedName: `${symbolFile}#${symbol.name}`,
        knownSymbol: true,
        targetName: symbol.name,
      };
    }
    if (trimmed.includes("#")) {
      return {
        nodeId: `code:import:${trimmed}`,
        qualifiedName: trimmed,
        knownSymbol: false,
        targetName: trimmed.slice(trimmed.lastIndexOf("#") + 1),
      };
    }
    return {
      nodeId: normalizeSymbolNodeId(trimmed),
      qualifiedName: trimmed,
      knownSymbol: false,
      targetName: trimmed,
    };
  };

  const ensureEndpointEntity = (
    endpoint: EndpointInfo,
    locator: string,
    line: number | null,
  ): void => {
    if (seenEntities.has(endpoint.nodeId)) return;
    if (endpoint.nodeId.startsWith("code:file:")) return;
    const isImport = endpoint.nodeId.startsWith("code:import:");
    writeEntity({
      scopeId,
      evidenceId,
      entityId: endpoint.nodeId,
      entityClass: isImport ? "code_import" : "code_symbol",
      entityKind: isImport ? "imported_symbol" : "reference",
      qualifiedName: endpoint.qualifiedName,
      displayName: endpoint.targetName ?? endpoint.qualifiedName,
      filePath,
      revision: ctx.revision,
      locator,
      startLine: line,
      endLine: line,
      contentHash: ctx.contentHash || null,
      metadataJson: metadataJsonOrNull({ unresolvedReference: true }),
      createdAt: recordedAt,
    });
    qualifiedByNode.set(endpoint.nodeId, endpoint.qualifiedName);
  };

  const edgeCountSeen = new Set<string>();
  let edgeCount = 0;
  for (const edge of graphEdges) {
    const fromRaw = readString(edge?.fromSymbol);
    const toRaw = readString(edge?.toSymbol);
    const predicateRaw = readString(edge?.predicate);
    if (!fromRaw || !toRaw || !predicateRaw) continue;
    const predicate = predicateRaw.toUpperCase();
    if (predicate !== "DEFINES" && predicate !== "IMPORTS" && predicate !== "CALLS") continue;
    const edgeFile = readString(edge.filePath) ?? filePath;
    const typedEdge = edge as ProjectedCodeEdgeInput;
    const line = readInt(typedEdge.startLine) ?? readInt(edge.line) ?? null;
    const endLine = readInt(typedEdge.endLine) ?? line;
    const quote = readString(typedEdge.quote) ?? null;
    const revision = readString(typedEdge.gitRevision) ?? ctx.revision;
    const locator = codeLocatorFor(
      sourceBaseFor(ctx.sourceUri, edgeFile, evidenceId),
      line ?? 1,
      endLine,
    );
    const from = mapEndpoint(fromRaw);
    const to = mapEndpoint(toRaw);
    ensureEndpointEntity(from, locator, line);
    ensureEndpointEntity(to, locator, line);

    let resolution: ProjectedResolution;
    const explicitResolution = readString(edge.resolution) as ProjectedResolution | undefined;
    if (explicitResolution && (PROJECTED_RESOLUTIONS as readonly string[]).includes(explicitResolution)) {
      resolution = explicitResolution;
    } else if (predicate === "CALLS") {
      if (to.knownSymbol && to.targetName) {
        resolution = (nameCounts.get(to.targetName) ?? 0) > 1 ? "ambiguous" : "resolved";
      } else if (to.nodeId.startsWith("code:import:")) {
        resolution = "candidate";
      } else if (to.targetName && (nameCounts.get(to.targetName) ?? 0) > 1) {
        resolution = "ambiguous";
      } else {
        resolution = "unresolved";
      }
    } else {
      resolution = "resolved";
    }

    const edgeId = `pe_code_${sha256Hex(
      `${scopeId}\u0000${evidenceId}\u0000typed_code\u0000${predicate}\u0000${from.nodeId}\u0000${to.nodeId}\u0000${locator}`,
    ).slice(0, 24)}`;
    if (edgeCountSeen.has(edgeId)) continue;
    edgeCountSeen.add(edgeId);
    upsertProjectedEdge(db, {
      scopeId,
      evidenceId,
      edgeId,
      edgeClass: "typed_code",
      predicate,
      fromEntityId: from.nodeId,
      toEntityId: to.nodeId,
      fromQualifiedName: from.qualifiedName,
      toQualifiedName: to.qualifiedName,
      resolution,
      weight: 1,
      pmi: null,
      sentenceCount: null,
      targetBeliefId: null,
      pairKey: null,
      filePath: edgeFile,
      revision,
      locator,
      startLine: line,
      endLine,
      quote,
      contentHash: ctx.contentHash || null,
      metadataJson: metadataJsonOrNull({
        ...(codeGraphLanguageMetadata(graph) ?? {}),
        ...(readString(typedEdge.resolutionReason)
          ? { resolutionReason: readString(typedEdge.resolutionReason) }
          : {}),
      }),
      createdAt: recordedAt,
    });
    edgeCount += 1;
  }

  return { entities: entityCount, edges: edgeCount };
}

function projectExtraEdges(
  db: DatabaseHandle,
  ctx: EvidenceContext,
  edges: readonly ProjectedEdgeInput[],
  recordedAt: number,
): number {
  let count = 0;
  const seenEdgeIds = new Set<string>();
  for (const edge of edges) {
    if (edge.scopeId !== undefined && edge.scopeId !== ctx.scopeId) {
      throw new ProjectedProjectionError(
        "scope_mismatch",
        `edge scope ${edge.scopeId} does not match evidence scope ${ctx.scopeId}`,
      );
    }
    if (!(PROJECTED_EDGE_CLASSES as readonly string[]).includes(edge.edgeClass)) {
      throw new ProjectedProjectionError("invalid_input", `unknown edge class ${String(edge.edgeClass)}`);
    }
    const predicate = String(edge.predicate ?? "").trim().toUpperCase();
    const from = String(edge.fromEntityId ?? "").trim();
    const to = String(edge.toEntityId ?? "").trim();
    if (!predicate || !from || !to) {
      throw new ProjectedProjectionError("invalid_input", "edge predicate and endpoints are required");
    }
    if (edge.edgeClass === "weak_cooccurrence" && predicate !== WEAK_COOCCURRENCE_PREDICATE) {
      throw new ProjectedProjectionError("invalid_input", "weak edges must use co_occurs");
    }
    if (
      edge.edgeClass === "typed_code" &&
      predicate !== "DEFINES" &&
      predicate !== "IMPORTS" &&
      predicate !== "CALLS"
    ) {
      throw new ProjectedProjectionError("invalid_input", `typed_code predicate ${predicate} is not supported`);
    }
    if (edge.edgeClass === "explicit_decision_binding") {
      if (predicate !== DECISION_BINDING_PREDICATE) {
        throw new ProjectedProjectionError("invalid_input", "explicit binding must use governed_by");
      }
      if (!readString(edge.targetBeliefId)) {
        throw new ProjectedProjectionError("invalid_input", "explicit binding requires targetBeliefId");
      }
      if (!from.startsWith("code:symbol:")) {
        throw new ProjectedProjectionError("invalid_input", "explicit binding source must be code:symbol:*");
      }
    }
    const resolutionInput = readString(edge.resolution) as ProjectedResolution | undefined;
    const resolution: ProjectedResolution =
      edge.edgeClass === "weak_cooccurrence"
        ? "unresolved"
        : resolutionInput && (PROJECTED_RESOLUTIONS as readonly string[]).includes(resolutionInput)
          ? resolutionInput
          : "resolved";
    const filePath = readString(edge.filePath) ?? ctx.filePath;
    const startLine = readInt(edge.startLine) ?? null;
    const endLine = readInt(edge.endLine) ?? startLine;
    const base = sourceBaseFor(ctx.sourceUri, filePath, ctx.evidenceId);
    const locator = readString(edge.locator) ?? codeLocatorFor(base, startLine ?? 1, endLine);
    const pairKey =
      edge.edgeClass === "weak_cooccurrence"
        ? pairKeyFor(
            readString(edge.fromQualifiedName) ?? from,
            readString(edge.toQualifiedName) ?? to,
          )
        : null;
    const edgeId = `pe_${edge.edgeClass}_${sha256Hex(
      `${ctx.scopeId}\u0000${ctx.evidenceId}\u0000${edge.edgeClass}\u0000${predicate}\u0000${from}\u0000${to}\u0000${locator}`,
    ).slice(0, 24)}`;
    if (seenEdgeIds.has(edgeId)) continue;
    seenEdgeIds.add(edgeId);
    upsertProjectedEdge(db, {
      scopeId: ctx.scopeId,
      evidenceId: ctx.evidenceId,
      edgeId,
      edgeClass: edge.edgeClass,
      predicate,
      fromEntityId: from,
      toEntityId: to,
      fromQualifiedName: readString(edge.fromQualifiedName) ?? null,
      toQualifiedName: readString(edge.toQualifiedName) ?? null,
      resolution,
      weight: readFiniteNumber(edge.weight) ?? null,
      pmi: readFiniteNumber(edge.pmi) ?? null,
      sentenceCount: readInt(edge.sentenceCount) ?? null,
      targetBeliefId: readString(edge.targetBeliefId) ?? null,
      pairKey,
      filePath,
      revision: readString(edge.revision) ?? ctx.revision,
      locator,
      startLine,
      endLine,
      quote: readString(edge.quote) ?? readString(edge.metadata?.quote) ?? null,
      contentHash: readString(edge.contentHash) ?? (ctx.contentHash || null),
      metadataJson: metadataJsonOrNull(edge.metadata),
      createdAt: recordedAt,
    });
    count += 1;
  }
  return count;
}

interface MentionAccumulator {
  displayName: string;
  sentenceCount: number;
  firstSentenceIndex: number;
}

interface PairAccumulator {
  leftName: string;
  rightName: string;
  leftDisplay: string;
  rightDisplay: string;
  sentenceCount: number;
  firstSentenceIndex: number;
}

function isPromotableMention(mention: {
  normalizedName: string;
  displayName: string;
}): boolean {
  if (!isPromotableMentionName(mention.normalizedName)) return false;
  return !isNoiseAutoEntity(mention.normalizedName);
}

function ensureAutoEntityPromoted(
  db: DatabaseHandle,
  scopeId: string,
  normalizedName: string,
  displayName: string,
  createdAt: number,
): { id: string; created: boolean } {
  const fallbackId = autoEntityId(scopeId, normalizedName);
  if (!tableExists(db, "entities")) return { id: fallbackId, created: false };
  const existing = db
    .prepare(
      `SELECT id FROM entities
       WHERE scope_id = ? AND normalized_name = ? AND COALESCE(kind, '') = 'auto'
       ORDER BY id ASC LIMIT 1`,
    )
    .get<{ id: string }>(scopeId, normalizedName);
  if (existing) return { id: existing.id, created: false };
  const byId = db
    .prepare("SELECT id FROM entities WHERE scope_id = ? AND id = ?")
    .get<{ id: string }>(scopeId, fallbackId);
  if (byId) return { id: fallbackId, created: false };
  db.prepare(
    `INSERT OR IGNORE INTO entities
     (id, scope_id, name, normalized_name, kind, created_at, created_by)
     VALUES (?, ?, ?, ?, 'auto', ?, ?)`,
  ).run(
    ...bindParams([
      fallbackId,
      scopeId,
      displayName || normalizedName,
      normalizedName,
      createdAt,
      AUTO_ENTITY_CREATED_BY,
    ]),
  );
  return { id: fallbackId, created: true };
}

function resolveAutoEntityId(db: DatabaseHandle, scopeId: string, normalizedName: string): string {
  if (tableExists(db, "entities")) {
    const existing = db
      .prepare(
        `SELECT id FROM entities
         WHERE scope_id = ? AND normalized_name = ? AND COALESCE(kind, '') = 'auto'
         ORDER BY id ASC LIMIT 1`,
      )
      .get<{ id: string }>(scopeId, normalizedName);
    if (existing) return existing.id;
  }
  return autoEntityId(scopeId, normalizedName);
}

function writeSentenceStats(
  db: DatabaseHandle,
  ctx: EvidenceContext,
  content: string,
  options: ResolvedMentionOptions,
): { statRows: number; mentionNames: string[]; emittedMentionNames: string[]; pairKeys: string[] } {
  const spans = splitIntoSentences(content);
  if (spans.length === 0) {
    return { statRows: 0, mentionNames: [], emittedMentionNames: [], pairKeys: [] };
  }

  const locatorBase = ctx.locator ?? `evidence:${ctx.evidenceId}`;
  const windows: Array<{
    firstSentenceIndex: number;
    entities: Map<string, string>;
  }> = [];
  for (
    let start = 0;
    start < spans.length && windows.length < options.maxWindowsPerEvidence;
    start += options.sentenceWindow
  ) {
    const group = spans.slice(start, start + options.sentenceWindow);
    const text = group.map((span) => span.text).join("\n");
    if (text.trim().length === 0) continue;
    const entities = new Map<string, string>();
    for (const mention of extractAutoEntities(text)) {
      if (!isPromotableMention(mention)) continue;
      if (entities.has(mention.normalizedName)) continue;
      entities.set(mention.normalizedName, mention.displayName);
      if (entities.size >= options.maxMentionsPerWindow) break;
    }
    windows.push({
      firstSentenceIndex: group[0]?.index ?? start,
      entities,
    });
  }
  if (windows.length === 0) {
    return { statRows: 0, mentionNames: [], emittedMentionNames: [], pairKeys: [] };
  }

  const mentions = new Map<string, MentionAccumulator>();
  const pairs = new Map<string, PairAccumulator>();
  for (const window of windows) {
    const names = [...window.entities.keys()].sort();
    for (const name of names) {
      const displayName = window.entities.get(name) as string;
      const existing = mentions.get(name);
      if (existing) {
        existing.sentenceCount += 1;
        if (window.firstSentenceIndex < existing.firstSentenceIndex) {
          existing.firstSentenceIndex = window.firstSentenceIndex;
        }
      } else {
        mentions.set(name, {
          displayName,
          sentenceCount: 1,
          firstSentenceIndex: window.firstSentenceIndex,
        });
      }
    }
    for (let i = 0; i < names.length; i += 1) {
      const left = names[i] as string;
      for (let j = i + 1; j < names.length; j += 1) {
        const right = names[j] as string;
        const key = pairKeyFor(left, right);
        const existing = pairs.get(key);
        if (existing) {
          existing.sentenceCount += 1;
          if (window.firstSentenceIndex < existing.firstSentenceIndex) {
            existing.firstSentenceIndex = window.firstSentenceIndex;
          }
        } else {
          pairs.set(key, {
            leftName: left,
            rightName: right,
            leftDisplay: window.entities.get(left) as string,
            rightDisplay: window.entities.get(right) as string,
            sentenceCount: 1,
            firstSentenceIndex: window.firstSentenceIndex,
          });
        }
      }
    }
  }

  let statRows = 0;
  upsertSentenceStat(db, {
    scopeId: ctx.scopeId,
    evidenceId: ctx.evidenceId,
    statKind: "sentence",
    leftName: "",
    rightName: "",
    pairKey: "",
    leftDisplay: "",
    rightDisplay: "",
    sentenceCount: windows.length,
    firstSentenceIndex: 0,
    pmi: null,
    filePath: ctx.filePath,
    revision: ctx.revision,
    locator: `${locatorBase}#sentence=0`,
    updatedAt: ctx.recordedAt,
  });
  statRows += 1;

  const mentionNames = [...mentions.keys()].sort();
  const emittedMentions = mentionNames.slice(0, options.maxMentionsPerEvidence);
  const emittedMentionSet = new Set(emittedMentions);
  for (const name of emittedMentions) {
    const entry = mentions.get(name) as MentionAccumulator;
    const locator = `${locatorBase}#sentence=${entry.firstSentenceIndex}`;
    upsertSentenceStat(db, {
      scopeId: ctx.scopeId,
      evidenceId: ctx.evidenceId,
      statKind: "mention",
      leftName: name,
      rightName: "",
      pairKey: name,
      leftDisplay: entry.displayName,
      rightDisplay: "",
      sentenceCount: entry.sentenceCount,
      firstSentenceIndex: entry.firstSentenceIndex,
      pmi: null,
      filePath: ctx.filePath,
      revision: ctx.revision,
      locator,
      updatedAt: ctx.recordedAt,
    });
    statRows += 1;
    const promoted = options.syncVisible
      ? ensureAutoEntityPromoted(
          db,
          ctx.scopeId,
          name,
          entry.displayName,
          ctx.recordedAt,
        )
      : {
          id: resolveAutoEntityId(db, ctx.scopeId, name),
          created: false,
        };
    upsertProjectedEntity(db, {
      scopeId: ctx.scopeId,
      evidenceId: ctx.evidenceId,
      entityId: promoted.id,
      entityClass: "auto_entity",
      entityKind: "auto",
      qualifiedName: name,
      displayName: entry.displayName,
      filePath: ctx.filePath,
      revision: ctx.revision,
      locator,
      startLine: null,
      endLine: null,
      contentHash: ctx.contentHash || null,
      metadataJson: null,
      createdAt: ctx.recordedAt,
    });
  }

  const pairKeys = [...pairs.entries()]
    .filter(([, entry]) =>
      emittedMentionSet.has(entry.leftName) && emittedMentionSet.has(entry.rightName),
    )
    .sort((left, right) =>
      right[1].sentenceCount - left[1].sentenceCount ||
      (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0),
    )
    .slice(0, options.maxPairsPerEvidence)
    .map(([key]) => key)
    .sort();
  for (const key of pairKeys) {
    const entry = pairs.get(key) as PairAccumulator;
    upsertSentenceStat(db, {
      scopeId: ctx.scopeId,
      evidenceId: ctx.evidenceId,
      statKind: "pair",
      leftName: entry.leftName,
      rightName: entry.rightName,
      pairKey: key,
      leftDisplay: entry.leftDisplay,
      rightDisplay: entry.rightDisplay,
      sentenceCount: entry.sentenceCount,
      firstSentenceIndex: entry.firstSentenceIndex,
      pmi: null,
      filePath: ctx.filePath,
      revision: ctx.revision,
      locator: `${locatorBase}#sentence=${entry.firstSentenceIndex}`,
      updatedAt: ctx.recordedAt,
    });
    statRows += 1;
  }

  return { statRows, mentionNames, emittedMentionNames: emittedMentions, pairKeys };
}

const SQL_IN_CHUNK_SIZE = 200;

function readEvidenceWeakTouch(
  db: DatabaseHandle,
  scopeId: string,
  evidenceId: string,
): { pairKeys: string[]; mentionNames: string[] } {
  const pairKeys = new Set<string>();
  const mentionNames = new Set<string>();
  const ready = projectedTablesReady.has(db);
  if (ready || tableExists(db, "sentence_pair_stats")) {
    const statRows = db
      .prepare(
        `SELECT stat_kind, left_name, right_name, pair_key
         FROM sentence_pair_stats
         WHERE scope_id = ? AND evidence_id = ?`,
      )
      .all<{ stat_kind: string; left_name: string; right_name: string; pair_key: string }>(
        scopeId,
        evidenceId,
      );
    for (const row of statRows) {
      if (row.stat_kind === "mention" && row.left_name) {
        mentionNames.add(row.left_name);
      } else if (row.stat_kind === "pair" && row.pair_key) {
        pairKeys.add(row.pair_key);
        if (row.left_name) mentionNames.add(row.left_name);
        if (row.right_name) mentionNames.add(row.right_name);
      }
    }
  }
  // Query strictly by `(scope_id, evidence_id)` (the leading PRIMARY KEY
  // columns) and filter `edge_class` / `entity_class` in JS so SQLite never
  // chooses the scope-wide `(scope_id, edge_class)` / `(scope_id, entity_class)`
  // index and scans O(scope) rows on every write.
  if (ready || tableExists(db, "projected_code_edges")) {
    const edgeRows = db
      .prepare(
        `SELECT edge_class, pair_key
         FROM projected_code_edges
         WHERE scope_id = ? AND evidence_id = ?`,
      )
      .all<{ edge_class: string; pair_key: string | null }>(scopeId, evidenceId);
    for (const row of edgeRows) {
      if (row.edge_class !== "weak_cooccurrence") continue;
      if (row.pair_key) {
        pairKeys.add(row.pair_key);
        const parsed = parsePairKey(row.pair_key);
        if (parsed) {
          mentionNames.add(parsed[0]);
          mentionNames.add(parsed[1]);
        }
      }
    }
  }
  if (ready || tableExists(db, "projected_code_entities")) {
    const entityRows = db
      .prepare(
        `SELECT entity_class, qualified_name
         FROM projected_code_entities
         WHERE scope_id = ? AND evidence_id = ?`,
      )
      .all<{ entity_class: string; qualified_name: string }>(scopeId, evidenceId);
    for (const row of entityRows) {
      if (row.entity_class === "auto_entity" && row.qualified_name) {
        mentionNames.add(row.qualified_name);
      }
    }
  }
  return {
    pairKeys: [...pairKeys].sort(),
    mentionNames: [...mentionNames].sort(),
  };
}

/**
 * Recomputes `entity_degrees` once per sweep for all affected entities using
 * one `UNION ALL` + `GROUP BY` query per chunk over the two covering indexes
 * `(scope_id, from_entity_id)` and `(scope_id, to_entity_id)` instead of
 * issuing two `COUNT(*)` queries per relation row.
 */
function syncEntityDegreesBatch(
  db: DatabaseHandle,
  scopeId: string,
  entityIds: ReadonlySet<string>,
): void {
  if (entityIds.size === 0) return;
  if (!tableExists(db, "relations") || !tableExists(db, "entity_degrees")) return;
  const ids = [...entityIds].filter((id) => id.length > 0).sort();
  if (ids.length === 0) return;
  const upsert = db.prepare(
    `INSERT INTO entity_degrees (scope_id, entity_id, degree)
     VALUES (?, ?, ?)
     ON CONFLICT(scope_id, entity_id) DO UPDATE SET degree = excluded.degree`,
  );
  const remove = db.prepare(
    "DELETE FROM entity_degrees WHERE scope_id = ? AND entity_id = ?",
  );
  for (let start = 0; start < ids.length; start += SQL_IN_CHUNK_SIZE) {
    const chunk = ids.slice(start, start + SQL_IN_CHUNK_SIZE);
    const marks = placeholders(chunk.length);
    const rows = db
      .prepare(
        `SELECT entity_id, COUNT(*) AS degree FROM (
           SELECT from_entity_id AS entity_id FROM relations
            WHERE scope_id = ? AND from_entity_id IN (${marks})
           UNION ALL
           SELECT to_entity_id AS entity_id FROM relations
            WHERE scope_id = ? AND to_entity_id IN (${marks})
         )
         GROUP BY entity_id`,
      )
      .all<{ entity_id: string; degree: number }>(scopeId, ...chunk, scopeId, ...chunk);
    const counts = new Map<string, number>();
    for (const row of rows) {
      counts.set(row.entity_id, Number(row.degree ?? 0));
    }
    for (const entityId of chunk) {
      const degree = counts.get(entityId) ?? 0;
      if (degree > 0) {
        upsert.run(...bindParams([scopeId, entityId, degree]));
      } else {
        remove.run(...bindParams([scopeId, entityId]));
      }
    }
  }
}

interface WeakPairRow {
  evidence_id: string;
  sentence_count: number;
  first_sentence_index: number | null;
  file_path: string;
  revision: string;
  locator: string;
  updated_at: number;
}

function removeWeakPair(
  db: DatabaseHandle,
  scopeId: string,
  pairKey: string,
  leftName: string,
  rightName: string,
  syncVisible = true,
  affectedDegreeIds?: Set<string>,
): void {
  db.prepare(
    `DELETE FROM projected_code_edges
     WHERE scope_id = ? AND edge_class = 'weak_cooccurrence' AND pair_key = ?`,
  ).run(...bindParams([scopeId, pairKey]));
  if (!syncVisible || !tableExists(db, "relations")) return;
  const leftId = resolveAutoEntityId(db, scopeId, leftName);
  const rightId = resolveAutoEntityId(db, scopeId, rightName);
  const relationId = autoRelationId(scopeId, leftName, rightName);
  const deleted = db
    .prepare(
      `DELETE FROM relations
       WHERE scope_id = ? AND predicate = 'co_occurs'
         AND ((from_entity_id = ? AND to_entity_id = ?) OR id = ?)`,
    )
    .run(...bindParams([scopeId, leftId, rightId, relationId]));
  if (Number(deleted.changes ?? 0) > 0) {
    if (affectedDegreeIds) {
      affectedDegreeIds.add(leftId);
      affectedDegreeIds.add(rightId);
    } else {
      syncEntityDegreesBatch(db, scopeId, new Set([leftId, rightId]));
    }
  }
}

function syncQualifiedWeakPair(
  db: DatabaseHandle,
  scopeId: string,
  pairKey: string,
  leftName: string,
  rightName: string,
  leftDisplay: string,
  rightDisplay: string,
  pairCount: number,
  pmi: number,
  syncVisible = true,
  affectedDegreeIds?: Set<string>,
  incremental?: {
    alreadyQualified: boolean;
    affectedEvidenceIds: readonly string[];
    firstTs: number | null;
  },
): void {
  const leftId = resolveAutoEntityId(db, scopeId, leftName);
  const rightId = resolveAutoEntityId(db, scopeId, rightName);
  const fromDisplay = leftDisplay || leftName;
  const toDisplay = rightDisplay || rightName;
  const useIncremental =
    incremental !== undefined && incremental.alreadyQualified;

  let rows: WeakPairRow[];
  if (useIncremental) {
    // Pair is already materialized in `projected_code_edges`: update shared
    // aggregate fields in place (zero secondary-index churn) and only insert
    // rows for the newly touched evidence records.
    db.prepare(
      `UPDATE projected_code_edges
          SET weight = ?, pmi = ?, sentence_count = ?,
              from_qualified_name = ?, to_qualified_name = ?
        WHERE scope_id = ? AND edge_class = 'weak_cooccurrence' AND pair_key = ?
          AND (weight IS NOT ? OR pmi IS NOT ? OR sentence_count IS NOT ?
               OR from_qualified_name IS NOT ? OR to_qualified_name IS NOT ?)`,
    ).run(
      ...bindParams([
        pairCount,
        pmi,
        pairCount,
        fromDisplay,
        toDisplay,
        scopeId,
        pairKey,
        pairCount,
        pmi,
        pairCount,
        fromDisplay,
        toDisplay,
      ]),
    );
    rows = [];
    const evIds = incremental.affectedEvidenceIds;
    for (let start = 0; start < evIds.length; start += SQL_IN_CHUNK_SIZE) {
      const chunk = evIds.slice(start, start + SQL_IN_CHUNK_SIZE);
      const chunkRows = db
        .prepare(
          `SELECT evidence_id, sentence_count, first_sentence_index, file_path,
                  revision, locator, updated_at
           FROM sentence_pair_stats
           WHERE scope_id = ? AND evidence_id IN (${placeholders(chunk.length)})
             AND +stat_kind = 'pair' AND +pair_key = ?
           ORDER BY evidence_id ASC`,
        )
        .all<WeakPairRow>(scopeId, ...chunk, pairKey);
      rows.push(...chunkRows);
    }
  } else {
    db.prepare(
      `DELETE FROM projected_code_edges
       WHERE scope_id = ? AND edge_class = 'weak_cooccurrence' AND pair_key = ?`,
    ).run(...bindParams([scopeId, pairKey]));
    rows = db
      .prepare(
        `SELECT evidence_id, sentence_count, first_sentence_index, file_path,
                revision, locator, updated_at
         FROM sentence_pair_stats
         WHERE scope_id = ? AND stat_kind = 'pair' AND pair_key = ?
         ORDER BY evidence_id ASC`,
      )
      .all<WeakPairRow>(scopeId, pairKey);
    if (rows.length === 0) return;
  }

  for (const row of rows) {
    const edgeId = `pe_weak_${sha256Hex(
      `${scopeId}\u0000${row.evidence_id}\u0000${leftName}\u0000${rightName}`,
    ).slice(0, 24)}`;
    upsertProjectedEdge(db, {
      scopeId,
      evidenceId: row.evidence_id,
      edgeId,
      edgeClass: "weak_cooccurrence",
      predicate: WEAK_COOCCURRENCE_PREDICATE,
      fromEntityId: leftId,
      toEntityId: rightId,
      fromQualifiedName: fromDisplay,
      toQualifiedName: toDisplay,
      resolution: "unresolved",
      weight: pairCount,
      pmi,
      sentenceCount: pairCount,
      targetBeliefId: null,
      pairKey,
      filePath: readString(row.file_path) ?? `evidence:${row.evidence_id}`,
      revision: row.revision ?? "",
      locator: readString(row.locator) ?? `evidence:${row.evidence_id}`,
      startLine: readInt(row.first_sentence_index) ?? null,
      endLine: null,
      quote: null,
      contentHash: null,
      metadataJson: metadataJsonOrNull({
        localSentenceCount: Number(row.sentence_count),
        entityNames: [leftName, rightName],
      }),
      createdAt: Number(row.updated_at),
    });
  }

  if (syncVisible && tableExists(db, "relations")) {
    const createdAt =
      incremental?.firstTs !== undefined && incremental.firstTs !== null
        ? Number(incremental.firstTs)
        : rows.length > 0
          ? Math.min(...rows.map((row) => Number(row.updated_at)))
          : 0;
    const relationId = autoRelationId(scopeId, leftName, rightName);
    db.prepare(
      `INSERT OR IGNORE INTO relations
       (id, scope_id, from_entity_id, to_entity_id, predicate, belief_id, weight, created_at)
       VALUES (?, ?, ?, ?, 'co_occurs', NULL, ?, ?)`,
    ).run(...bindParams([relationId, scopeId, leftId, rightId, pairCount, createdAt]));
    db.prepare(
      `UPDATE relations SET weight = ?
       WHERE scope_id = ? AND from_entity_id = ? AND to_entity_id = ? AND predicate = 'co_occurs'`,
    ).run(...bindParams([pairCount, scopeId, leftId, rightId]));
    if (affectedDegreeIds) {
      affectedDegreeIds.add(leftId);
      affectedDegreeIds.add(rightId);
    } else {
      syncEntityDegreesBatch(db, scopeId, new Set([leftId, rightId]));
    }
  }
}

interface MentionAggregateRow {
  name: string;
  display: string | null;
  count: number;
  first_ts: number | null;
}

interface PairAggregateRow {
  pair_key: string;
  left_name: string;
  right_name: string;
  left_display: string | null;
  right_display: string | null;
  pair_count: number;
  first_ts: number | null;
}

function loadMentionAggregatesForNames(
  db: DatabaseHandle,
  scopeId: string,
  names: readonly string[],
): MentionAggregateRow[] {
  if (names.length === 0) return [];
  const out: MentionAggregateRow[] = [];
  for (let start = 0; start < names.length; start += SQL_IN_CHUNK_SIZE) {
    const chunk = names.slice(start, start + SQL_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `SELECT left_name AS name, MAX(left_display) AS display,
                SUM(sentence_count) AS count, MIN(updated_at) AS first_ts
         FROM sentence_pair_stats
         WHERE scope_id = ? AND stat_kind = 'mention' AND left_name IN (${placeholders(chunk.length)})
         GROUP BY left_name
         ORDER BY left_name ASC`,
      )
      .all<MentionAggregateRow>(scopeId, ...chunk);
    out.push(...rows);
  }
  return out;
}

function loadPairAggregatesForKeys(
  db: DatabaseHandle,
  scopeId: string,
  keys: readonly string[],
): PairAggregateRow[] {
  if (keys.length === 0) return [];
  const out: PairAggregateRow[] = [];
  for (let start = 0; start < keys.length; start += SQL_IN_CHUNK_SIZE) {
    const chunk = keys.slice(start, start + SQL_IN_CHUNK_SIZE);
    const rows = db
      .prepare(
        `SELECT pair_key, left_name, right_name,
                MAX(left_display) AS left_display, MAX(right_display) AS right_display,
                SUM(sentence_count) AS pair_count, MIN(updated_at) AS first_ts
         FROM sentence_pair_stats
         WHERE scope_id = ? AND stat_kind = 'pair' AND pair_key IN (${placeholders(chunk.length)})
         GROUP BY pair_key, left_name, right_name
         ORDER BY pair_key ASC`,
      )
      .all<PairAggregateRow>(scopeId, ...chunk);
    out.push(...rows);
  }
  return out;
}

function pruneProjectedAutoEntities(
  db: DatabaseHandle,
  scopeId: string,
  affectedEvidenceIds?: readonly string[],
): void {
  if (affectedEvidenceIds !== undefined) {
    if (affectedEvidenceIds.length === 0) return;
    for (let start = 0; start < affectedEvidenceIds.length; start += SQL_IN_CHUNK_SIZE) {
      const chunk = affectedEvidenceIds.slice(start, start + SQL_IN_CHUNK_SIZE);
      db.prepare(
        `DELETE FROM projected_code_entities
         WHERE scope_id = ? AND evidence_id IN (${placeholders(chunk.length)})
           AND +entity_class = 'auto_entity'
           AND NOT EXISTS (
             SELECT 1 FROM sentence_pair_stats s
             WHERE s.scope_id = projected_code_entities.scope_id
               AND s.evidence_id = projected_code_entities.evidence_id
               AND s.stat_kind = 'mention'
               AND s.left_name = projected_code_entities.qualified_name
           )`,
      ).run(...bindParams([scopeId, ...chunk]));
    }
    return;
  }
  db.prepare(
    `DELETE FROM projected_code_entities
     WHERE scope_id = ? AND entity_class = 'auto_entity'
       AND NOT EXISTS (
         SELECT 1 FROM sentence_pair_stats s
         WHERE s.scope_id = projected_code_entities.scope_id
           AND s.evidence_id = projected_code_entities.evidence_id
           AND s.stat_kind = 'mention'
           AND s.left_name = projected_code_entities.qualified_name
       )`,
  ).run(...bindParams([scopeId]));
}

function pruneOrphanVisibleAutoEntities(
  db: DatabaseHandle,
  scopeId: string,
  autoEntities: ReadonlyArray<{ id: string; normalized_name: string }>,
  mentionCounts: ReadonlyMap<string, number>,
): void {
  if (autoEntities.length === 0) return;
  const hasAutoLinks = tableExists(db, "auto_entity_links");
  const hasEntityLinks = tableExists(db, "entity_links");
  const hasRelations = tableExists(db, "relations");
  const hasDegrees = tableExists(db, "entity_degrees");
  const checkAutoLink = hasAutoLinks
    ? db.prepare(
        "SELECT 1 AS present FROM auto_entity_links WHERE scope_id = ? AND normalized_name = ? LIMIT 1",
      )
    : undefined;
  const checkRelFrom = hasRelations
    ? db.prepare(
        "SELECT 1 AS present FROM relations WHERE scope_id = ? AND from_entity_id = ? LIMIT 1",
      )
    : undefined;
  const checkRelTo = hasRelations
    ? db.prepare(
        "SELECT 1 AS present FROM relations WHERE scope_id = ? AND to_entity_id = ? LIMIT 1",
      )
    : undefined;
  const checkEntityLink = hasEntityLinks
    ? db.prepare(
        "SELECT 1 AS present FROM entity_links WHERE scope_id = ? AND entity_id = ? LIMIT 1",
      )
    : undefined;
  const delDegree = hasDegrees
    ? db.prepare("DELETE FROM entity_degrees WHERE scope_id = ? AND entity_id = ?")
    : undefined;
  const delEntity = db.prepare("DELETE FROM entities WHERE scope_id = ? AND id = ?");
  for (const entity of autoEntities) {
    if ((mentionCounts.get(entity.normalized_name) ?? 0) > 0) continue;
    if (checkAutoLink?.get<{ present: number }>(scopeId, entity.normalized_name)) continue;
    if (
      checkRelFrom?.get<{ present: number }>(scopeId, entity.id) ||
      checkRelTo?.get<{ present: number }>(scopeId, entity.id)
    ) {
      continue;
    }
    if (checkEntityLink?.get<{ present: number }>(scopeId, entity.id)) continue;
    delDegree?.run(...bindParams([scopeId, entity.id]));
    delEntity.run(...bindParams([scopeId, entity.id]));
  }
}

function hasAnyRowInScope(db: DatabaseHandle, sql: string, scopeId: string): boolean {
  return Boolean(db.prepare(sql).get<{ present: number }>(scopeId));
}

/**
 * Reconciles the weak co-occurrence projection of one scope from stored
 * sentence statistics. Called only on the write path — never from a read
 * helper.
 *
 * When `affectedEvidenceIds` / `affectedPairKeys` / `affectedMentionNames` are
 * provided (as on every governed write, batch write, forget and supersede),
 * reconciliation is strictly proportional to the write rather than to the
 * scope, and `syncVisible: false` never reads or mutates `relations`,
 * `entities`, or `entity_degrees`.
 */
export function reconcileWeakProjectionForScope(
  target: ProjectionTarget,
  scopeId: string,
  options?: SentencePairPromotionOptions,
): { qualifiedPairs: number; promotedEdges: number } {
  const db = resolveDb(target);
  if (!tableExists(db, "sentence_pair_stats")) return { qualifiedPairs: 0, promotedEdges: 0 };
  const resolved = resolveMentionOptions(options);
  const isIncremental =
    options?.affectedPairKeys !== undefined ||
    options?.affectedMentionNames !== undefined ||
    options?.affectedEvidenceIds !== undefined;

  const affectedEvidenceIds =
    options?.affectedEvidenceIds !== undefined
      ? [...new Set(options.affectedEvidenceIds.filter((id) => id.length > 0))].sort()
      : undefined;
  const affectedPairSet = new Set(
    (options?.affectedPairKeys ?? []).filter((key) => key.length > 0),
  );
  const affectedMentionSet = new Set(
    (options?.affectedMentionNames ?? []).filter((name) => name.length > 0),
  );

  const hasLegacyAutoKg =
    resolved.syncVisible &&
    tableExists(db, "auto_entity_links") &&
    hasAnyRowInScope(
      db,
      "SELECT 1 AS present FROM auto_entity_links WHERE scope_id = ? LIMIT 1",
      scopeId,
    );

  if (!isIncremental) {
    const hasStats = hasAnyRowInScope(
      db,
      "SELECT 1 AS present FROM sentence_pair_stats WHERE scope_id = ? LIMIT 1",
      scopeId,
    );
    const hasWeakEdges = hasAnyRowInScope(
      db,
      "SELECT 1 AS present FROM projected_code_edges WHERE scope_id = ? AND edge_class = 'weak_cooccurrence' LIMIT 1",
      scopeId,
    );
    const hasAutoProjected = hasAnyRowInScope(
      db,
      "SELECT 1 AS present FROM projected_code_entities WHERE scope_id = ? AND entity_class = 'auto_entity' LIMIT 1",
      scopeId,
    );
    if (!hasStats && !hasWeakEdges && !hasAutoProjected) {
      if (!resolved.syncVisible || options?.allowVisibleOrphanSweep !== true || hasLegacyAutoKg) {
        return { qualifiedPairs: 0, promotedEdges: 0 };
      }
    }
  }

  const existingEdges = db
    .prepare(
      `SELECT DISTINCT pair_key, from_qualified_name AS left_name, to_qualified_name AS right_name
       FROM projected_code_edges
       WHERE scope_id = ? AND edge_class = 'weak_cooccurrence' AND pair_key IS NOT NULL`,
    )
    .all<{ pair_key: string; left_name: string | null; right_name: string | null }>(scopeId);
  const existingKeys = new Map(existingEdges.map((row) => [row.pair_key, row]));

  const affectedDegreeIds = new Set<string>();
  const mentionCounts = new Map<string, number>();
  let pairByKey: Map<string, PairAggregateRow>;
  let allKeys: Set<string>;

  if (isIncremental) {
    allKeys = new Set<string>([...affectedPairSet, ...existingKeys.keys()]);
    if (allKeys.size === 0 && affectedMentionSet.size === 0) {
      pruneProjectedAutoEntities(db, scopeId, affectedEvidenceIds);
      return { qualifiedPairs: 0, promotedEdges: 0 };
    }
    const neededMentions = new Set<string>(affectedMentionSet);
    for (const key of allKeys) {
      const names = parsePairKey(key);
      if (names) {
        neededMentions.add(names[0]);
        neededMentions.add(names[1]);
      } else {
        const existing = existingKeys.get(key);
        if (existing?.left_name) neededMentions.add(existing.left_name);
        if (existing?.right_name) neededMentions.add(existing.right_name);
      }
    }
    const mentionRows = loadMentionAggregatesForNames(db, scopeId, [...neededMentions].sort());
    for (const row of mentionRows) {
      const count = Number(row.count ?? 0);
      mentionCounts.set(row.name, count);
      if (resolved.syncVisible && count > 0) {
        ensureAutoEntityPromoted(
          db,
          scopeId,
          row.name,
          readString(row.display) ?? row.name,
          Number(row.first_ts ?? 0),
        );
      }
    }
    const pairRows = loadPairAggregatesForKeys(db, scopeId, [...allKeys].sort());
    pairByKey = new Map(pairRows.map((row) => [row.pair_key, row]));
    for (const row of pairRows) {
      if (!mentionCounts.has(row.left_name) || !mentionCounts.has(row.right_name)) {
        const missing = [row.left_name, row.right_name].filter((name) => !mentionCounts.has(name));
        for (const extra of loadMentionAggregatesForNames(db, scopeId, missing)) {
          mentionCounts.set(extra.name, Number(extra.count ?? 0));
        }
      }
    }
  } else {
    const mentionRows = db
      .prepare(
        `SELECT left_name AS name, MAX(left_display) AS display,
                SUM(sentence_count) AS count, MIN(updated_at) AS first_ts
         FROM sentence_pair_stats
         WHERE scope_id = ? AND stat_kind = 'mention'
         GROUP BY left_name ORDER BY left_name ASC`,
      )
      .all<MentionAggregateRow>(scopeId);
    for (const row of mentionRows) {
      mentionCounts.set(row.name, Number(row.count ?? 0));
      if (resolved.syncVisible) {
        ensureAutoEntityPromoted(
          db,
          scopeId,
          row.name,
          readString(row.display) ?? row.name,
          Number(row.first_ts ?? 0),
        );
      }
    }
    const pairRows = db
      .prepare(
        `SELECT pair_key, left_name, right_name,
                MAX(left_display) AS left_display, MAX(right_display) AS right_display,
                SUM(sentence_count) AS pair_count, MIN(updated_at) AS first_ts
         FROM sentence_pair_stats
         WHERE scope_id = ? AND stat_kind = 'pair'
         GROUP BY pair_key, left_name, right_name
         ORDER BY pair_key ASC`,
      )
      .all<PairAggregateRow>(scopeId);
    pairByKey = new Map(pairRows.map((row) => [row.pair_key, row]));
    allKeys = new Set<string>([...pairByKey.keys(), ...existingKeys.keys()]);
  }

  let totalUnits = 0;
  if (pairByKey.size > 0) {
    const totalRow = db
      .prepare(
        `SELECT COALESCE(SUM(sentence_count), 0) AS n
         FROM sentence_pair_stats WHERE scope_id = ? AND stat_kind = 'sentence'`,
      )
      .get<{ n: number }>(scopeId);
    totalUnits = Number(totalRow?.n ?? 0);
  }

  const updatePmi = db.prepare(
    `UPDATE sentence_pair_stats SET pmi = ?
     WHERE scope_id = ? AND stat_kind = 'pair' AND pair_key = ?
       AND pmi IS NOT ?`,
  );
  let qualifiedPairs = 0;
  const qualifiedKeys = new Set<string>();

  let processKeys = [...allKeys].sort();
  if (
    resolved.maxPairsPerScope !== undefined &&
    allKeys.size > resolved.maxPairsPerScope
  ) {
    const ranked = [...pairByKey.values()]
      .sort(
        (left, right) =>
          Number(right.pair_count ?? 0) - Number(left.pair_count ?? 0) ||
          (left.pair_key < right.pair_key ? -1 : left.pair_key > right.pair_key ? 1 : 0),
      )
      .slice(0, resolved.maxPairsPerScope)
      .map((row) => row.pair_key);
    const selected = new Set(ranked);
    for (const key of existingKeys.keys()) {
      if (selected.has(key)) continue;
      const existing = existingKeys.get(key);
      const names = parsePairKey(key);
      const left = names?.[0] ?? existing?.left_name ?? "";
      const right = names?.[1] ?? existing?.right_name ?? "";
      if (left && right) {
        removeWeakPair(db, scopeId, key, left, right, resolved.syncVisible, affectedDegreeIds);
      }
    }
    processKeys = ranked.sort();
  }

  for (const key of processKeys) {
    const aggregate = pairByKey.get(key);
    if (!aggregate) {
      const existing = existingKeys.get(key);
      const names = parsePairKey(key);
      const left = names?.[0] ?? existing?.left_name ?? "";
      const right = names?.[1] ?? existing?.right_name ?? "";
      if (left && right) {
        removeWeakPair(db, scopeId, key, left, right, resolved.syncVisible, affectedDegreeIds);
      }
      continue;
    }
    const leftName = aggregate.left_name;
    const rightName = aggregate.right_name;
    const pairCount = Number(aggregate.pair_count ?? 0);
    const leftCount = mentionCounts.get(leftName) ?? 0;
    const rightCount = mentionCounts.get(rightName) ?? 0;
    let pmi = 0;
    if (
      pairCount > 0 &&
      totalUnits > 0 &&
      leftCount > 0 &&
      rightCount > 0
    ) {
      pmi = round6(Math.log((pairCount * totalUnits) / (leftCount * rightCount)));
    }
    updatePmi.run(...bindParams([pmi, scopeId, key, pmi]));
    const qualified =
      pairCount >= resolved.minCooccurrence &&
      pmi >= resolved.minPmi &&
      leftCount >= resolved.minEntityMentions &&
      rightCount >= resolved.minEntityMentions;
    if (qualified) {
      qualifiedPairs += 1;
      qualifiedKeys.add(key);
      syncQualifiedWeakPair(
        db,
        scopeId,
        key,
        leftName,
        rightName,
        readString(aggregate.left_display) ?? leftName,
        readString(aggregate.right_display) ?? rightName,
        pairCount,
        pmi,
        resolved.syncVisible,
        affectedDegreeIds,
        isIncremental && affectedEvidenceIds !== undefined
          ? {
              alreadyQualified: existingKeys.has(key),
              affectedEvidenceIds,
              firstTs: aggregate.first_ts,
            }
          : undefined,
      );
    } else {
      removeWeakPair(
        db,
        scopeId,
        key,
        leftName,
        rightName,
        resolved.syncVisible,
        affectedDegreeIds,
      );
    }
  }

  // Drop projected auto entities whose owning evidence no longer has a mention
  // stat (bounded to affected evidence rows in incremental mode).
  pruneProjectedAutoEntities(db, scopeId, isIncremental ? affectedEvidenceIds : undefined);

  // Visible graph cleanup runs ONLY when `syncVisible: true`. Governed engine
  // writes pass `syncVisible: false` and must never touch legacy Auto-KG
  // `relations`, `entities`, or `entity_degrees`.
  if (resolved.syncVisible) {
    if (
      !isIncremental &&
      !hasLegacyAutoKg &&
      tableExists(db, "relations") &&
      tableExists(db, "entities")
    ) {
      // Remove any stale weak relation left behind by a trigger-only scrub or
      // a differently-thresholded pure-p60 build; batch degree updates once.
      const weakRelations = db
        .prepare(
          `SELECT r.id AS id, r.from_entity_id AS from_id, r.to_entity_id AS to_id,
                  ef.normalized_name AS from_name, et.normalized_name AS to_name
           FROM relations r
           LEFT JOIN entities ef ON ef.id = r.from_entity_id AND ef.scope_id = r.scope_id
           LEFT JOIN entities et ON et.id = r.to_entity_id AND et.scope_id = r.scope_id
           WHERE r.scope_id = ? AND r.predicate = 'co_occurs' AND r.id LIKE 'rel_auto_%'
           ORDER BY r.id ASC`,
        )
        .all<{
          id: string;
          from_id: string;
          to_id: string;
          from_name: string | null;
          to_name: string | null;
        }>(scopeId);
      const delRelation = db.prepare("DELETE FROM relations WHERE scope_id = ? AND id = ?");
      for (const row of weakRelations) {
        const left = readString(row.from_name);
        const right = readString(row.to_name);
        const key = left && right ? pairKeyFor(left, right) : undefined;
        if (key && qualifiedKeys.has(key)) continue;
        delRelation.run(...bindParams([scopeId, row.id]));
        affectedDegreeIds.add(row.from_id);
        affectedDegreeIds.add(row.to_id);
      }
    }

    syncEntityDegreesBatch(db, scopeId, affectedDegreeIds);

    if (tableExists(db, "entities")) {
      if (isIncremental) {
        const droppedNames = [...affectedMentionSet]
          .filter((name) => (mentionCounts.get(name) ?? 0) === 0)
          .sort();
        if (droppedNames.length > 0) {
          const candidates: Array<{ id: string; normalized_name: string }> = [];
          for (let start = 0; start < droppedNames.length; start += SQL_IN_CHUNK_SIZE) {
            const chunk = droppedNames.slice(start, start + SQL_IN_CHUNK_SIZE);
            const rows = db
              .prepare(
                `SELECT id, normalized_name FROM entities
                 WHERE scope_id = ? AND COALESCE(kind, '') = 'auto' AND created_by = ?
                   AND normalized_name IN (${placeholders(chunk.length)})
                 ORDER BY normalized_name ASC, id ASC`,
              )
              .all<{ id: string; normalized_name: string }>(
                scopeId,
                AUTO_ENTITY_CREATED_BY,
                ...chunk,
              );
            candidates.push(...rows);
          }
          pruneOrphanVisibleAutoEntities(db, scopeId, candidates, mentionCounts);
        }
      } else if (!hasLegacyAutoKg) {
        const autoEntities = db
          .prepare(
            `SELECT id, normalized_name FROM entities
             WHERE scope_id = ? AND COALESCE(kind, '') = 'auto' AND created_by = ?
             ORDER BY normalized_name ASC, id ASC`,
          )
          .all<{ id: string; normalized_name: string }>(scopeId, AUTO_ENTITY_CREATED_BY);
        pruneOrphanVisibleAutoEntities(db, scopeId, autoEntities, mentionCounts);
      }
    }
  }

  const promotedEdges = Number(
    db
      .prepare(
        `SELECT COUNT(*) AS n FROM projected_code_edges
         WHERE scope_id = ? AND edge_class = 'weak_cooccurrence'`,
      )
      .get<{ n: number }>(scopeId)?.n ?? 0,
  );
  return { qualifiedPairs, promotedEdges };
}

// ---------------------------------------------------------------------------
// Explicit symbol-to-rule grounding
// ---------------------------------------------------------------------------

interface GroundingPair {
  symbolNodeId: string;
  beliefId: string;
}

function collectStringValues(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? [trimmed] : [];
  }
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const entry of value) {
      out.push(...collectStringValues(entry));
    }
    return out;
  }
  if (isRecord(value)) {
    for (const key of ["id", "nodeId", "symbolNodeId", "symbolId", "beliefId", "name"]) {
      const found = readString(value[key]);
      if (found) return [found];
    }
  }
  return [];
}

function firstStringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const values = collectStringValues(record[key]);
    if (values.length > 0) return values[0];
  }
  return undefined;
}

/**
 * Extracts explicit `(symbol, belief)` grounding pairs from a retained
 * evidence record's metadata. Only a record that names both the symbol and
 * the belief is accepted — never a co-occurrence-only prose passage.
 */
export function deriveGroundingPairs(metadata: Record<string, unknown>): GroundingPair[] {
  const pairs = new Map<string, GroundingPair>();
  const push = (symbolRaw: string | undefined, beliefRaw: string | undefined): void => {
    const symbol = readString(symbolRaw);
    const beliefRawValue = readString(beliefRaw);
    if (!symbol || !beliefRawValue) return;
    const symbolNodeId = normalizeSymbolNodeId(symbol);
    const beliefId = beliefRawValue.startsWith("belief:")
      ? beliefRawValue.slice("belief:".length)
      : beliefRawValue;
    if (!beliefId) return;
    pairs.set(`${symbolNodeId}\u0000${beliefId}`, { symbolNodeId, beliefId });
  };

  const symbolKeys = [
    "symbolNodeId",
    "codeSymbolNodeId",
    "symbolId",
    "codeSymbolId",
    "symbol",
    "codeSymbol",
    "fromEntityId",
  ] as const;
  const beliefKeys = [
    "beliefId",
    "ruleBeliefId",
    "decisionBeliefId",
    "policyBeliefId",
    "decisionId",
    "belief",
    "toEntityId",
  ] as const;
  const symbolListKeys = [
    "symbolNodeIds",
    "symbolIds",
    "codeSymbolNodeIds",
    "codeSymbolIds",
    "symbols",
    "citedSymbolIds",
    "groundedSymbolIds",
    "projectedSymbolIds",
  ] as const;
  const beliefListKeys = [
    "beliefIds",
    "citedBeliefIds",
    "groundedBeliefIds",
    "policyBeliefIds",
    "ruleBeliefIds",
    "decisions",
    "decisionIds",
    "beliefs",
    "citedDecisions",
  ] as const;

  const addFromRecord = (record: Record<string, unknown>): void => {
    const symbol = firstStringField(record, symbolKeys);
    const belief = firstStringField(record, beliefKeys);
    if (symbol && belief) push(symbol, belief);
    const symbolLists: string[] = [];
    const beliefLists: string[] = [];
    for (const key of symbolListKeys) {
      if (record[key] !== undefined) symbolLists.push(...collectStringValues(record[key]));
    }
    for (const key of beliefListKeys) {
      if (record[key] !== undefined) beliefLists.push(...collectStringValues(record[key]));
    }
    for (const s of symbolLists) {
      for (const b of beliefLists) push(s, b);
    }
  };

  addFromRecord(metadata);
  const citationKeys = [
    "groundedCitations",
    "explicitGroundings",
    "decisionBindings",
    "groundings",
    "projectedGroundings",
    "explicitBindings",
  ] as const;
  for (const key of citationKeys) {
    const raw = metadata[key];
    if (!Array.isArray(raw)) continue;
    for (const entry of raw) {
      if (isRecord(entry)) addFromRecord(entry);
    }
  }
  for (const containerKey of ["grounding", "grounded", "decisionGrounding", "projectedGrounding"] as const) {
    const container = metadata[containerKey];
    if (isRecord(container)) {
      addFromRecord(container);
      for (const key of citationKeys) {
        const raw = container[key];
        if (!Array.isArray(raw)) continue;
        for (const entry of raw) {
          if (isRecord(entry)) addFromRecord(entry);
        }
      }
    }
  }
  return [...pairs.values()].sort(
    (left, right) =>
      (left.symbolNodeId < right.symbolNodeId ? -1 : left.symbolNodeId > right.symbolNodeId ? 1 : 0) ||
      (left.beliefId < right.beliefId ? -1 : left.beliefId > right.beliefId ? 1 : 0),
  );
}

function groundingCitesPair(
  metadata: Record<string, unknown>,
  symbolNodeId: string,
  beliefId: string,
): boolean {
  const symbolRaw = symbolNodeId.startsWith("code:symbol:")
    ? symbolNodeId.slice("code:symbol:".length)
    : symbolNodeId;
  const beliefRaw = beliefId.startsWith("belief:")
    ? beliefId.slice("belief:".length)
    : beliefId;
  for (const pair of deriveGroundingPairs(metadata)) {
    if (pair.beliefId !== beliefRaw) continue;
    if (pair.symbolNodeId === symbolNodeId) return true;
    if (pair.symbolNodeId.slice("code:symbol:".length) === symbolRaw) return true;
  }
  return false;
}

interface SymbolProjectionRow {
  scope_id: string;
  evidence_id: string;
  entity_id: string;
  entity_class: string;
  qualified_name: string;
  display_name: string;
  file_path: string;
  revision: string;
  locator: string;
  start_line: number | null;
  end_line: number | null;
  content_hash: string | null;
  created_at: number;
}

interface BeliefDbRow {
  id: string;
  scope_id: string;
  kind: string;
  claim_key: string;
  standing: string;
  expired_at: number | null;
  content_hash: string;
}

function bindSymbolToDecisionEvidenceInternal(
  db: DatabaseHandle,
  input: BindSymbolToDecisionInput,
  internal?: {
    metadata?: Record<string, unknown>;
    createdAt?: number;
  },
): BindSymbolToDecisionResult {
  const scopeId = readString(input.scopeId);
  const rawSymbol = readString(input.symbolNodeId);
  const beliefIdRaw = readString(input.beliefId);
  const evidenceId = readString(input.evidenceId);
  const beliefId = beliefIdRaw?.startsWith("belief:")
    ? beliefIdRaw.slice("belief:".length)
    : beliefIdRaw;
  const symbolNodeId = rawSymbol ? normalizeSymbolNodeId(rawSymbol) : "";
  const base = {
    scopeId: scopeId ?? "",
    symbolNodeId,
    beliefId: beliefId ?? "",
    evidenceId: evidenceId ?? "",
  };
  if (!scopeId || !symbolNodeId || !beliefId || !evidenceId) {
    return { bound: false, ...base, reason: "invalid_input" };
  }
  const evidenceRow = loadEvidenceRow(db, evidenceId);
  if (!evidenceRow) return { bound: false, ...base, reason: "evidence_not_found" };
  if (evidenceRow.scope_id !== scopeId) return { bound: false, ...base, reason: "scope_mismatch" };
  if (evidenceRow.status === "retracted") {
    return { bound: false, ...base, reason: "evidence_retracted" };
  }
  if (!tableExists(db, "projected_code_entities")) {
    return { bound: false, ...base, reason: "symbol_not_found" };
  }
  const symbolRow =
    db
      .prepare(
        `SELECT scope_id, evidence_id, entity_id, entity_class, qualified_name,
                display_name, file_path, revision, locator, start_line, end_line,
                content_hash, created_at
         FROM projected_code_entities
         WHERE scope_id = ? AND entity_id = ?
         ORDER BY evidence_id ASC LIMIT 1`,
      )
      .get<SymbolProjectionRow>(scopeId, symbolNodeId) ??
    (() => {
      const other = db
        .prepare(
          "SELECT scope_id FROM projected_code_entities WHERE entity_id = ? ORDER BY scope_id ASC LIMIT 1",
        )
        .get<{ scope_id: string }>(symbolNodeId);
      if (other && other.scope_id !== scopeId) {
        return { scopeMismatch: true } as const;
      }
      return undefined;
    })();
  if (symbolRow && "scopeMismatch" in symbolRow) {
    return { bound: false, ...base, reason: "scope_mismatch" };
  }
  if (!symbolRow) {
    return { bound: false, ...base, reason: "symbol_not_found" };
  }
  const symbol = symbolRow as SymbolProjectionRow;
  if (!tableExists(db, "beliefs")) return { bound: false, ...base, reason: "belief_not_found" };
  const belief = db
    .prepare(
      `SELECT id, scope_id, kind, claim_key, standing, expired_at, content_hash
       FROM beliefs WHERE id = ?`,
    )
    .get<BeliefDbRow>(beliefId);
  if (!belief) return { bound: false, ...base, reason: "belief_not_found" };
  if (belief.scope_id !== scopeId) return { bound: false, ...base, reason: "scope_mismatch" };
  if (
    belief.standing === "retracted" ||
    belief.standing === "superseded" ||
    belief.expired_at !== null
  ) {
    return { bound: false, ...base, reason: "belief_inactive" };
  }
  const metadata =
    internal?.metadata ??
    parseMetadataJson(evidenceRow.metadata_json);
  if (!groundingCitesPair(metadata, symbolNodeId, beliefId)) {
    return { bound: false, ...base, reason: "evidence_not_grounded" };
  }

  const filePath =
    readString(symbol.file_path) ??
    readString(metadata.gitPath) ??
    readString(metadata.filePath) ??
    readString(evidenceRow.source_uri) ??
    `evidence:${evidenceId}`;
  const revision =
    readString(symbol.revision) ??
    readString(metadata.gitCommit) ??
    readString(metadata.revision) ??
    readString(metadata.commit) ??
    readString(evidenceRow.content_hash) ??
    "";
  const locator =
    readString(input.locator) ??
    `${readString(symbol.locator) ?? `evidence:${evidenceId}`}@evidence:${evidenceId}`;
  const edgeId = `pe_bind_${sha256Hex(
    `${scopeId}\u0000${evidenceId}\u0000${symbolNodeId}\u0000${beliefId}\u0000${DECISION_BINDING_PREDICATE}`,
  ).slice(0, 24)}`;
  const createdAt =
    readFiniteNumber(internal?.createdAt) ??
    readFiniteNumber(input.now) ??
    Number(evidenceRow.recorded_at ?? symbol.created_at ?? 0);
  upsertProjectedEdge(db, {
    scopeId,
    evidenceId,
    edgeId,
    edgeClass: "explicit_decision_binding",
    predicate: DECISION_BINDING_PREDICATE,
    fromEntityId: symbolNodeId,
    toEntityId: `belief:${beliefId}`,
    fromQualifiedName: readString(symbol.qualified_name) ?? symbolNodeId,
    toQualifiedName: readString(belief.claim_key) ?? beliefId,
    resolution: "resolved",
    weight: 1,
    pmi: null,
    sentenceCount: null,
    targetBeliefId: beliefId,
    pairKey: null,
    filePath,
    revision,
    locator,
    startLine: readInt(symbol.start_line) ?? null,
    endLine: readInt(symbol.end_line) ?? null,
    quote: readString(metadata.quote) ?? null,
    contentHash: readString(symbol.content_hash) ?? readString(evidenceRow.content_hash) ?? null,
    metadataJson: metadataJsonOrNull({
      beliefId,
      beliefKind: belief.kind,
      claimKey: belief.claim_key,
      standing: belief.standing,
      grounding: "explicit_evidence",
      ...(input.metadata ?? {}),
    }),
    createdAt,
  });
  return { bound: true, ...base, edgeId };
}

/**
 * Binds a `code:symbol:*` node to a policy/exception belief only when one
 * explicit retained evidence record (same scope, alive) cites both. A
 * cross-scope symbol, belief or evidence record fails closed with
 * `scope_mismatch` and writes no edge.
 */
export function bindSymbolToDecisionEvidence(
  target: ProjectionTarget,
  input: BindSymbolToDecisionInput,
): BindSymbolToDecisionResult {
  const db = resolveDb(target);
  ensureProjectedEdgeTables(db);
  const evidenceRow = readString(input.evidenceId)
    ? loadEvidenceRow(db, input.evidenceId)
    : undefined;
  const metadata =
    input.metadata ??
    (evidenceRow ? parseMetadataJson(evidenceRow.metadata_json) : undefined);
  return db.transaction(() =>
    bindSymbolToDecisionEvidenceInternal(db, input, {
      metadata,
      createdAt: readFiniteNumber(input.now) ?? evidenceRow?.recorded_at,
    }),
  );
}

// ---------------------------------------------------------------------------
// Write path: upsert, incremental mention promotion, delete, rebuild
// ---------------------------------------------------------------------------

interface InternalUpsertOptions {
  syncWeak: boolean;
  bindGroundings: boolean;
}

function deleteEvidenceRows(
  db: DatabaseHandle,
  scopeId: string,
  evidenceId: string,
): { entities: number; edges: number; sentenceStats: number } {
  const count = (table: string): number =>
    Number(
      db
        .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE scope_id = ? AND evidence_id = ?`)
        .get<{ n: number }>(scopeId, evidenceId)?.n ?? 0,
    );
  const entities = count("projected_code_entities");
  const edges = count("projected_code_edges");
  const sentenceStats = count("sentence_pair_stats");
  db.prepare("DELETE FROM projected_code_entities WHERE scope_id = ? AND evidence_id = ?").run(
    ...bindParams([scopeId, evidenceId]),
  );
  db.prepare("DELETE FROM projected_code_edges WHERE scope_id = ? AND evidence_id = ?").run(
    ...bindParams([scopeId, evidenceId]),
  );
  db.prepare("DELETE FROM sentence_pair_stats WHERE scope_id = ? AND evidence_id = ?").run(
    ...bindParams([scopeId, evidenceId]),
  );
  return { entities, edges, sentenceStats };
}

function countEvidenceRows(
  db: DatabaseHandle,
  scopeId: string,
  evidenceId: string,
): { entities: number; edges: number; sentenceStats: number; weakEdges: number } {
  const count = (sql: string): number =>
    Number(
      db.prepare(sql).get<{ n: number }>(scopeId, evidenceId)?.n ?? 0,
    );
  // Query strictly by `(scope_id, evidence_id)` (PRIMARY KEY prefix) so SQLite
  // never picks `idx_projected_edges_scope_class(scope_id, edge_class)`.
  const edgeRow = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN edge_class = 'weak_cooccurrence' THEN 1 ELSE 0 END), 0) AS weak
       FROM projected_code_edges
       WHERE scope_id = ? AND evidence_id = ?`,
    )
    .get<{ total: number; weak: number }>(scopeId, evidenceId);
  return {
    entities: count(
      "SELECT COUNT(*) AS n FROM projected_code_entities WHERE scope_id = ? AND evidence_id = ?",
    ),
    edges: Number(edgeRow?.total ?? 0),
    sentenceStats: count(
      "SELECT COUNT(*) AS n FROM sentence_pair_stats WHERE scope_id = ? AND evidence_id = ?",
    ),
    weakEdges: Number(edgeRow?.weak ?? 0),
  };
}

function upsertEvidenceInternal(
  db: DatabaseHandle,
  input: ProjectedEvidenceInput,
  options: InternalUpsertOptions,
): UpsertProjectedEdgesResult {
  const scopeId = readString(input.scopeId);
  const evidenceId = readString(input.evidenceId);
  if (!scopeId || !evidenceId) {
    throw new ProjectedProjectionError("invalid_input", "scopeId and evidenceId are required");
  }
  const evidenceRow = loadEvidenceRow(db, evidenceId);
  if (evidenceRow) {
    if (evidenceRow.scope_id !== scopeId) {
      throw new ProjectedProjectionError(
        "scope_mismatch",
        `evidence ${evidenceId} belongs to ${evidenceRow.scope_id}, not ${scopeId}`,
      );
    }
    if (evidenceRow.status === "retracted") {
      return db.transaction(() => {
        const oldTouch = readEvidenceWeakTouch(db, scopeId, evidenceId);
        const removed = deleteEvidenceRows(db, scopeId, evidenceId);
        const triggerAlreadyScrubbed =
          removed.entities === 0 &&
          removed.edges === 0 &&
          removed.sentenceStats === 0 &&
          oldTouch.pairKeys.length === 0 &&
          oldTouch.mentionNames.length === 0;
        const reconcileOpts: SentencePairPromotionOptions =
          triggerAlreadyScrubbed && input.mentionOptions?.syncVisible !== false
            ? { ...(input.mentionOptions ?? {}), allowVisibleOrphanSweep: true }
            : {
                ...(input.mentionOptions ?? {}),
                affectedEvidenceIds: [evidenceId],
                affectedPairKeys: oldTouch.pairKeys,
                affectedMentionNames: oldTouch.mentionNames,
              };
        reconcileWeakProjectionForScope(db, scopeId, reconcileOpts);
        return {
          scopeId,
          evidenceId,
          skipped: true,
          entities: 0,
          edges: 0,
          sentenceStats: 0,
          promotedEntities: 0,
          promotedEdges: 0,
          bindings: 0,
          affectedPairKeys: oldTouch.pairKeys,
          affectedMentionNames: oldTouch.mentionNames,
        };
      });
    }
  } else if (tableExists(db, "evidence")) {
    throw new ProjectedProjectionError("evidence_not_found", `evidence ${evidenceId} not found`);
  }

  const rowMetadata = evidenceRow ? parseMetadataJson(evidenceRow.metadata_json) : {};
  const metadata = { ...rowMetadata, ...(input.metadata ?? {}) };
  const recordedAt =
    readFiniteNumber(input.recordedAt) ??
    readFiniteNumber(input.now) ??
    Number(evidenceRow?.recorded_at ?? Date.now());
  const graphFilePath =
    readString(input.codeGraph?.filePath) ??
    readString(metadata.gitPath) ??
    readString(metadata.filePath) ??
    readString(metadata.path) ??
    readString(evidenceRow?.source_uri) ??
    `evidence:${evidenceId}`;
  const graph = input.codeGraph ?? deriveCodeGraphFromMetadata(metadata, graphFilePath);
  const filePath =
    readString(input.filePath) ??
    readString(graph?.filePath) ??
    readString(metadata.gitPath) ??
    readString(metadata.filePath) ??
    readString(metadata.path) ??
    readString(input.sourceUri) ??
    readString(evidenceRow?.source_uri) ??
    `evidence:${evidenceId}`;
  const revision =
    readString(input.revision) ??
    readString(metadata.gitCommit) ??
    readString(metadata.revision) ??
    readString(metadata.commit) ??
    readString(evidenceRow?.content_hash) ??
    readString(input.contentHash) ??
    "";
  const contentHash = readString(input.contentHash) ?? readString(evidenceRow?.content_hash) ?? "";
  const sourceUri = readString(input.sourceUri) ?? readString(evidenceRow?.source_uri);
  const content = input.content !== undefined ? input.content : evidenceRow?.content ?? undefined;
  const mentionOptions = resolveMentionOptions(input.mentionOptions);
  const ctx: EvidenceContext = {
    scopeId,
    evidenceId,
    filePath,
    revision,
    contentHash,
    sourceUri,
    recordedAt,
    locator: readString(input.locator),
  };

  return db.transaction(() => {
    const oldTouch = readEvidenceWeakTouch(db, scopeId, evidenceId);
    deleteEvidenceRows(db, scopeId, evidenceId);
    let codeEntities = 0;
    let codeEdges = 0;
    let sentenceStats = 0;
    let promotedEntities = 0;
    const touchedPairKeys = new Set<string>(oldTouch.pairKeys);
    const touchedMentionNames = new Set<string>(oldTouch.mentionNames);

    if (graph) {
      const projected = projectCodeGraph(db, ctx, graph, recordedAt);
      codeEntities += projected.entities;
      codeEdges += projected.edges;
    }
    if (input.edges && input.edges.length > 0) {
      codeEdges += projectExtraEdges(db, ctx, input.edges, recordedAt);
    }
    if (typeof content === "string" && content.length > 0) {
      const stats = writeSentenceStats(db, ctx, content, mentionOptions);
      sentenceStats = stats.statRows;
      promotedEntities = stats.mentionNames.length;
      for (const key of stats.pairKeys) touchedPairKeys.add(key);
      for (const name of stats.emittedMentionNames) touchedMentionNames.add(name);
    }
    const affectedPairKeys = [...touchedPairKeys].sort();
    const affectedMentionNames = [...touchedMentionNames].sort();
    if (options.syncWeak) {
      reconcileWeakProjectionForScope(db, scopeId, {
        ...(input.mentionOptions ?? {}),
        affectedEvidenceIds: [evidenceId],
        affectedPairKeys,
        affectedMentionNames,
      });
    }
    let bindings = 0;
    if (options.bindGroundings && input.bindGroundings !== false) {
      for (const pair of deriveGroundingPairs(metadata)) {
        const result = bindSymbolToDecisionEvidenceInternal(
          db,
          {
            scopeId,
            symbolNodeId: pair.symbolNodeId,
            beliefId: pair.beliefId,
            evidenceId,
            now: recordedAt,
          },
          { metadata, createdAt: recordedAt },
        );
        if (result.bound) bindings += 1;
      }
    }
    const finalCounts = countEvidenceRows(db, scopeId, evidenceId);
    return {
      scopeId,
      evidenceId,
      skipped: false,
      entities: Math.max(codeEntities, finalCounts.entities),
      edges: Math.max(codeEdges, finalCounts.edges),
      sentenceStats: Math.max(sentenceStats, finalCounts.sentenceStats),
      promotedEntities,
      promotedEdges: finalCounts.weakEdges,
      bindings,
      affectedPairKeys,
      affectedMentionNames,
    };
  });
}

/**
 * Idempotently projects one retained evidence record:
 *  - code-graph symbols/imports/edges as `typed_code` (with resolution),
 *  - optional extra typed/ontology/decision edges,
 *  - sentence-window mention stats and immediate weak `co_occurs` promotion,
 *  - explicit metadata grounding bindings when the symbol already exists.
 *
 * All rows for `(scope_id, evidence_id)` are replaced inside one transaction.
 */
export function upsertProjectedEdgesForEvidence(
  target: ProjectionTarget,
  input: ProjectedEvidenceInput,
): UpsertProjectedEdgesResult {
  const db = resolveDb(target);
  ensureProjectedEdgeTables(db);
  return upsertEvidenceInternal(db, input, { syncWeak: input.reconcileWeak !== false, bindGroundings: true });
}

/**
 * Incrementally updates sentence-window mention counts and PMI on the write
 * path and immediately (never lazily on read) promotes clean scoped entities
 * plus threshold-qualified weak `co_occurs` edges at Tier A.
 */
export function promoteIncrementalMentions(
  target: ProjectionTarget,
  input: IncrementalMentionInput,
): IncrementalMentionResult {
  const db = resolveDb(target);
  ensureProjectedEdgeTables(db);
  const scopeId = readString(input.scopeId);
  const evidenceId = readString(input.evidenceId);
  if (!scopeId || !evidenceId) {
    throw new ProjectedProjectionError("invalid_input", "scopeId and evidenceId are required");
  }
  const resolved = resolveMentionOptions(input.options);
  const evidenceRow = loadEvidenceRow(db, evidenceId);
  if (evidenceRow) {
    if (evidenceRow.scope_id !== scopeId) {
      throw new ProjectedProjectionError(
        "scope_mismatch",
        `evidence ${evidenceId} belongs to ${evidenceRow.scope_id}, not ${scopeId}`,
      );
    }
  } else if (tableExists(db, "evidence")) {
    throw new ProjectedProjectionError("evidence_not_found", `evidence ${evidenceId} not found`);
  }
  const metadata = {
    ...(evidenceRow ? parseMetadataJson(evidenceRow.metadata_json) : {}),
    ...(input.metadata ?? {}),
  };
  const recordedAt =
    readFiniteNumber(input.recordedAt) ??
    readFiniteNumber(input.now) ??
    Number(evidenceRow?.recorded_at ?? Date.now());
  const filePath =
    readString(input.filePath) ??
    readString(metadata.gitPath) ??
    readString(metadata.filePath) ??
    readString(metadata.path) ??
    readString(input.sourceUri) ??
    readString(evidenceRow?.source_uri) ??
    `evidence:${evidenceId}`;
  const revision =
    readString(input.revision) ??
    readString(metadata.gitCommit) ??
    readString(metadata.revision) ??
    readString(metadata.commit) ??
    readString(evidenceRow?.content_hash) ??
    "";
  const contentHash = readString(input.contentHash) ?? readString(evidenceRow?.content_hash) ?? "";
  const sourceUri = readString(input.sourceUri) ?? readString(evidenceRow?.source_uri);
  const content = typeof input.content === "string" ? input.content : "";
  const ctx: EvidenceContext = {
    scopeId,
    evidenceId,
    filePath,
    revision,
    contentHash,
    sourceUri,
    recordedAt,
    locator: readString(input.locator),
  };

  return db.transaction(() => {
    const oldTouch = readEvidenceWeakTouch(db, scopeId, evidenceId);
    db.prepare("DELETE FROM sentence_pair_stats WHERE scope_id = ? AND evidence_id = ?").run(
      ...bindParams([scopeId, evidenceId]),
    );
    db.prepare(
      `DELETE FROM projected_code_entities
       WHERE scope_id = ? AND evidence_id = ? AND +entity_class = 'auto_entity'`,
    ).run(...bindParams([scopeId, evidenceId]));
    db.prepare(
      `DELETE FROM projected_code_edges
       WHERE scope_id = ? AND evidence_id = ? AND +edge_class = 'weak_cooccurrence'`,
    ).run(...bindParams([scopeId, evidenceId]));

    let sentenceStats = 0;
    let promotedEntities = 0;
    const touchedPairKeys = new Set<string>(oldTouch.pairKeys);
    const touchedMentionNames = new Set<string>(oldTouch.mentionNames);
    if (content.length > 0) {
      const stats = writeSentenceStats(db, ctx, content, resolved);
      sentenceStats = stats.statRows;
      promotedEntities = stats.mentionNames.length;
      for (const key of stats.pairKeys) touchedPairKeys.add(key);
      for (const name of stats.emittedMentionNames) touchedMentionNames.add(name);
    }
    const reconciled = reconcileWeakProjectionForScope(db, scopeId, {
      ...(input.options ?? {}),
      affectedEvidenceIds: [evidenceId],
      affectedPairKeys: [...touchedPairKeys].sort(),
      affectedMentionNames: [...touchedMentionNames].sort(),
    });
    const counts = countEvidenceRows(db, scopeId, evidenceId);
    return {
      scopeId,
      evidenceId,
      sentenceStats: Math.max(sentenceStats, counts.sentenceStats),
      promotedEntities,
      promotedEdges: counts.weakEdges,
      qualifiedPairs: reconciled.qualifiedPairs,
      pmiThreshold: resolved.minPmi,
    };
  });
}

/**
 * Scrubs every projected row owned by one evidence record and reconciles the
 * weak co-occurrence projection of the scope so no orphan locator or stale
 * relation survives. Safe to call before or after the evidence row is
 * retracted (the additive trigger already removed the owned rows in that case).
 */
export function deleteProjectedEdgesForEvidence(
  target: ProjectionTarget,
  scopeId: string,
  evidenceId: string,
  options?: SentencePairPromotionOptions & { reconcileWeak?: boolean },
): DeleteProjectedEdgesResult {
  const db = resolveDb(target);
  ensureProjectedEdgeTables(db);
  const normalizedScope = readString(scopeId);
  const normalizedEvidence = readString(evidenceId);
  if (!normalizedScope || !normalizedEvidence) {
    throw new ProjectedProjectionError("invalid_input", "scopeId and evidenceId are required");
  }
  return db.transaction(() => {
    const oldTouch = readEvidenceWeakTouch(db, normalizedScope, normalizedEvidence);
    const counts = countEvidenceRows(db, normalizedScope, normalizedEvidence);
    db.prepare("DELETE FROM projected_code_entities WHERE scope_id = ? AND evidence_id = ?").run(
      ...bindParams([normalizedScope, normalizedEvidence]),
    );
    db.prepare("DELETE FROM projected_code_edges WHERE scope_id = ? AND evidence_id = ?").run(
      ...bindParams([normalizedScope, normalizedEvidence]),
    );
    db.prepare("DELETE FROM sentence_pair_stats WHERE scope_id = ? AND evidence_id = ?").run(
      ...bindParams([normalizedScope, normalizedEvidence]),
    );
    const triggerAlreadyScrubbed =
      counts.entities === 0 &&
      counts.edges === 0 &&
      counts.sentenceStats === 0 &&
      oldTouch.pairKeys.length === 0 &&
      oldTouch.mentionNames.length === 0;
    const reconcileOpts: SentencePairPromotionOptions =
      triggerAlreadyScrubbed && options?.syncVisible !== false
        ? { ...(options ?? {}), allowVisibleOrphanSweep: true }
        : {
            ...(options ?? {}),
            affectedEvidenceIds: [normalizedEvidence],
            affectedPairKeys: oldTouch.pairKeys,
            affectedMentionNames: oldTouch.mentionNames,
          };
    const reconciled =
      options?.reconcileWeak === false
        ? { promotedEdges: countEvidenceRows(db, normalizedScope, normalizedEvidence).weakEdges }
        : reconcileWeakProjectionForScope(db, normalizedScope, reconcileOpts);
    return {
      scopeId: normalizedScope,
      evidenceId: normalizedEvidence,
      entities: counts.entities,
      edges: counts.edges,
      sentenceStats: counts.sentenceStats,
      promotedEdges: reconciled.promotedEdges,
      affectedPairKeys: oldTouch.pairKeys,
      affectedMentionNames: oldTouch.mentionNames,
    };
  });
}

/**
 * Atomically scrubs every `explicit_decision_binding` row whose target belief
 * is retracted, superseded or deleted. Called by the governed write paths
 * (`forget`, `forgetEvidenceBatch`, `supersedeEvidence`, belief retraction and
 * supersession) so the raw projection table never keeps a stale binding row
 * waiting for a read JOIN or rebuild to hide/drop it. Idempotent.
 */
export function deleteProjectedBindingsForBeliefs(
  target: ProjectionTarget,
  scopeId: string,
  beliefIds: readonly string[],
): DeleteProjectedBindingsResult {
  const db = resolveDb(target);
  ensureProjectedEdgeTables(db);
  const normalizedScope = readString(scopeId);
  if (!normalizedScope) {
    throw new ProjectedProjectionError("invalid_input", "scopeId is required");
  }
  const ids = [
    ...new Set(
      beliefIds
        .map((id) => {
          const trimmed = readString(id);
          if (!trimmed) return "";
          return trimmed.startsWith("belief:") ? trimmed.slice("belief:".length) : trimmed;
        })
        .filter((id) => id.length > 0),
    ),
  ].sort();
  if (ids.length === 0 || !tableExists(db, "projected_code_edges")) {
    return { scopeId: normalizedScope, beliefIds: ids, deleted: 0 };
  }
  return db.transaction(() => {
    const stmt = db.prepare(
      `DELETE FROM projected_code_edges
       WHERE scope_id = ? AND edge_class = 'explicit_decision_binding'
         AND target_belief_id = ?`,
    );
    let deleted = 0;
    for (const beliefId of ids) {
      const result = stmt.run(...bindParams([normalizedScope, beliefId]));
      deleted += Number(result.changes ?? 0);
    }
    return { scopeId: normalizedScope, beliefIds: ids, deleted };
  });
}

function resetWeakVisibleGraph(db: DatabaseHandle, scopeId: string): void {
  if (!tableExists(db, "entities")) return;
  const autoEntities = db
    .prepare(
      `SELECT id FROM entities
       WHERE scope_id = ? AND COALESCE(kind, '') = 'auto' AND created_by = ?`,
    )
    .all<{ id: string }>(scopeId, AUTO_ENTITY_CREATED_BY);
  if (tableExists(db, "entity_degrees")) {
    const delDegree = db.prepare(
      "DELETE FROM entity_degrees WHERE scope_id = ? AND entity_id = ?",
    );
    for (const entity of autoEntities) {
      delDegree.run(...bindParams([scopeId, entity.id]));
    }
  }
  if (tableExists(db, "entity_links")) {
    const delLink = db.prepare(
      "DELETE FROM entity_links WHERE scope_id = ? AND entity_id = ?",
    );
    for (const entity of autoEntities) {
      delLink.run(...bindParams([scopeId, entity.id]));
    }
  }
  if (tableExists(db, "relations")) {
    db.prepare(
      "DELETE FROM relations WHERE scope_id = ? AND predicate = 'co_occurs'",
    ).run(...bindParams([scopeId]));
  }
  db.prepare(
    `DELETE FROM entities
     WHERE scope_id = ? AND COALESCE(kind, '') = 'auto' AND created_by = ?`,
  ).run(...bindParams([scopeId, AUTO_ENTITY_CREATED_BY]));
}

function projectionCounts(
  db: DatabaseHandle,
  scopes: readonly string[],
): { entities: number; edges: number; sentenceStats: number } {
  const tableNames = [
    "projected_code_entities",
    "projected_code_edges",
    "sentence_pair_stats",
  ] as const;
  const counts: number[] = [];
  for (const table of tableNames) {
    if (scopes.length === 0) {
      counts.push(
        Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get<{ n: number }>()?.n ?? 0),
      );
      continue;
    }
    let total = 0;
    const stmt = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE scope_id = ?`);
    for (const scopeId of scopes) {
      total += Number(stmt.get<{ n: number }>(scopeId)?.n ?? 0);
    }
    counts.push(total);
  }
  return {
    entities: counts[0] ?? 0,
    edges: counts[1] ?? 0,
    sentenceStats: counts[2] ?? 0,
  };
}

/**
 * Deletes every projected row of the target scope(s) and rebuilds them from
 * retained evidence (`active` + `archived` by default) inside one transaction.
 * Deterministic ordering, ids, locators and timestamps (evidence `recorded_at`)
 * make repeated rebuilds byte-identical on the same surviving evidence set.
 */
export function rebuildProjectedEdgesFromRetained(
  target: ProjectionTarget,
  options: RebuildProjectedEdgesOptions = {},
): RebuildProjectedEdgesResult {
  const db = resolveDb(target);
  ensureProjectedEdgeTables(db);
  const scopedFilter = readString(options.scopeId);
  const includeArchived = options.includeArchived !== false;
  const bindGroundings = options.bindGroundings !== false;

  const result = db.transaction(() => {
    const scopesSet = new Set<string>();
    if (scopedFilter) scopesSet.add(scopedFilter);
    else {
      if (tableExists(db, "evidence")) {
        for (const row of db
          .prepare("SELECT DISTINCT scope_id FROM evidence ORDER BY scope_id ASC")
          .all<{ scope_id: string }>()) {
          scopesSet.add(row.scope_id);
        }
      }
      for (const table of [
        "projected_code_entities",
        "projected_code_edges",
        "sentence_pair_stats",
      ] as const) {
        if (!tableExists(db, table)) continue;
        for (const row of db
          .prepare(`SELECT DISTINCT scope_id FROM ${table} ORDER BY scope_id ASC`)
          .all<{ scope_id: string }>()) {
          scopesSet.add(row.scope_id);
        }
      }
    }
    const scopes = [...scopesSet].sort();

    if (scopes.length === 0) {
      if (!scopedFilter) {
        db.exec(
          "DELETE FROM projected_code_entities; DELETE FROM projected_code_edges; DELETE FROM sentence_pair_stats;",
        );
      }
      return { scopes, evidenceProcessed: 0, bindings: 0 };
    }
    if (scopedFilter) {
      for (const table of [
        "projected_code_entities",
        "projected_code_edges",
        "sentence_pair_stats",
      ] as const) {
        db.prepare(`DELETE FROM ${table} WHERE scope_id = ?`).run(
          ...bindParams([scopedFilter]),
        );
      }
    } else {
      db.exec(
        "DELETE FROM projected_code_entities; DELETE FROM projected_code_edges; DELETE FROM sentence_pair_stats;",
      );
    }
    if (options.resetVisibleGraph !== false) {
      for (const scopeId of scopes) resetWeakVisibleGraph(db, scopeId);
    }

    interface RetainedDbRow {
      id: string;
      scope_id: string;
      content: string | null;
      content_hash: string;
      source_uri: string | null;
      source_class: string;
      recorded_at: number;
      status: string;
      metadata_json: string | null;
    }
    const rowsByScope = new Map<string, RetainedEvidenceRow[]>();
    if (tableExists(db, "evidence")) {
      const statusClause = includeArchived
        ? "status IN ('active', 'archived')"
        : "status = 'active'";
      const scopeClause = scopedFilter ? "AND scope_id = ?" : "";
      const sql = `SELECT id, scope_id, content, content_hash, source_uri, source_class,
                          recorded_at, status, metadata_json
                   FROM evidence
                   WHERE ${statusClause} ${scopeClause}
                   ORDER BY scope_id ASC, seq ASC, id ASC`;
      const rawRows = scopedFilter
        ? db.prepare(sql).all<RetainedDbRow>(scopedFilter)
        : db.prepare(sql).all<RetainedDbRow>();
      for (const row of rawRows) {
        const retained: RetainedEvidenceRow = {
          id: row.id,
          scopeId: row.scope_id,
          content: row.content,
          contentHash: row.content_hash,
          sourceUri: readString(row.source_uri),
          sourceClass: row.source_class,
          recordedAt: Number(row.recorded_at ?? 0),
          status: row.status,
          metadata: parseMetadataJson(row.metadata_json),
        };
        const list = rowsByScope.get(row.scope_id) ?? [];
        list.push(retained);
        rowsByScope.set(row.scope_id, list);
      }
    }

    let evidenceProcessed = 0;
    let bindings = 0;
    for (const scopeId of scopes) {
      const rows = rowsByScope.get(scopeId) ?? [];
      const groundingRows: Array<{
        row: RetainedEvidenceRow;
        metadata: Record<string, unknown>;
      }> = [];
      for (const row of rows) {
        const override = options.projectionForEvidence?.(row) ?? {};
        const metadata = { ...row.metadata, ...(override.metadata ?? {}) };
        const baseFile =
          readString(override.filePath) ??
          readString(metadata.gitPath) ??
          readString(metadata.filePath) ??
          readString(metadata.path) ??
          row.sourceUri ??
          `evidence:${row.id}`;
        const graph =
          override.codeGraph ??
          deriveCodeGraphFromMetadata(metadata, baseFile);
        const content = override.content !== undefined ? override.content : row.content;
        const input: ProjectedEvidenceInput = {
          scopeId: row.scopeId,
          evidenceId: row.id,
          content: content ?? undefined,
          filePath: baseFile,
          revision:
            readString(override.revision) ??
            readString(metadata.gitCommit) ??
            readString(metadata.revision) ??
            readString(metadata.commit) ??
            row.contentHash,
          locator: readString(override.locator),
          contentHash: row.contentHash,
          recordedAt: row.recordedAt,
          sourceUri: row.sourceUri,
          metadata,
          codeGraph: graph,
          edges: override.edges,
          mentionOptions: options.mentionOptions,
          bindGroundings: false,
        };
        upsertEvidenceInternal(db, input, { syncWeak: false, bindGroundings: false });
        evidenceProcessed += 1;
        groundingRows.push({ row, metadata });
      }
      reconcileWeakProjectionForScope(db, scopeId, options.mentionOptions);
      if (bindGroundings) {
        for (const { row, metadata } of groundingRows) {
          for (const pair of deriveGroundingPairs(metadata)) {
            const bindResult = bindSymbolToDecisionEvidenceInternal(
              db,
              {
                scopeId: row.scopeId,
                symbolNodeId: pair.symbolNodeId,
                beliefId: pair.beliefId,
                evidenceId: row.id,
                now: row.recordedAt,
              },
              { metadata, createdAt: row.recordedAt },
            );
            if (bindResult.bound) bindings += 1;
          }
        }
      }
    }
    return { scopes, evidenceProcessed, bindings };
  });

  const counts = projectionCounts(db, scopedFilter ? [scopedFilter] : result.scopes);
  const projectionSnapshot = snapshotProjectedProjection(db, scopedFilter);
  return {
    ...result,
    ...counts,
    edgeSetDigest: sha256Hex(canonicalize(projectionSnapshot.edges)),
    digest: sha256Hex(canonicalize(projectionSnapshot)),
  };
}

// ---------------------------------------------------------------------------
// Read-only surface — SELECT statements only, zero writes, no schema ensure
// ---------------------------------------------------------------------------

function parseAnyJson(value: string | null | undefined): unknown {
  if (!value) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

function clampLimit(value: number | undefined, fallback = 5_000, max = 50_000): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(value)));
}

/**
 * Lists projected entities of one scope (or all scopes when omitted), joining
 * retained alive evidence so a retracted row is never visible. Pure SELECT.
 */
export function listProjectedEntities(
  target: ProjectionTarget,
  query: ProjectedEntityQuery = {},
): ProjectedEntityRow[] {
  const db = resolveDb(target);
  if (!tableExists(db, "projected_code_entities")) return [];
  const conditions: string[] = [];
  const params: unknown[] = [];
  let joinEvidence = "";
  if (tableExists(db, "evidence")) {
    joinEvidence = "JOIN evidence e ON e.id = p.evidence_id AND e.scope_id = p.scope_id";
    conditions.push("e.status IN ('active', 'archived')");
  }
  const scopeId = readString(query.scopeId);
  if (scopeId) {
    conditions.push("p.scope_id = ?");
    params.push(scopeId);
  }
  const evidenceId = readString(query.evidenceId);
  if (evidenceId) {
    conditions.push("p.evidence_id = ?");
    params.push(evidenceId);
  }
  const entityClass = readString(query.entityClass);
  if (entityClass) {
    conditions.push("p.entity_class = ?");
    params.push(entityClass);
  }
  const entityKind = readString(query.entityKind);
  if (entityKind) {
    conditions.push("p.entity_kind = ?");
    params.push(entityKind);
  }
  const entityId = readString(query.entityId);
  if (entityId) {
    conditions.push("p.entity_id = ?");
    params.push(entityId);
  }
  const filePath = readString(query.filePath);
  if (filePath) {
    conditions.push("p.file_path = ?");
    params.push(filePath);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const limit = clampLimit(query.limit);
  const rows = db
    .prepare(
      `SELECT p.scope_id AS scopeId, p.evidence_id AS evidenceId,
              p.entity_id AS entityId, p.entity_class AS entityClass,
              p.entity_kind AS entityKind, p.qualified_name AS qualifiedName,
              p.display_name AS displayName, p.file_path AS filePath,
              p.revision AS revision, p.locator AS locator,
              p.start_line AS startLine, p.end_line AS endLine,
              p.content_hash AS contentHash, p.metadata_json AS metadataJson,
              p.created_at AS createdAt
       FROM projected_code_entities p
       ${joinEvidence}
       ${where}
       ORDER BY p.scope_id ASC, p.entity_class ASC, p.entity_id ASC,
                p.evidence_id ASC, p.locator ASC
       LIMIT ?`,
    )
    .all<{
      scopeId: string;
      evidenceId: string;
      entityId: string;
      entityClass: ProjectedEntityClass;
      entityKind: string | null;
      qualifiedName: string;
      displayName: string;
      filePath: string;
      revision: string;
      locator: string;
      startLine: number | null;
      endLine: number | null;
      contentHash: string | null;
      metadataJson: string | null;
      createdAt: number;
    }>(...bindParams([...params, limit]));
  return rows.map((row) => ({
    scopeId: row.scopeId,
    evidenceId: row.evidenceId,
    entityId: row.entityId,
    entityClass: row.entityClass,
    ...(row.entityKind !== null ? { entityKind: row.entityKind } : {}),
    qualifiedName: row.qualifiedName,
    displayName: row.displayName,
    filePath: row.filePath,
    revision: row.revision,
    locator: row.locator,
    ...(row.startLine !== null ? { startLine: row.startLine } : {}),
    ...(row.endLine !== null ? { endLine: row.endLine } : {}),
    ...(row.contentHash !== null ? { contentHash: row.contentHash } : {}),
    ...(row.metadataJson !== null ? { metadata: parseAnyJson(row.metadataJson) } : {}),
    createdAt: row.createdAt,
  }));
}

/**
 * Lists projected edges of one scope (or all scopes when omitted), joining
 * retained evidence and current belief standing for decision bindings. Pure
 * SELECT — never lazily promotes, scrubs, or writes.
 */
export function listProjectedEdges(
  target: ProjectionTarget,
  query: ProjectedEdgeQuery = {},
): ProjectedEdgeRow[] {
  const db = resolveDb(target);
  if (!tableExists(db, "projected_code_edges")) return [];
  const conditions: string[] = [];
  const params: unknown[] = [];
  let joins = "";
  if (tableExists(db, "evidence")) {
    joins +=
      "\nJOIN evidence e ON e.id = p.evidence_id AND e.scope_id = p.scope_id";
    conditions.push("e.status IN ('active', 'archived')");
  }
  if (tableExists(db, "beliefs")) {
    joins +=
      "\nLEFT JOIN beliefs b ON b.id = p.target_belief_id AND b.scope_id = p.scope_id";
    conditions.push(
      "(p.edge_class <> 'explicit_decision_binding' OR (b.id IS NOT NULL AND b.standing NOT IN ('retracted', 'superseded') AND b.expired_at IS NULL))",
    );
  }
  const scopeId = readString(query.scopeId);
  if (scopeId) {
    conditions.push("p.scope_id = ?");
    params.push(scopeId);
  }
  const evidenceId = readString(query.evidenceId);
  if (evidenceId) {
    conditions.push("p.evidence_id = ?");
    params.push(evidenceId);
  }
  const edgeClass = readString(query.edgeClass);
  if (edgeClass) {
    conditions.push("p.edge_class = ?");
    params.push(edgeClass);
  }
  if (query.includeWeak === false) {
    conditions.push("p.edge_class <> 'weak_cooccurrence'");
  }
  if (query.predicates && query.predicates.length > 0) {
    const predicates = query.predicates.map((entry) => String(entry).toUpperCase());
    conditions.push(`p.predicate IN (${placeholders(predicates.length)})`);
    params.push(...predicates);
  }
  const fromEntityId = readString(query.fromEntityId);
  if (fromEntityId) {
    conditions.push("p.from_entity_id = ?");
    params.push(fromEntityId);
  }
  const toEntityId = readString(query.toEntityId);
  if (toEntityId) {
    conditions.push("p.to_entity_id = ?");
    params.push(toEntityId);
  }
  const filePath = readString(query.filePath);
  if (filePath) {
    conditions.push("p.file_path = ?");
    params.push(filePath);
  }
  const resolution = readString(query.resolution);
  if (resolution) {
    conditions.push("p.resolution = ?");
    params.push(resolution);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const limit = clampLimit(query.limit);
  const quoteColumn = tableHasColumn(db, "projected_code_edges", "quote")
    ? "p.quote"
    : "NULL";
  const rows = db
    .prepare(
      `SELECT p.scope_id AS scopeId, p.evidence_id AS evidenceId,
              p.edge_id AS edgeId, p.edge_class AS edgeClass,
              p.predicate AS predicate, p.from_entity_id AS fromEntityId,
              p.to_entity_id AS toEntityId,
              p.from_qualified_name AS fromQualifiedName,
              p.to_qualified_name AS toQualifiedName,
              p.resolution AS resolution, p.weight AS weight, p.pmi AS pmi,
              p.sentence_count AS sentenceCount,
              p.target_belief_id AS targetBeliefId, p.pair_key AS pairKey,
              p.file_path AS filePath, p.revision AS revision, p.locator AS locator,
              p.start_line AS startLine, p.end_line AS endLine,
              ${quoteColumn} AS quote,
              p.content_hash AS contentHash, p.metadata_json AS metadataJson,
              p.created_at AS createdAt
       FROM projected_code_edges p
       ${joins}
       ${where}
       ORDER BY p.scope_id ASC, p.edge_class ASC, p.from_entity_id ASC,
                p.to_entity_id ASC, p.predicate ASC, p.locator ASC,
                p.evidence_id ASC, p.edge_id ASC
       LIMIT ?`,
    )
    .all<{
      scopeId: string;
      evidenceId: string;
      edgeId: string;
      edgeClass: ProjectedEdgeClass;
      predicate: string;
      fromEntityId: string;
      toEntityId: string;
      fromQualifiedName: string | null;
      toQualifiedName: string | null;
      resolution: ProjectedResolution;
      weight: number | null;
      pmi: number | null;
      sentenceCount: number | null;
      targetBeliefId: string | null;
      pairKey: string | null;
      filePath: string;
      revision: string;
      locator: string;
      startLine: number | null;
      endLine: number | null;
      quote: string | null;
      contentHash: string | null;
      metadataJson: string | null;
      createdAt: number;
    }>(...bindParams([...params, limit]));
  return rows.map((row) => ({
    scopeId: row.scopeId,
    evidenceId: row.evidenceId,
    edgeId: row.edgeId,
    edgeClass: row.edgeClass,
    predicate: row.predicate,
    fromEntityId: row.fromEntityId,
    toEntityId: row.toEntityId,
    ...(row.fromQualifiedName !== null ? { fromQualifiedName: row.fromQualifiedName } : {}),
    ...(row.toQualifiedName !== null ? { toQualifiedName: row.toQualifiedName } : {}),
    resolution: row.resolution,
    ...(row.weight !== null ? { weight: row.weight } : {}),
    ...(row.pmi !== null ? { pmi: row.pmi } : {}),
    ...(row.sentenceCount !== null ? { sentenceCount: row.sentenceCount } : {}),
    ...(row.targetBeliefId !== null ? { targetBeliefId: row.targetBeliefId } : {}),
    ...(row.pairKey !== null ? { pairKey: row.pairKey } : {}),
    filePath: row.filePath,
    revision: row.revision,
    locator: row.locator,
    ...(row.startLine !== null ? { startLine: row.startLine } : {}),
    ...(row.endLine !== null ? { endLine: row.endLine } : {}),
    ...(row.quote !== null ? { quote: row.quote } : {}),
    ...(row.contentHash !== null ? { contentHash: row.contentHash } : {}),
    ...(row.metadataJson !== null ? { metadata: parseAnyJson(row.metadataJson) } : {}),
    createdAt: row.createdAt,
  }));
}

function rawTableRows(
  db: DatabaseHandle,
  table: string,
  scopeId: string | undefined,
): Array<Record<string, unknown>> {
  if (!tableExists(db, table)) return [];
  const rows = scopeId
    ? db.prepare(`SELECT * FROM ${table} WHERE scope_id = ?`).all<Record<string, unknown>>(scopeId)
    : db.prepare(`SELECT * FROM ${table}`).all<Record<string, unknown>>();
  return rows
    .map((row) => {
      const copy = { ...row };
      return { row: copy, key: canonicalize(copy) };
    })
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0))
    .map((entry) => entry.row);
}

/**
 * Deterministic snapshot of all stored projection rows, sorted by canonical
 * JSON. Pure SELECT: used to prove byte-identical rebuilds and to inspect
 * rows without triggering any write.
 */
export function snapshotProjectedProjection(
  target: ProjectionTarget,
  scopeId?: string,
): ProjectedProjectionSnapshot {
  const db = resolveDb(target);
  const scope = readString(scopeId);
  return {
    entities: rawTableRows(db, "projected_code_entities", scope),
    edges: rawTableRows(db, "projected_code_edges", scope),
    sentenceStats: rawTableRows(db, "sentence_pair_stats", scope),
  };
}

/** SHA-256 of the canonical sorted edge rows. Pure SELECT, zero writes. */
export function projectedEdgeSetDigest(
  target: ProjectionTarget,
  scopeId?: string,
): string {
  const snapshot = snapshotProjectedProjection(target, scopeId);
  return sha256Hex(canonicalize(snapshot.edges));
}

/** SHA-256 of the canonical sorted entity + edge + sentence-stat snapshot. */
export function projectedProjectionDigest(
  target: ProjectionTarget,
  scopeId?: string,
): string {
  const snapshot = snapshotProjectedProjection(target, scopeId);
  return sha256Hex(canonicalize(snapshot));
}
