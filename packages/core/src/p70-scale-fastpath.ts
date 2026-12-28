/**
 * P70 scale fast-path — bounded SQLite query-plan helpers, visibility
 * hydration with scope-epoch memoization, recall admission backpressure and
 * chunked restore planning.
 *
 * Four seams:
 *
 *  1. {@link ensureScaleFastpathIndexes} installs additive, idempotent partial
 *     and covering indexes for the live visibility projections (`evidence`,
 *     `beliefs`) and the scoped vector scan (`vectors`). Every definition is
 *     `CREATE INDEX IF NOT EXISTS`; no table is rewritten and no schema version
 *     moves.
 *  2. {@link queryBoundedFtsShortlist} runs a bounded `LIMIT` FTS5 query and
 *     filters the candidate shortlist through SQLite visibility rows in
 *     batched `IN (...)` chunks. It never scans all evidence/belief rows of a
 *     scope, and malformed FTS syntax degrades to an empty shortlist.
 *  3. {@link hydrateEvidenceBatchByIds} batches `IN (...)` lookups in
 *     SQLite-safe chunks with prepared-statement reuse and a bounded
 *     scope-epoch memo so a warm visibility check costs O(1) indexed work.
 *  4. {@link RecallAdmissionController} caps concurrent heavy recall work and
 *     bounds its FIFO wait queue to <= 1,000 ms, rejecting overload with a
 *     typed `{ admitted: false, statusCode: 429 | 503, retryAfterSec }` result.
 *  5. {@link planFastRestoreBatches} derives a deterministic streaming restore
 *     plan: checksum-verified archive chunks, WAL + transactional batched
 *     inserts and one final FTS/index rebuild pass with parity checks.
 *
 * Pure helpers: no new environment variables, no ambient randomness, no
 * network or model calls.
 */

import { readScopeEpochTuple } from "./scope-epochs.ts";
import type { DatabaseHandle, Statement } from "./sqlite.ts";
import type { Standing } from "./types.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const SCALE_FASTPATH_SCHEMA = "cortex/scale-fastpath@1" as const;

/** Conservative SQLite parameter ceiling used for chunked `IN (...)` binds. */
export const MAX_SQLITE_BIND_VARIABLES = 999;
export const DEFAULT_HYDRATE_CHUNK_SIZE = 400;
export const MAX_HYDRATE_CHUNK_SIZE = 900;

export const DEFAULT_FTS_SHORTLIST_LIMIT = 200;
export const MAX_FTS_SHORTLIST_LIMIT = 1_000;
export const DEFAULT_FTS_SHORTLIST_OVERFETCH = 8;
export const MIN_FTS_CANDIDATE_FLOOR = 256;
export const MAX_FTS_CANDIDATE_LIMIT = 2_000;

export const DEFAULT_RECALL_ADMISSION_MAX_CONCURRENT = 4;
export const DEFAULT_RECALL_ADMISSION_MAX_QUEUE = 32;
export const DEFAULT_RECALL_ADMISSION_MAX_WAIT_MS = 500;
export const MAX_RECALL_ADMISSION_WAIT_MS = 1_000;
export const DEFAULT_RECALL_ADMISSION_RETRY_AFTER_SEC = 1;

export const FAST_RESTORE_PLAN_SCHEMA = "cortex/fast-restore-plan@1" as const;
export const DEFAULT_FAST_RESTORE_BATCH_SIZE = 512;
export const MAX_FAST_RESTORE_BATCH_SIZE = 10_000;
export const DEFAULT_FAST_RESTORE_VARIABLE_LIMIT = 999;
export const DEFAULT_FAST_RESTORE_FILE_CHUNK_BYTES = 8 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Small shared helpers
// ---------------------------------------------------------------------------

interface DatabaseContainer {
  db: DatabaseHandle;
}

function resolveDatabase(target: DatabaseHandle | DatabaseContainer): DatabaseHandle {
  const candidate = target as Partial<DatabaseHandle> & { db?: DatabaseHandle };
  if (typeof candidate.exec === "function" && typeof candidate.prepare === "function") {
    return target as DatabaseHandle;
  }
  if (candidate.db && typeof candidate.db.prepare === "function") {
    return candidate.db;
  }
  throw new TypeError("p70-scale-fastpath: expected a DatabaseHandle or { db: DatabaseHandle }");
}

const PREPARED_STATEMENT_CACHE = new WeakMap<DatabaseHandle, Map<string, Statement>>();
const MAX_PREPARED_STATEMENTS_PER_DB = 128;

function preparedStatement(
  db: DatabaseHandle,
  sql: string,
): { statement: Statement; fromCache: boolean } {
  let cache = PREPARED_STATEMENT_CACHE.get(db);
  if (!cache) {
    cache = new Map<string, Statement>();
    PREPARED_STATEMENT_CACHE.set(db, cache);
  }
  const existing = cache.get(sql);
  if (existing !== undefined) {
    // Refresh insertion order for true least-recently-used eviction.
    cache.delete(sql);
    cache.set(sql, existing);
    return { statement: existing, fromCache: true };
  }
  const statement = db.prepare(sql);
  cache.set(sql, statement);
  while (cache.size > MAX_PREPARED_STATEMENTS_PER_DB) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return { statement, fromCache: false };
}

function readPragmaNumber(db: DatabaseHandle, pragma: string): number {
  try {
    const row = db.prepare(`PRAGMA ${pragma}`).get<Record<string, unknown>>();
    if (!row) return 0;
    const direct = row[pragma];
    if (direct !== undefined) return Number(direct);
    const values = Object.values(row);
    return values.length > 0 ? Number(values[0] ?? 0) : 0;
  } catch {
    return 0;
  }
}

function tableExists(db: DatabaseHandle, table: string): boolean {
  try {
    return Boolean(
      db
        .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get<{ present: number }>(table)?.present,
    );
  } catch {
    return false;
  }
}

interface TableColumnsCacheEntry {
  schemaVersion: number;
  columns: Map<string, string[]>;
}

const TABLE_COLUMNS_CACHE = new WeakMap<DatabaseHandle, TableColumnsCacheEntry>();

function probeTableColumns(db: DatabaseHandle, table: string): string[] {
  const schemaVersion = readPragmaNumber(db, "schema_version");
  let entry = TABLE_COLUMNS_CACHE.get(db);
  if (!entry || entry.schemaVersion !== schemaVersion) {
    entry = { schemaVersion, columns: new Map() };
    TABLE_COLUMNS_CACHE.set(db, entry);
  }
  const cached = entry.columns.get(table);
  if (cached !== undefined) return cached;
  let columns: string[] = [];
  try {
    columns = db
      .prepare(`PRAGMA table_info(${table})`)
      .all<{ name: string }>()
      .map((row) => row.name);
  } catch {
    columns = [];
  }
  entry.columns.set(table, columns);
  return columns;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

// ---------------------------------------------------------------------------
// 1. Additive covering / partial scale indexes
// ---------------------------------------------------------------------------

export interface ScaleFastpathIndexDefinition {
  readonly name: string;
  readonly table: string;
  readonly columns: readonly string[];
  readonly optionalColumns?: readonly string[];
  readonly where?: string;
  readonly requiredWhereColumns?: readonly string[];
}

export interface ScaleFastpathIndexError {
  readonly name: string;
  readonly message: string;
}

export interface ScaleFastpathIndexReport {
  readonly ok: boolean;
  readonly schema: typeof SCALE_FASTPATH_SCHEMA;
  /** Every index whose definition is present after this call. */
  readonly indexes: string[];
  /** Indexes newly created by this call (empty on a warm repeat). */
  readonly created: string[];
  /** Definitions skipped because a table/column was absent or DDL failed. */
  readonly skipped: string[];
  readonly errors: ScaleFastpathIndexError[];
}

export const SCALE_FASTPATH_INDEX_DEFINITIONS: readonly ScaleFastpathIndexDefinition[] =
  Object.freeze([
    Object.freeze({
      name: "idx_evidence_scale_live_cover",
      table: "evidence",
      columns: Object.freeze([
        "scope_id",
        "seq",
        "id",
        "content_hash",
        "source_uri",
        "source_class",
        "recorded_by",
        "asserted_by",
        "retrieved_at",
        "valid_at",
        "recorded_at",
        "expired_at",
        "status",
        "integrity",
        "embedder_id",
        "dim",
        "crypto_shred",
        "key_id",
      ]),
      where: "status = 'active' AND expired_at IS NULL",
      requiredWhereColumns: Object.freeze(["status", "expired_at"]),
    }),
    Object.freeze({
      name: "idx_beliefs_scale_live_cover",
      table: "beliefs",
      columns: Object.freeze([
        "scope_id",
        "seq",
        "id",
        "kind",
        "claim_key",
        "content_hash",
        "normalized_content",
        "normalized_claim",
        "integrity",
        "standing",
        "author_principal_id",
        "owner_principal_id",
        "builder_model",
        "builder_endpoint",
        "valid_at",
        "invalid_at",
        "recorded_at",
        "expired_at",
        "superseded_by",
        "supersedes_belief_id",
        "payload_hash",
      ]),
      optionalColumns: Object.freeze(["supersedes_belief_id"]),
      where: "standing NOT IN ('retracted', 'superseded') AND expired_at IS NULL",
      requiredWhereColumns: Object.freeze(["standing", "expired_at"]),
    }),
    Object.freeze({
      name: "idx_beliefs_scale_live_claim",
      table: "beliefs",
      columns: Object.freeze(["scope_id", "claim_key", "seq", "id"]),
      where: "standing NOT IN ('retracted', 'superseded') AND expired_at IS NULL",
      requiredWhereColumns: Object.freeze(["standing", "expired_at"]),
    }),
    Object.freeze({
      name: "idx_beliefs_scale_live_normclaim",
      table: "beliefs",
      columns: Object.freeze(["scope_id", "normalized_claim", "seq", "id"]),
      where: "standing NOT IN ('retracted', 'superseded') AND expired_at IS NULL",
      requiredWhereColumns: Object.freeze(["standing", "expired_at"]),
    }),
    Object.freeze({
      name: "idx_vectors_scale_scope_lookup",
      table: "vectors",
      columns: Object.freeze(["scope_id", "embedder_id", "dim", "owner_type", "owner_id"]),
    }),
    Object.freeze({
      name: "idx_auto_links_scale_title",
      table: "auto_entity_links",
      columns: Object.freeze(["scope_id", "normalized_name", "weight", "owner_id"]),
      where: "is_title = 1",
      requiredWhereColumns: Object.freeze(["is_title"]),
    }),
  ]);

export const SCALE_FASTPATH_INDEX_NAMES: readonly string[] = Object.freeze(
  SCALE_FASTPATH_INDEX_DEFINITIONS.map((definition) => definition.name),
);

function scaleIndexSql(
  definition: ScaleFastpathIndexDefinition,
  columns: readonly string[],
): string {
  const predicate = definition.where ? ` WHERE ${definition.where}` : "";
  return `CREATE INDEX IF NOT EXISTS ${definition.name} ON ${definition.table}(${columns.join(", ")})${predicate}`;
}

function existingIndexNames(db: DatabaseHandle): Set<string> {
  try {
    return new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
        .all<{ name: string }>()
        .map((row) => row.name),
    );
  } catch {
    return new Set();
  }
}

/**
 * Installs the additive scale covering/partial indexes and returns a report.
 * Idempotent and read-only tolerant; safe to call on every engine open.
 */
export function ensureScaleFastpathIndexes(
  target: DatabaseHandle | DatabaseContainer,
): ScaleFastpathIndexReport {
  const db = resolveDatabase(target);
  const before = existingIndexNames(db);
  const ensured: string[] = [];
  const created: string[] = [];
  const skipped: string[] = [];
  const errors: ScaleFastpathIndexError[] = [];
  const tablePresence = new Map<string, boolean>();
  const tableColumns = new Map<string, Set<string>>();

  for (const definition of SCALE_FASTPATH_INDEX_DEFINITIONS) {
    let present = tablePresence.get(definition.table);
    if (present === undefined) {
      present = tableExists(db, definition.table);
      tablePresence.set(definition.table, present);
    }
    if (!present) {
      skipped.push(definition.name);
      continue;
    }
    let presentColumns = tableColumns.get(definition.table);
    if (!presentColumns) {
      presentColumns = new Set(probeTableColumns(db, definition.table));
      tableColumns.set(definition.table, presentColumns);
    }
    const optional = new Set(definition.optionalColumns ?? []);
    const required = definition.columns.filter((column) => !optional.has(column));
    const missingRequired = required.filter((column) => !presentColumns.has(column));
    const missingWhere = (definition.requiredWhereColumns ?? []).filter(
      (column) => !presentColumns.has(column),
    );
    if (missingRequired.length > 0 || missingWhere.length > 0) {
      skipped.push(definition.name);
      continue;
    }
    if (before.has(definition.name)) {
      ensured.push(definition.name);
      continue;
    }
    const indexColumns = definition.columns.filter((column) => presentColumns.has(column));
    try {
      db.exec(scaleIndexSql(definition, indexColumns));
      ensured.push(definition.name);
      if (!before.has(definition.name)) created.push(definition.name);
    } catch (error) {
      skipped.push(definition.name);
      errors.push({
        name: definition.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    ok: errors.length === 0,
    schema: SCALE_FASTPATH_SCHEMA,
    indexes: ensured,
    created,
    skipped,
    errors,
  };
}

// ---------------------------------------------------------------------------
// 2. Visibility hydration with batched IN (...) + scope-epoch memoization
// ---------------------------------------------------------------------------

export type HydrationVisibilityMode = "live" | "history" | "all";

export interface HydrateEvidenceBatchOptions {
  /** Scope namespace for visibility checks and the scope-epoch memo. */
  scopeId?: string;
  /** Explicit epoch; when omitted the O(1) scope epoch tuple is read. */
  epoch?: string | number;
  /** `full` (default) selects `*`; `light` omits heavy payload columns. */
  mode?: "full" | "light";
  /** Maximum ids bound per prepared `IN (...)` statement (default 400, max 900). */
  chunkSize?: number;
  /** Only return default-live rows (active, unexpired). */
  liveOnly?: boolean;
  /** Alias of `liveOnly`. */
  visibleOnly?: boolean;
  /** Visibility mode; `live` is the default when any visibility filter is asked. */
  visibility?: HydrationVisibilityMode;
  /** Include retracted/superseded/expired rows (archived evidence still hidden). */
  includeHistory?: boolean;
  asOfValid?: number;
  asOfRecorded?: number;
  minStanding?: Standing;
  /** Set false to bypass the scope-epoch memo for this call. */
  useMemo?: boolean;
  /** Per-scope cached row cap (default 32,768). */
  maxCacheEntries?: number;
  /** Maximum scopes retained per handle (default 32). */
  maxCachedScopes?: number;
}

export interface HydratedEvidenceRow {
  id?: string;
  scope_id?: string;
  content?: string | null;
  content_hash?: string;
  status?: string;
  standing?: string;
  expired_at?: number | null;
  [column: string]: unknown;
}

export interface HydrationMeta {
  requested: number;
  found: number;
  filteredOut: number;
  chunks: number;
  queries: number;
  cacheHits: number;
  cacheMisses: number;
  memoized: boolean;
  statementsPrepared: number;
  statementReuses: number;
  elapsedMs: number;
}

export type EvidenceHydrationMap = Map<string, HydratedEvidenceRow> & {
  readonly rows: HydratedEvidenceRow[];
  readonly requested: number;
  readonly found: number;
  readonly filteredOut: number;
  readonly chunks: number;
  readonly queries: number;
  readonly cacheHits: number;
  readonly cacheMisses: number;
  readonly memoized: boolean;
  readonly statementsPrepared: number;
  readonly statementReuses: number;
  readonly elapsedMs: number;
  readonly meta: HydrationMeta;
};

interface HydrateCacheEntry {
  epoch: string;
  rows: Map<string, HydratedEvidenceRow | null>;
}

type HydrateSpec = "evidence" | "beliefs";

const HYDRATE_MEMOS: Record<HydrateSpec, WeakMap<DatabaseHandle, Map<string, HydrateCacheEntry>>> =
  {
    evidence: new WeakMap(),
    beliefs: new WeakMap(),
  };

const HYDRATE_STATS: Record<
  HydrateSpec,
  WeakMap<DatabaseHandle, { hits: number; misses: number; queries: number; chunks: number }>
> = {
  evidence: new WeakMap(),
  beliefs: new WeakMap(),
};

function hydrateStatsFor(db: DatabaseHandle, spec: HydrateSpec) {
  let stats = HYDRATE_STATS[spec].get(db);
  if (!stats) {
    stats = { hits: 0, misses: 0, queries: 0, chunks: 0 };
    HYDRATE_STATS[spec].set(db, stats);
  }
  return stats;
}

const EVIDENCE_LIGHT_COLUMNS: readonly string[] = [
  "id",
  "scope_id",
  "content_hash",
  "source_uri",
  "source_class",
  "recorded_by",
  "asserted_by",
  "retrieved_at",
  "valid_at",
  "recorded_at",
  "expired_at",
  "status",
  "integrity",
  "embedder_id",
  "dim",
  "crypto_shred",
  "key_id",
  "seq",
];

const BELIEF_LIGHT_COLUMNS: readonly string[] = [
  "id",
  "scope_id",
  "kind",
  "claim_key",
  "content_hash",
  "normalized_content",
  "normalized_claim",
  "integrity",
  "standing",
  "author_principal_id",
  "owner_principal_id",
  "builder_model",
  "builder_endpoint",
  "valid_at",
  "invalid_at",
  "recorded_at",
  "expired_at",
  "superseded_by",
  "supersedes_belief_id",
  "payload_hash",
  "seq",
];

function normalizeIds(ids: readonly string[] | Iterable<string> | string): string[] {
  const source: Iterable<unknown> = typeof ids === "string" ? [ids] : (ids as Iterable<unknown>);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of source) {
    if (typeof value !== "string" || value.length === 0) {
      throw new TypeError("p70-scale-fastpath: ids must be non-empty strings");
    }
    if (seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function normalizeChunkSize(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_HYDRATE_CHUNK_SIZE;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    throw new RangeError("p70-scale-fastpath: chunkSize must be >= 1");
  }
  return Math.min(MAX_HYDRATE_CHUNK_SIZE, Math.floor(value));
}

function resolveHydrateEpoch(
  db: DatabaseHandle,
  spec: HydrateSpec,
  scopeId: string,
  explicit: string | number | undefined,
): string | null {
  if (explicit !== undefined) return String(explicit);
  const tables = spec === "evidence" ? ["evidence"] : ["beliefs"];
  try {
    const tuple = readScopeEpochTuple(db, scopeId, tables, `hydrate:${spec}`);
    if (tuple !== null) return tuple;
  } catch {
    // Fall through to the connection-wide O(1) fallback.
  }
  try {
    const dataVersion = readPragmaNumber(db, "data_version");
    const row = db
      .prepare("SELECT total_changes() AS n")
      .get<{ n: number | bigint }>();
    const changes = Number(row?.n ?? 0);
    return `fallback|${dataVersion}|${changes}`;
  } catch {
    return null;
  }
}

function inClauseStatement(
  db: DatabaseHandle,
  spec: HydrateSpec,
  mode: "full" | "light",
  columnCount: number,
): string {
  const placeholders = new Array<string>(columnCount).fill("?").join(", ");
  let prefix = "SELECT *";
  if (mode === "light") {
    const columns =
      spec === "evidence" ? EVIDENCE_LIGHT_COLUMNS : BELIEF_LIGHT_COLUMNS;
    const present = new Set(probeTableColumns(db, spec));
    const selected = columns.filter((column) => present.has(column));
    if (selected.length > 0) prefix = `SELECT ${selected.join(", ")}`;
  }
  return `${prefix} FROM ${spec} WHERE id IN (${placeholders})`;
}

function temporalEvidenceVisible(
  row: HydratedEvidenceRow,
  asOfValid: number | undefined,
  asOfRecorded: number | undefined,
): boolean {
  const recordedAt = Number(row.recorded_at);
  const expiredAt = row.expired_at === null || row.expired_at === undefined ? null : Number(row.expired_at);
  if (asOfRecorded !== undefined) {
    if (Number.isFinite(recordedAt) && recordedAt > asOfRecorded) return false;
    if (expiredAt !== null && expiredAt <= asOfRecorded) return false;
  }
  if (asOfValid !== undefined) {
    const validAt = row.valid_at === null || row.valid_at === undefined ? null : Number(row.valid_at);
    if (validAt !== null && validAt > asOfValid) return false;
    if (
      validAt === null &&
      asOfRecorded === undefined &&
      Number.isFinite(recordedAt) &&
      recordedAt > asOfValid
    ) {
      return false;
    }
  }
  return true;
}

function temporalBeliefVisible(
  row: HydratedEvidenceRow,
  asOfValid: number | undefined,
  asOfRecorded: number | undefined,
): boolean {
  const recordedAt = Number(row.recorded_at);
  const expiredAt = row.expired_at === null || row.expired_at === undefined ? null : Number(row.expired_at);
  if (asOfRecorded !== undefined) {
    if (Number.isFinite(recordedAt) && recordedAt > asOfRecorded) return false;
    if (expiredAt !== null && expiredAt <= asOfRecorded) return false;
  }
  if (asOfValid !== undefined) {
    const validAt = row.valid_at === null || row.valid_at === undefined ? null : Number(row.valid_at);
    const invalidAt = row.invalid_at === null || row.invalid_at === undefined ? null : Number(row.invalid_at);
    if (validAt !== null && validAt > asOfValid) return false;
    if (invalidAt !== null && invalidAt <= asOfValid) return false;
    if (
      validAt === null &&
      asOfRecorded === undefined &&
      Number.isFinite(recordedAt) &&
      recordedAt > asOfValid
    ) {
      return false;
    }
  }
  return true;
}

const STANDING_RANK: Record<Standing, number> = {
  retracted: 0,
  proposed: 1,
  corroborated: 2,
  contested: 2,
  accepted: 3,
  superseded: 0,
};

function standingAllowed(standing: unknown, minStanding: Standing | undefined): boolean {
  if (minStanding === undefined) return true;
  const rank =
    typeof standing === "string"
      ? (STANDING_RANK[standing as Standing] ?? 0)
      : 0;
  return rank >= (STANDING_RANK[minStanding] ?? 0);
}

function normalizeVisibilityMode(
  options: HydrateEvidenceBatchOptions,
): HydrationVisibilityMode | undefined {
  const live = options.liveOnly === true || options.visibleOnly === true;
  if (live) return "live";
  if (options.visibility !== undefined) return options.visibility;
  if (options.includeHistory === true) return "history";
  if (
    options.includeHistory === false ||
    options.asOfValid !== undefined ||
    options.asOfRecorded !== undefined ||
    options.minStanding !== undefined
  ) {
    return "live";
  }
  return undefined;
}

function rowVisible(
  spec: HydrateSpec,
  row: HydratedEvidenceRow,
  options: HydrateEvidenceBatchOptions,
  mode: HydrationVisibilityMode | undefined,
): boolean {
  if (mode === undefined || mode === "all") return true;
  const includeHistory = mode === "history";
  if (spec === "evidence") {
    if (!includeHistory) {
      if (row.status === "archived") return false;
      if (row.status !== "active") return false;
      if (row.expired_at !== null && row.expired_at !== undefined) return false;
    } else if (row.status === "archived") {
      return false;
    }
    return temporalEvidenceVisible(row, options.asOfValid, options.asOfRecorded);
  }
  if (!includeHistory) {
    if (row.standing === "retracted") return false;
    if (row.standing === "superseded") {
      if (options.asOfValid === undefined && options.asOfRecorded === undefined) return false;
    } else if (row.expired_at !== null && row.expired_at !== undefined) {
      return false;
    }
  }
  if (!standingAllowed(row.standing, options.minStanding)) return false;
  return temporalBeliefVisible(row, options.asOfValid, options.asOfRecorded);
}

interface HydrateInternalResult {
  map: Map<string, HydratedEvidenceRow>;
  rows: HydratedEvidenceRow[];
  meta: HydrationMeta;
}

function hydrateTableBatch(
  db: DatabaseHandle,
  spec: HydrateSpec,
  ids: readonly string[] | Iterable<string> | string,
  options: HydrateEvidenceBatchOptions = {},
): HydrateInternalResult {
  const startedAt = performance.now();
  const uniqueIds = normalizeIds(ids);
  const chunkSize = normalizeChunkSize(options.chunkSize);
  const mode = options.mode === "light" ? "light" : "full";
  const visibilityMode = normalizeVisibilityMode(options);
  const scopeId =
    typeof options.scopeId === "string" && options.scopeId.length > 0
      ? options.scopeId
      : undefined;
  const useMemo = options.useMemo !== false && scopeId !== undefined;
  const maxCacheEntries = clampInteger(options.maxCacheEntries, 32_768, 64, 131_072);
  const maxCachedScopes = clampInteger(options.maxCachedScopes, 32, 1, 256);
  const stats = hydrateStatsFor(db, spec);

  const meta: HydrationMeta = {
    requested: uniqueIds.length,
    found: 0,
    filteredOut: 0,
    chunks: 0,
    queries: 0,
    cacheHits: 0,
    cacheMisses: 0,
    memoized: false,
    statementsPrepared: 0,
    statementReuses: 0,
    elapsedMs: 0,
  };

  if (uniqueIds.length === 0) {
    meta.elapsedMs = Math.max(0, performance.now() - startedAt);
    const empty = new Map<string, HydratedEvidenceRow>();
    return { map: empty, rows: [], meta };
  }

  const memo = HYDRATE_MEMOS[spec];
  let scopeMemos: Map<string, HydrateCacheEntry> | undefined;
  let cacheEntry: HydrateCacheEntry | undefined;
  let epoch: string | null = null;
  const memoKey = scopeId !== undefined ? `${scopeId}\u0000${mode}` : "";
  if (useMemo && scopeId !== undefined) {
    epoch = resolveHydrateEpoch(db, spec, scopeId, options.epoch);
    if (epoch !== null) {
      scopeMemos = memo.get(db);
      if (!scopeMemos) {
        scopeMemos = new Map();
        memo.set(db, scopeMemos);
      }
      const existing = scopeMemos.get(memoKey);
      if (existing !== undefined && existing.epoch === epoch) {
        cacheEntry = existing;
        // Refresh scope LRU order.
        scopeMemos.delete(memoKey);
        scopeMemos.set(memoKey, existing);
      } else {
        cacheEntry = { epoch, rows: new Map() };
        scopeMemos.delete(memoKey);
        scopeMemos.set(memoKey, cacheEntry);
        while (scopeMemos.size > maxCachedScopes) {
          const oldest = scopeMemos.keys().next().value;
          if (oldest === undefined) break;
          scopeMemos.delete(oldest);
        }
      }
      meta.memoized = true;
    }
  }

  const missing: string[] = [];
  const resolved = new Map<string, HydratedEvidenceRow | null>();
  if (useMemo && cacheEntry !== undefined) {
    for (const id of uniqueIds) {
      if (cacheEntry.rows.has(id)) {
        meta.cacheHits += 1;
        resolved.set(id, cacheEntry.rows.get(id) ?? null);
      } else {
        meta.cacheMisses += 1;
        missing.push(id);
      }
    }
  } else {
    meta.cacheMisses = uniqueIds.length;
    for (const id of uniqueIds) missing.push(id);
  }

  let statementsPrepared = 0;
  if (missing.length > 0) {
    const chunkCount = Math.ceil(missing.length / chunkSize);
    const sql = inClauseStatement(db, spec, mode, Math.min(chunkSize, missing.length));
    // The last chunk may be shorter; keep one statement per distinct arity and
    // reuse it across every full chunk.
    const statementByArity = new Map<number, Statement>();
    for (let offset = 0; offset < missing.length; offset += chunkSize) {
      const chunk = missing.slice(offset, offset + chunkSize);
      const arity = chunk.length;
      let statement = statementByArity.get(arity);
      if (statement === undefined) {
        const chunkSql =
          arity === Math.min(chunkSize, missing.length)
            ? sql
            : inClauseStatement(db, spec, mode, arity);
        const prepared = preparedStatement(db, chunkSql);
        statement = prepared.statement;
        if (!prepared.fromCache) statementsPrepared += 1;
        statementByArity.set(arity, statement);
      }
      meta.chunks += 1;
      meta.queries += 1;
      stats.chunks += 1;
      let rows: HydratedEvidenceRow[] = [];
      try {
        rows = statement.all<HydratedEvidenceRow>(...chunk);
      } catch {
        rows = [];
      }
      const foundInChunk = new Map<string, HydratedEvidenceRow>();
      for (const row of rows) {
        const id = typeof row.id === "string" ? row.id : undefined;
        if (id !== undefined) foundInChunk.set(id, row);
      }
      for (const id of chunk) {
        const row = foundInChunk.get(id) ?? null;
        resolved.set(id, row);
        if (cacheEntry !== undefined) {
          cacheEntry.rows.set(id, row);
        }
      }
    }
    if (cacheEntry !== undefined) {
      while (cacheEntry.rows.size > maxCacheEntries) {
        const oldest = cacheEntry.rows.keys().next().value;
        if (oldest === undefined) break;
        cacheEntry.rows.delete(oldest);
      }
    }
  }

  meta.statementsPrepared = statementsPrepared;
  meta.statementReuses = Math.max(0, meta.chunks - statementsPrepared);
  stats.hits += meta.cacheHits;
  stats.misses += meta.cacheMisses;
  stats.queries += meta.queries;

  const map = new Map<string, HydratedEvidenceRow>();
  const rows: HydratedEvidenceRow[] = [];
  for (const id of uniqueIds) {
    const row = resolved.get(id);
    if (row === null || row === undefined) continue;
    if (scopeId !== undefined && row.scope_id !== undefined && row.scope_id !== scopeId) {
      meta.filteredOut += 1;
      continue;
    }
    if (!rowVisible(spec, row, options, visibilityMode)) {
      meta.filteredOut += 1;
      continue;
    }
    map.set(id, row);
    rows.push(row);
  }
  meta.found = rows.length;
  meta.elapsedMs = Math.max(0, performance.now() - startedAt);
  return { map, rows, meta };
}

function withHydrationMeta(
  map: Map<string, HydratedEvidenceRow>,
  rows: HydratedEvidenceRow[],
  meta: HydrationMeta,
): EvidenceHydrationMap {
  const result = map as EvidenceHydrationMap;
  Object.defineProperties(result, {
    rows: { value: rows, enumerable: false },
    requested: { value: meta.requested, enumerable: false },
    found: { value: meta.found, enumerable: false },
    filteredOut: { value: meta.filteredOut, enumerable: false },
    chunks: { value: meta.chunks, enumerable: false },
    queries: { value: meta.queries, enumerable: false },
    cacheHits: { value: meta.cacheHits, enumerable: false },
    cacheMisses: { value: meta.cacheMisses, enumerable: false },
    memoized: { value: meta.memoized, enumerable: false },
    statementsPrepared: { value: meta.statementsPrepared, enumerable: false },
    statementReuses: { value: meta.statementReuses, enumerable: false },
    elapsedMs: { value: meta.elapsedMs, enumerable: false },
    meta: { value: meta, enumerable: false },
  });
  return result;
}

/**
 * Batch-hydrates evidence rows by id using SQLite-safe `IN (...)` chunks.
 *
 * A provided `scopeId` enables the bounded scope-epoch memo (validated by
 * `readScopeEpochTuple` — O(1) `PRAGMA data_version` + one indexed epoch
 * lookup), so repeated warm visibility checks answer from the memo and any
 * write/raw-SQL update invalidates exactly that scope. Lookup rows are ordered
 * by the input id order; duplicate and empty input lists are handled.
 */
export function hydrateEvidenceBatchByIds(
  target: DatabaseHandle | DatabaseContainer,
  ids: readonly string[] | Iterable<string> | string,
  options: HydrateEvidenceBatchOptions | string = {},
): EvidenceHydrationMap {
  const db = resolveDatabase(target);
  const normalizedOptions =
    typeof options === "string" ? { scopeId: options } : options;
  const hydrated = hydrateTableBatch(db, "evidence", ids, normalizedOptions);
  return withHydrationMeta(hydrated.map, hydrated.rows, hydrated.meta);
}

/** Drops the scale hydration memo for one handle (or one scope). */
export function clearScaleHydrationMemo(
  target?: DatabaseHandle | DatabaseContainer,
  scopeId?: string,
): void {
  if (target === undefined) {
    // WeakMap entries clear only by handle; exposed for completeness.
    return;
  }
  const db = resolveDatabase(target);
  for (const spec of ["evidence", "beliefs"] as const) {
    const scopes = HYDRATE_MEMOS[spec].get(db);
    if (!scopes) continue;
    if (scopeId === undefined) {
      scopes.clear();
    } else {
      for (const key of [...scopes.keys()]) {
        if (key.startsWith(`${scopeId}\u0000`)) scopes.delete(key);
      }
    }
  }
}

/** Numeric content-free memo counters for one handle. */
export function scaleHydrationMemoStats(
  target: DatabaseHandle | DatabaseContainer,
  spec: HydrateSpec = "evidence",
): { hits: number; misses: number; queries: number; chunks: number; scopes: number } {
  const db = resolveDatabase(target);
  const stats = hydrateStatsFor(db, spec);
  return {
    hits: stats.hits,
    misses: stats.misses,
    queries: stats.queries,
    chunks: stats.chunks,
    scopes: HYDRATE_MEMOS[spec].get(db)?.size ?? 0,
  };
}

// ---------------------------------------------------------------------------
// 3. Bounded FTS5 + visibility-filtered shortlist
// ---------------------------------------------------------------------------

export type FtsShortlistTable = "evidence_fts" | "belief_fts";

export interface BoundedFtsShortlistInput {
  /** Database handle when passed as a single options object. */
  db?: DatabaseHandle;
  table?: FtsShortlistTable | "evidence" | "belief";
  itemType?: "evidence" | "belief";
  scopeId?: string;
  scope?: string;
  /** FTS5 MATCH expression (aliases: `match`, `query`, `ftsExpression`). */
  expression?: string;
  match?: string;
  query?: string;
  ftsExpression?: string;
  /** Optional token list used to build an OR expression when none is given. */
  tokens?: readonly string[];
  /** Optional strict AND expression unioned before the broad pass. */
  strictExpression?: string;
  strictMatch?: string;
  /** Requested visible hit count (default 200, hard max 1,000). */
  limit?: number;
  /** Raw FTS candidate overfetch factor (default 8, floor 256, max 2,000). */
  overfetch?: number;
  /** Explicit raw candidate cap; still bounded by MAX_FTS_CANDIDATE_LIMIT. */
  candidateLimit?: number;
  /** Visibility filter (default `live`). */
  visibility?: HydrationVisibilityMode;
  liveOnly?: boolean;
  includeHistory?: boolean;
  asOfValid?: number;
  asOfRecorded?: number;
  minStanding?: Standing;
  /** Optional caller-supplied allowlist of visible ids. */
  visibleIds?: ReadonlySet<string> | readonly string[] | ReadonlyMap<string, unknown>;
  allowedIds?: ReadonlySet<string> | readonly string[] | ReadonlyMap<string, unknown>;
  excludeIds?: ReadonlySet<string> | readonly string[];
  /** Set false to skip database visibility hydration (FTS scope only). */
  filterVisibility?: boolean;
  /** Disable the scope-epoch hydration memo. */
  useMemo?: boolean;
  mode?: "full" | "light";
  chunkSize?: number;
}

export interface BoundedFtsShortlistHit {
  id: string;
  type: "evidence" | "belief";
  score: number;
  content: string;
}

export interface BoundedFtsShortlistMeta {
  table: FtsShortlistTable;
  itemType: "evidence" | "belief";
  scopeId: string;
  expression: string;
  limit: number;
  candidateLimit: number;
  candidatesScanned: number;
  visibleCandidates: number;
  filteredOut: number;
  truncated: boolean;
  elapsedMs: number;
}

export type BoundedFtsShortlist = BoundedFtsShortlistHit[] & {
  readonly hits: BoundedFtsShortlistHit[];
  readonly items: BoundedFtsShortlistHit[];
  readonly table: FtsShortlistTable;
  readonly itemType: "evidence" | "belief";
  readonly scopeId: string;
  readonly expression: string;
  readonly limit: number;
  readonly candidateLimit: number;
  readonly candidatesScanned: number;
  readonly visibleCandidates: number;
  readonly filteredOut: number;
  readonly truncated: boolean;
  readonly elapsedMs: number;
  readonly meta: BoundedFtsShortlistMeta;
};

function normalizeFtsTableInput(input: BoundedFtsShortlistInput): {
  table: FtsShortlistTable;
  itemType: "evidence" | "belief";
} {
  const raw = input.table ?? input.itemType;
  if (raw === "evidence_fts" || raw === "evidence") {
    return { table: "evidence_fts", itemType: "evidence" };
  }
  if (raw === "belief_fts" || raw === "belief") {
    return { table: "belief_fts", itemType: "belief" };
  }
  throw new TypeError(
    `p70-scale-fastpath: invalid FTS table ${JSON.stringify(raw)} (expected evidence_fts | belief_fts)`,
  );
}

function expressionFromTokens(tokens: readonly string[]): string {
  const terms = tokens
    .filter((token): token is string => typeof token === "string" && token.trim().length > 0)
    .map((token) => `"${token.trim().replace(/"/gu, "")}"`);
  return terms.join(" OR ");
}

function idSetFrom(
  source: ReadonlySet<string> | readonly string[] | ReadonlyMap<string, unknown> | undefined,
): Set<string> | undefined {
  if (source === undefined) return undefined;
  if (source instanceof Set) return new Set(source);
  if (Array.isArray(source)) return new Set(source);
  return new Set((source as ReadonlyMap<string, unknown>).keys());
}

function makeShortlistResult(
  hits: BoundedFtsShortlistHit[],
  meta: BoundedFtsShortlistMeta,
): BoundedFtsShortlist {
  const result = hits as BoundedFtsShortlist;
  Object.defineProperties(result, {
    hits: { value: result, enumerable: false },
    items: { value: result, enumerable: false },
    table: { value: meta.table, enumerable: false },
    itemType: { value: meta.itemType, enumerable: false },
    scopeId: { value: meta.scopeId, enumerable: false },
    expression: { value: meta.expression, enumerable: false },
    limit: { value: meta.limit, enumerable: false },
    candidateLimit: { value: meta.candidateLimit, enumerable: false },
    candidatesScanned: { value: meta.candidatesScanned, enumerable: false },
    visibleCandidates: { value: meta.visibleCandidates, enumerable: false },
    filteredOut: { value: meta.filteredOut, enumerable: false },
    truncated: { value: meta.truncated, enumerable: false },
    elapsedMs: { value: meta.elapsedMs, enumerable: false },
    meta: { value: meta, enumerable: false },
  });
  return result;
}

function isDatabaseTarget(value: unknown): value is DatabaseHandle {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as Partial<DatabaseHandle>).prepare === "function" &&
    typeof (value as Partial<DatabaseHandle>).exec === "function"
  );
}

interface RawFtsRow {
  id?: unknown;
  content?: unknown;
  rank?: unknown;
}

/**
 * Bounded FTS5 shortlist with database visibility filtering.
 *
 * Runs at most one strict and one broad FTS query, each with a bound `LIMIT`
 * (so a 10k–60k scope never materializes the full posting list into JS) and
 * then visibility-filters only the bounded candidate ids in batched PK loads.
 * Candidate scoring is `max(0, -bm25(table, 0.0, 0.0, 1.0))`, ties break on
 * `id` ascending. Accepts `(db, input)` or a single `{ db, ...input }` object.
 */
export function queryBoundedFtsShortlist(
  target: DatabaseHandle | (BoundedFtsShortlistInput & { db: DatabaseHandle }),
  input?: BoundedFtsShortlistInput,
): BoundedFtsShortlist {
  const startedAt = performance.now();
  let db: DatabaseHandle;
  let options: BoundedFtsShortlistInput;
  if (isDatabaseTarget(target)) {
    db = target;
    options = input ?? {};
  } else {
    const objectInput = target as BoundedFtsShortlistInput & { db: DatabaseHandle };
    db = resolveDatabase({ db: objectInput.db });
    options = objectInput;
  }

  const { table, itemType } = normalizeFtsTableInput(options);
  const scopeId = options.scopeId ?? options.scope ?? "";
  const rawExpression =
    options.expression ??
    options.match ??
    options.query ??
    options.ftsExpression ??
    (Array.isArray(options.tokens) ? expressionFromTokens(options.tokens) : "");
  const expression = typeof rawExpression === "string" ? rawExpression.trim() : "";
  const strictRaw = options.strictExpression ?? options.strictMatch ?? "";
  const strictExpression = typeof strictRaw === "string" ? strictRaw.trim() : "";
  const limit = clampInteger(
    options.limit,
    DEFAULT_FTS_SHORTLIST_LIMIT,
    1,
    MAX_FTS_SHORTLIST_LIMIT,
  );
  const overfetch = clampInteger(
    options.overfetch,
    DEFAULT_FTS_SHORTLIST_OVERFETCH,
    1,
    32,
  );
  const requestedCandidateLimit =
    typeof options.candidateLimit === "number" && Number.isFinite(options.candidateLimit)
      ? Math.floor(options.candidateLimit)
      : Math.max(MIN_FTS_CANDIDATE_FLOOR, limit * overfetch);
  const candidateLimit = Math.min(
    MAX_FTS_CANDIDATE_LIMIT,
    Math.max(limit, requestedCandidateLimit),
  );

  const emptyMeta = (candidateCount = 0, filteredOut = 0, visibleCount = 0): BoundedFtsShortlistMeta => ({
    table,
    itemType,
    scopeId,
    expression: expression.length > 0 ? expression : strictExpression,
    limit,
    candidateLimit,
    candidatesScanned: candidateCount,
    visibleCandidates: visibleCount,
    filteredOut,
    truncated: false,
    elapsedMs: Math.max(0, performance.now() - startedAt),
  });
  if (scopeId.length === 0) {
    throw new TypeError("p70-scale-fastpath: scopeId must be a non-empty string");
  }
  if (expression.length === 0 && strictExpression.length === 0) {
    return makeShortlistResult([], emptyMeta());
  }

  // Visibility mode mirrors the engine: live default, history keeps
  // retracted/superseded/expired but not archived, all disables status filter.
  let visibilityMode: HydrationVisibilityMode;
  if (options.visibility !== undefined) {
    visibilityMode = options.visibility;
  } else if (options.liveOnly === true) {
    visibilityMode = "live";
  } else if (options.includeHistory === true) {
    visibilityMode = "history";
  } else {
    visibilityMode = "live";
  }
  const filterVisibility = options.filterVisibility !== false;
  const allowedIds = idSetFrom(options.allowedIds ?? options.visibleIds);
  const excludedIds = idSetFrom(options.excludeIds) ?? new Set<string>();
  if (allowedIds !== undefined && allowedIds.size === 0) {
    return makeShortlistResult([], emptyMeta());
  }

  // Eligibility allow/exclude sets must constrain the SQL query itself so an
  // ineligible arm head can never consume the bounded FTS LIMIT before the JS
  // visibility filter runs. The default unfiltered path keeps the exact SQL.
  const hasAllowedIds = allowedIds !== undefined;
  const hasExcludedIds = excludedIds.size > 0;
  const allowedIdsJson = hasAllowedIds ? JSON.stringify([...allowedIds]) : undefined;
  const excludedIdsJson = hasExcludedIds ? JSON.stringify([...excludedIds]) : undefined;
  const querySql =
    hasAllowedIds || hasExcludedIds
      ? `SELECT id, content, bm25(${table}, 0.0, 0.0, 1.0) AS rank FROM ${table}
        WHERE ${table} MATCH ? AND scope_id = ?${
          hasAllowedIds ? " AND id IN (SELECT value FROM json_each(?))" : ""
        }${
          hasExcludedIds ? " AND id NOT IN (SELECT value FROM json_each(?))" : ""
        } ORDER BY rank LIMIT ?`
      : `SELECT id, content, bm25(${table}, 0.0, 0.0, 1.0) AS rank FROM ${table}
    WHERE ${table} MATCH ? AND scope_id = ? ORDER BY rank LIMIT ?`;
  const collectExpression = (
    matchExpression: string,
    cap: number,
    into: Map<string, BoundedFtsShortlistHit>,
  ): number => {
    if (matchExpression.length === 0 || cap <= 0) return 0;
    let rows: RawFtsRow[];
    try {
      const { statement } = preparedStatement(db, querySql);
      const params: Array<string | number> = [matchExpression, scopeId];
      if (allowedIdsJson !== undefined) params.push(allowedIdsJson);
      if (excludedIdsJson !== undefined) params.push(excludedIdsJson);
      params.push(cap);
      rows = statement.all<RawFtsRow>(...params);
    } catch {
      return 0;
    }
    let processed = 0;
    for (const row of rows) {
      if (typeof row?.id !== "string" || row.id.length === 0) continue;
      processed += 1;
      if (allowedIds !== undefined && !allowedIds.has(row.id)) continue;
      if (excludedIds.has(row.id)) continue;
      const rawRank = typeof row.rank === "number" && Number.isFinite(row.rank) ? row.rank : 0;
      const score = Math.max(0, -rawRank);
      const content = typeof row.content === "string" ? row.content : "";
      const prior = into.get(row.id);
      if (prior === undefined || score > prior.score) {
        into.set(row.id, { id: row.id, type: itemType, score, content });
      }
    }
    return processed;
  };

  const rawHits = new Map<string, BoundedFtsShortlistHit>();
  let candidatesScanned = 0;
  if (strictExpression.length > 0) {
    candidatesScanned += collectExpression(
      strictExpression,
      Math.min(60, candidateLimit),
      rawHits,
    );
  }
  if (expression.length > 0) {
    candidatesScanned += collectExpression(expression, candidateLimit, rawHits);
  }
  const candidates = [...rawHits.values()].sort(
    (a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );

  let visibleCandidates: BoundedFtsShortlistHit[];
  let filteredOut = 0;
  if (!filterVisibility) {
    visibleCandidates = candidates;
  } else if (candidates.length === 0) {
    visibleCandidates = [];
  } else {
    const hydrateOptions: HydrateEvidenceBatchOptions = {
      scopeId,
      mode: options.mode === "full" ? "full" : "light",
      visibility: visibilityMode,
      useMemo: options.useMemo,
      ...(options.chunkSize !== undefined ? { chunkSize: options.chunkSize } : {}),
      ...(options.asOfValid !== undefined ? { asOfValid: options.asOfValid } : {}),
      ...(options.asOfRecorded !== undefined ? { asOfRecorded: options.asOfRecorded } : {}),
      ...(options.minStanding !== undefined ? { minStanding: options.minStanding } : {}),
    };
    const spec = itemType === "evidence" ? "evidence" : "beliefs";
    const hydrated = hydrateTableBatch(
      db,
      spec,
      candidates.map((candidate) => candidate.id),
      hydrateOptions,
    );
    visibleCandidates = [];
    for (const candidate of candidates) {
      const row = hydrated.map.get(candidate.id);
      if (row === undefined) {
        filteredOut += 1;
        continue;
      }
      visibleCandidates.push(candidate);
    }
  }

  const hits = visibleCandidates.slice(0, limit);
  const truncated =
    candidatesScanned >= candidateLimit || visibleCandidates.length > limit;
  const meta: BoundedFtsShortlistMeta = {
    table,
    itemType,
    scopeId,
    expression: expression.length > 0 ? expression : strictExpression,
    limit,
    candidateLimit,
    candidatesScanned,
    visibleCandidates: visibleCandidates.length,
    filteredOut,
    truncated,
    elapsedMs: Math.max(0, performance.now() - startedAt),
  };
  return makeShortlistResult(hits, meta);
}

// ---------------------------------------------------------------------------
// 4. Bounded admission and backpressure controller
// ---------------------------------------------------------------------------

export type RecallAdmissionRejectionReason =
  | "queue_full"
  | "queue_timeout"
  | "saturated"
  | "controller_closed"
  | "controller_paused"
  | "aborted";

export interface RecallAdmissionRejected {
  admitted: false;
  statusCode: 429 | 503;
  retryAfterSec: number;
  reason: RecallAdmissionRejectionReason;
  queuedMs: number;
  active: number;
  queued: number;
}

export interface RecallAdmissionLease {
  readonly id: number;
  readonly waitMs: number;
  readonly released: boolean;
  release(): void;
}

export interface RecallAdmissionGranted {
  admitted: true;
  lease: RecallAdmissionLease;
  waitMs: number;
  active: number;
  queued: number;
}

export type RecallAdmissionResult = RecallAdmissionGranted | RecallAdmissionRejected;

export interface RecallAdmissionOptions {
  /** Maximum concurrent heavy operations (default 4). */
  maxConcurrent?: number;
  /** Alias of `maxConcurrent`. */
  maxConcurrentHeavy?: number;
  /** Maximum waiting callers (default 32). */
  maxQueue?: number;
  /** Alias of `maxQueue`. */
  maxQueueSize?: number;
  /** Maximum wait for a slot (default 500 ms, hard-clamped to 1,000 ms). */
  maxWaitMs?: number;
  /** Alias of `maxWaitMs`. */
  maxQueueWaitMs?: number;
  /** Alias of `maxWaitMs`. */
  waitTimeoutMs?: number;
  /** Numeric Retry-After seconds on rejection (default 1). */
  retryAfterSec?: number;
  /** Injected monotonic clock in milliseconds (default performance.now). */
  now?: () => number;
}

export interface RecallAdmissionStats {
  active: number;
  queued: number;
  admitted: number;
  rejected429: number;
  rejected503: number;
  waitTimeouts: number;
  maxActiveObserved: number;
  maxWaitMsObserved: number;
}

interface AdmissionWaiter {
  resolve: (result: RecallAdmissionResult) => void;
  enqueuedAt: number;
  waitBudgetMs: number;
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

function normalizePositiveInteger(
  value: unknown,
  fallback: number,
  field: string,
  min: number,
): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new RangeError(`p70-scale-fastpath: ${field} must be an integer >= ${min}`);
  }
  return Math.floor(value);
}

/**
 * Bounded concurrency gate with a bounded FIFO wait queue.
 *
 * Under saturation:
 *  - an immediate queue-full (or non-waiting `tryAcquire`) rejects with
 *    HTTP 429 and `retryAfterSec`;
 *  - a waiter that exhausts its bounded wait (clamped to <= 1,000 ms) rejects
 *    with HTTP 503 and `retryAfterSec`.
 * Every granted result carries an idempotent `release()` lease; `release()`
 * hands the slot directly to the next FIFO waiter so concurrency never
 * exceeds `maxConcurrent`.
 */
export class RecallAdmissionController {
  readonly maxConcurrent: number;
  readonly maxQueue: number;
  readonly maxWaitMs: number;
  readonly retryAfterSec: number;
  private readonly nowFn: () => number;
  private readonly waiters: AdmissionWaiter[] = [];
  private activeCount = 0;
  private nextLeaseId = 1;
  private closed = false;
  private paused = false;
  private totalAdmitted = 0;
  private totalRejected429 = 0;
  private totalRejected503 = 0;
  private totalWaitTimeouts = 0;
  private maxActiveObserved = 0;
  private maxWaitMsObserved = 0;

  constructor(options: RecallAdmissionOptions | number = {}) {
    const opts: RecallAdmissionOptions =
      typeof options === "number" ? { maxConcurrent: options } : options;
    this.maxConcurrent = normalizePositiveInteger(
      opts.maxConcurrent ?? opts.maxConcurrentHeavy,
      DEFAULT_RECALL_ADMISSION_MAX_CONCURRENT,
      "maxConcurrent",
      1,
    );
    this.maxQueue = normalizePositiveInteger(
      opts.maxQueue ?? opts.maxQueueSize,
      DEFAULT_RECALL_ADMISSION_MAX_QUEUE,
      "maxQueue",
      0,
    );
    const rawWait = normalizePositiveInteger(
      opts.maxWaitMs ?? opts.maxQueueWaitMs ?? opts.waitTimeoutMs,
      DEFAULT_RECALL_ADMISSION_MAX_WAIT_MS,
      "maxWaitMs",
      0,
    );
    this.maxWaitMs = Math.min(MAX_RECALL_ADMISSION_WAIT_MS, rawWait);
    const rawRetry =
      typeof opts.retryAfterSec === "number" && Number.isFinite(opts.retryAfterSec)
        ? opts.retryAfterSec
        : DEFAULT_RECALL_ADMISSION_RETRY_AFTER_SEC;
    this.retryAfterSec = Math.max(0, rawRetry);
    this.nowFn = opts.now ?? (() => performance.now());
  }

  get active(): number {
    return this.activeCount;
  }

  get queued(): number {
    return this.waiters.length;
  }

  get available(): number {
    return Math.max(0, this.maxConcurrent - this.activeCount);
  }

  /** True once `close()` has been called. */
  get isClosed(): boolean {
    return this.closed;
  }

  private reject(
    reason: RecallAdmissionRejectionReason,
    statusCode: 429 | 503,
    queuedMs: number,
  ): RecallAdmissionRejected {
    if (statusCode === 429) this.totalRejected429 += 1;
    else this.totalRejected503 += 1;
    if (reason === "queue_timeout") this.totalWaitTimeouts += 1;
    return {
      admitted: false,
      statusCode,
      retryAfterSec: this.retryAfterSec,
      reason,
      queuedMs: Math.max(0, queuedMs),
      active: this.activeCount,
      queued: this.waiters.length,
    };
  }

  private makeLease(waitMs: number): RecallAdmissionLease {
    const controller = this;
    const id = this.nextLeaseId++;
    let released = false;
    const lease: RecallAdmissionLease = {
      id,
      waitMs: Math.max(0, waitMs),
      get released(): boolean {
        return released;
      },
      release(): void {
        if (released) return;
        released = true;
        controller.releaseSlot();
      },
    };
    return lease;
  }

  private grant(waitMs: number): RecallAdmissionGranted {
    this.activeCount += 1;
    if (this.activeCount > this.maxActiveObserved) this.maxActiveObserved = this.activeCount;
    if (waitMs > this.maxWaitMsObserved) this.maxWaitMsObserved = waitMs;
    this.totalAdmitted += 1;
    return {
      admitted: true,
      lease: this.makeLease(waitMs),
      waitMs: Math.max(0, waitMs),
      active: this.activeCount,
      queued: this.waiters.length,
    };
  }

  private cleanupWaiter(waiter: AdmissionWaiter): void {
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer);
      waiter.timer = undefined;
    }
    if (waiter.signal && waiter.onAbort) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
  }

  private removeWaiter(waiter: AdmissionWaiter): void {
    const index = this.waiters.indexOf(waiter);
    if (index >= 0) this.waiters.splice(index, 1);
  }

  private dispatch(): void {
    while (this.activeCount < this.maxConcurrent && this.waiters.length > 0) {
      const waiter = this.waiters.shift() as AdmissionWaiter;
      if (waiter.settled) continue;
      waiter.settled = true;
      this.cleanupWaiter(waiter);
      const waitMs = Math.max(0, this.nowFn() - waiter.enqueuedAt);
      waiter.resolve(this.grant(waitMs));
    }
  }

  private releaseSlot(): void {
    if (this.activeCount > 0) this.activeCount -= 1;
    if (this.waiters.length > 0) {
      if (this.closed || this.paused) {
        this.drainWaiters(
          this.closed ? "controller_closed" : "controller_paused",
          503,
        );
        return;
      }
      this.dispatch();
    }
  }

  private drainWaiters(
    reason: RecallAdmissionRejectionReason,
    statusCode: 429 | 503,
  ): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift() as AdmissionWaiter;
      if (waiter.settled) continue;
      waiter.settled = true;
      this.cleanupWaiter(waiter);
      waiter.resolve(
        this.reject(reason, statusCode, Math.max(0, this.nowFn() - waiter.enqueuedAt)),
      );
    }
  }

  /** Releases one granted lease. Public alias for callers that hold a lease id. */
  release(lease: Pick<RecallAdmissionLease, "release">): void {
    lease.release();
  }

  /**
   * Non-blocking admission attempt. Returns a granted lease when a slot is
   * immediately available; otherwise rejects immediately with 429/503.
   */
  tryAcquire(): RecallAdmissionResult {
    if (this.closed) return this.reject("controller_closed", 503, 0);
    if (this.paused) return this.reject("controller_paused", 503, 0);
    if (this.activeCount < this.maxConcurrent) return this.grant(0);
    if (this.waiters.length >= this.maxQueue) {
      return this.reject("queue_full", 429, 0);
    }
    return this.reject("saturated", 429, 0);
  }

  /**
   * Request admission, waiting up to the bounded queue budget when saturated.
   * The returned result is typed and never throws under overload.
   */
  acquire(options: { waitMs?: number; signal?: AbortSignal } = {}): Promise<RecallAdmissionResult> {
    const startedAt = this.nowFn();
    if (this.closed) return Promise.resolve(this.reject("controller_closed", 503, 0));
    if (this.paused) return Promise.resolve(this.reject("controller_paused", 503, 0));
    if (options.signal?.aborted) {
      return Promise.resolve(this.reject("aborted", 503, 0));
    }
    if (this.activeCount < this.maxConcurrent) {
      return Promise.resolve(this.grant(0));
    }
    if (this.waiters.length >= this.maxQueue) {
      return Promise.resolve(this.reject("queue_full", 429, 0));
    }
    let requestedWait = this.maxWaitMs;
    if (options.waitMs !== undefined) {
      if (typeof options.waitMs !== "number" || !Number.isFinite(options.waitMs) || options.waitMs < 0) {
        return Promise.resolve(this.reject("queue_timeout", 503, 0));
      }
      requestedWait = Math.min(
        MAX_RECALL_ADMISSION_WAIT_MS,
        Math.min(this.maxWaitMs, Math.floor(options.waitMs)),
      );
    }
    if (requestedWait <= 0) {
      return Promise.resolve(this.reject("queue_timeout", 503, 0));
    }

    return new Promise<RecallAdmissionResult>((resolve) => {
      const waiter: AdmissionWaiter = {
        resolve,
        enqueuedAt: startedAt,
        waitBudgetMs: requestedWait,
        settled: false,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
      };
      const timeout = (): void => {
        if (waiter.settled) return;
        waiter.settled = true;
        this.removeWaiter(waiter);
        this.cleanupWaiter(waiter);
        resolve(
          this.reject(
            "queue_timeout",
            503,
            Math.max(0, this.nowFn() - waiter.enqueuedAt),
          ),
        );
      };
      waiter.timer = setTimeout(timeout, requestedWait);
      if (options.signal !== undefined) {
        waiter.onAbort = (): void => {
          if (waiter.settled) return;
          waiter.settled = true;
          this.removeWaiter(waiter);
          this.cleanupWaiter(waiter);
          resolve(
            this.reject(
              "aborted",
              503,
              Math.max(0, this.nowFn() - waiter.enqueuedAt),
            ),
          );
        };
        options.signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  /** Alias of `acquire`. */
  admit(options: { waitMs?: number; signal?: AbortSignal } = {}): Promise<RecallAdmissionResult> {
    return this.acquire(options);
  }

  /** Alias of `tryAcquire`. */
  tryAdmit(): RecallAdmissionResult {
    return this.tryAcquire();
  }

  /** Rejects queued and future callers with 503 until `resume()` or close. */
  pause(): void {
    this.paused = true;
    this.drainWaiters("controller_paused", 503);
  }

  resume(): void {
    if (this.closed) return;
    this.paused = false;
    this.dispatch();
  }

  /** Closes the gate, rejecting queued and future callers with 503. */
  close(): void {
    this.closed = true;
    this.drainWaiters("controller_closed", 503);
  }

  stats(): RecallAdmissionStats {
    return {
      active: this.activeCount,
      queued: this.waiters.length,
      admitted: this.totalAdmitted,
      rejected429: this.totalRejected429,
      rejected503: this.totalRejected503,
      waitTimeouts: this.totalWaitTimeouts,
      maxActiveObserved: this.maxActiveObserved,
      maxWaitMsObserved: this.maxWaitMsObserved,
    };
  }

  snapshot(): RecallAdmissionStats {
    return this.stats();
  }
}

// ---------------------------------------------------------------------------
// 5. Streaming fast-restore batch planner
// ---------------------------------------------------------------------------

export interface FastRestoreFileLike {
  path: string;
  bytes: number;
  sha256?: string;
  mode?: number;
}

export interface FastRestoreManifestLike {
  databaseFile?: string;
  auditHeadHash?: string;
  counts?: Readonly<Record<string, number>>;
  files?: readonly FastRestoreFileLike[];
}

export interface FastRestorePlanInput extends FastRestoreManifestLike {
  db?: DatabaseHandle;
  totalRows?: number;
  rows?: number | readonly unknown[];
  rowCounts?: Readonly<Record<string, number>>;
  batchSize?: number;
  chunkSize?: number;
  variableLimit?: number;
  maxFileChunkBytes?: number;
  tableColumnCounts?: Readonly<Record<string, number>>;
}

export interface FastRestorePlanOptions {
  batchSize?: number;
  chunkSize?: number;
  variableLimit?: number;
  maxFileChunkBytes?: number;
  tableColumnCounts?: Readonly<Record<string, number>>;
}

export interface FastRestoreBatch {
  index: number;
  phase: "bulk_insert";
  startRow: number;
  endRow: number;
  rowCount: number;
  transaction: "BEGIN IMMEDIATE";
  commit: "COMMIT";
  multiRowInsert: true;
  rowsPerStatement: number;
  statementCount: number;
  deferredFts: true;
  deferredIndexes: true;
}

export interface FastRestoreFileChunk {
  index: number;
  offset: number;
  length: number;
}

export interface FastRestoreFilePlan {
  path: string;
  bytes: number;
  sha256?: string;
  mode?: number;
  isDatabase: boolean;
  chunks: FastRestoreFileChunk[];
}

export interface FastRestorePhase {
  id:
    | "verify_checksums"
    | "publish_files"
    | "bulk_insert"
    | "rebuild_fts"
    | "rebuild_indexes"
    | "verify_parity";
  order: number;
  beforeTargetWrites?: boolean;
  streaming?: boolean;
  singlePass?: boolean;
  runCount?: number;
  batches?: number;
  tables?: readonly string[];
}

export interface FastRestorePlan {
  schema: typeof FAST_RESTORE_PLAN_SCHEMA;
  batchSize: number;
  chunkSize: number;
  totalRows: number;
  batchCount: number;
  fileCount: number;
  totalFileBytes: number;
  variableLimit: number;
  columnsPerRow: number;
  rowsPerStatement: number;
  batches: FastRestoreBatch[];
  files: FastRestoreFilePlan[];
  pragmas: readonly string[];
  phases: readonly FastRestorePhase[];
  singleFinalFtsRebuild: {
    enabled: true;
    runCount: 1;
    tables: readonly string[];
    strategy: "deferred_single_final_pass";
  };
  singleFinalIndexRebuild: {
    enabled: true;
    runCount: 1;
    deferSecondaryIndexes: true;
    tables: readonly string[];
    strategy: "deferred_single_final_pass";
  };
  checksumParity: {
    algorithm: "sha256";
    verifyBeforePublish: true;
    streaming: true;
    parity: 1;
  };
  recallParity: {
    parity: 1;
    verifyAuditChain: true;
    verifyCounts: true;
    rebuildFtsSinglePass: true;
    rebuildIndexesSinglePass: true;
  };
}

const DEFAULT_RESTORE_TABLE_COLUMNS: Readonly<Record<string, number>> = Object.freeze({
  evidence: 22,
  beliefs: 27,
  vectors: 8,
  derivations: 8,
  entity_links: 8,
  relations: 9,
  entities: 8,
  tombstones: 9,
  audit_log: 9,
  work_orders: 14,
  encryption_keys: 8,
  scopes: 8,
  principals: 7,
});

function sumPositiveCounts(counts: Readonly<Record<string, number>>): number {
  let total = 0;
  for (const value of Object.values(counts)) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      total += Math.floor(value);
    }
  }
  return total;
}

function normalizeRestoreBatchSize(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_FAST_RESTORE_BATCH_SIZE;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    throw new RangeError("p70-scale-fastpath: batchSize must be >= 1");
  }
  return Math.min(MAX_FAST_RESTORE_BATCH_SIZE, Math.floor(value));
}

function normalizeRestoreFiles(
  input: FastRestoreManifestLike,
  maxFileChunkBytes: number,
): FastRestoreFilePlan[] {
  const files = Array.isArray(input.files) ? input.files : [];
  const databaseFile = input.databaseFile;
  return files.map((file) => {
    const bytes =
      typeof file.bytes === "number" && Number.isFinite(file.bytes) && file.bytes > 0
        ? Math.floor(file.bytes)
        : 0;
    const chunks: FastRestoreFileChunk[] = [];
    if (bytes === 0) {
      chunks.push({ index: 0, offset: 0, length: 0 });
    } else {
      let offset = 0;
      let index = 0;
      while (offset < bytes) {
        const length = Math.min(maxFileChunkBytes, bytes - offset);
        chunks.push({ index, offset, length });
        offset += length;
        index += 1;
      }
    }
    return {
      path: file.path,
      bytes,
      ...(file.sha256 !== undefined ? { sha256: file.sha256 } : {}),
      ...(file.mode !== undefined ? { mode: file.mode } : {}),
      isDatabase: databaseFile !== undefined && file.path === databaseFile,
      chunks,
    };
  });
}

/**
 * Deterministic streaming restore plan.
 *
 * Accepts `(manifest, options)`, `({ counts/files/totalRows, ...options })`,
 * `(totalRows, options)` or `(rowsArray, options)`. Output batches cover every
 * logical row exactly once, each bounded by `batchSize` and SQLite's
 * `variableLimit / maxColumnsPerRow` multi-row INSERT ceiling. The plan
 * pins WAL + `BEGIN IMMEDIATE` batched inserts, defers FTS/index writes to a
 * single final pass, verifies archive checksums chunk-by-chunk before any
 * target write and asserts audit/count/recall parity at the end.
 */
export function planFastRestoreBatches(
  input:
    | number
    | readonly unknown[]
    | (FastRestorePlanInput & FastRestorePlanOptions),
  maybeOptions: FastRestorePlanOptions | number = {},
): FastRestorePlan {
  const resolvedMaybeOptions: FastRestorePlanOptions =
    typeof maybeOptions === "number" ? { batchSize: maybeOptions } : maybeOptions;
  const inputRecord =
    isRecord(input) && !Array.isArray(input)
      ? (input as FastRestorePlanInput & FastRestorePlanOptions)
      : undefined;
  const inputOptions: FastRestorePlanOptions =
    inputRecord !== undefined
      ? {
          ...(inputRecord.batchSize !== undefined ? { batchSize: inputRecord.batchSize } : {}),
          ...(inputRecord.chunkSize !== undefined ? { chunkSize: inputRecord.chunkSize } : {}),
          ...(inputRecord.variableLimit !== undefined
            ? { variableLimit: inputRecord.variableLimit }
            : {}),
          ...(inputRecord.maxFileChunkBytes !== undefined
            ? { maxFileChunkBytes: inputRecord.maxFileChunkBytes }
            : {}),
          ...(inputRecord.tableColumnCounts !== undefined
            ? { tableColumnCounts: inputRecord.tableColumnCounts }
            : {}),
        }
      : {};
  const merged: FastRestorePlanOptions = {
    ...inputOptions,
    ...resolvedMaybeOptions,
  };
  let manifestLike: FastRestoreManifestLike = {};
  let totalRows = 0;
  if (typeof input === "number") {
    if (!Number.isFinite(input) || input < 0) {
      throw new RangeError("p70-scale-fastpath: totalRows must be a finite number >= 0");
    }
    totalRows = Math.floor(input);
  } else if (Array.isArray(input)) {
    totalRows = input.length;
  } else if (isRecord(input)) {
    const record = input as FastRestorePlanInput;
    manifestLike = record;
    if (typeof record.totalRows === "number") {
      if (!Number.isFinite(record.totalRows) || record.totalRows < 0) {
        throw new RangeError("p70-scale-fastpath: totalRows must be >= 0");
      }
      totalRows = Math.floor(record.totalRows);
    } else if (typeof record.rows === "number") {
      if (!Number.isFinite(record.rows) || record.rows < 0) {
        throw new RangeError("p70-scale-fastpath: rows must be >= 0");
      }
      totalRows = Math.floor(record.rows);
    } else if (Array.isArray(record.rows)) {
      totalRows = record.rows.length;
    } else if (record.rowCounts && isRecord(record.rowCounts)) {
      totalRows = sumPositiveCounts(record.rowCounts);
    } else if (record.counts && isRecord(record.counts)) {
      totalRows = sumPositiveCounts(record.counts);
    }
  } else {
    throw new TypeError("p70-scale-fastpath: invalid restore plan input");
  }
  const batchSize = normalizeRestoreBatchSize(
    merged.batchSize ?? merged.chunkSize,
  );
  const variableLimit = normalizePositiveInteger(
    merged.variableLimit,
    DEFAULT_FAST_RESTORE_VARIABLE_LIMIT,
    "variableLimit",
    10,
  );
  const maxFileChunkBytes = normalizePositiveInteger(
    merged.maxFileChunkBytes,
    DEFAULT_FAST_RESTORE_FILE_CHUNK_BYTES,
    "maxFileChunkBytes",
    1,
  );
  const tableColumnCounts: Record<string, number> = {
    ...DEFAULT_RESTORE_TABLE_COLUMNS,
    ...(merged.tableColumnCounts ?? {}),
  };
  const columnsPerRow = Math.max(
    1,
    ...Object.values(tableColumnCounts).filter(
      (value) => typeof value === "number" && Number.isFinite(value) && value > 0,
    ),
  );
  const rowsPerStatement = Math.max(1, Math.floor(variableLimit / columnsPerRow));

  const batches: FastRestoreBatch[] = [];
  if (totalRows > 0) {
    let startRow = 0;
    let index = 0;
    while (startRow < totalRows) {
      const endRow = Math.min(totalRows, startRow + batchSize);
      const rowCount = endRow - startRow;
      batches.push({
        index,
        phase: "bulk_insert",
        startRow,
        endRow,
        rowCount,
        transaction: "BEGIN IMMEDIATE",
        commit: "COMMIT",
        multiRowInsert: true,
        rowsPerStatement,
        statementCount: Math.ceil(rowCount / rowsPerStatement),
        deferredFts: true,
        deferredIndexes: true,
      });
      startRow = endRow;
      index += 1;
    }
  }

  const files = normalizeRestoreFiles(manifestLike, maxFileChunkBytes);
  const totalFileBytes = files.reduce((sum, file) => sum + file.bytes, 0);
  const pragmas = [
    "PRAGMA journal_mode = WAL",
    "PRAGMA synchronous = NORMAL",
    "PRAGMA temp_store = MEMORY",
    "PRAGMA busy_timeout = 30000",
    "PRAGMA cache_size = -65536",
    "PRAGMA mmap_size = 268435456",
  ];
  const ftsTables = ["evidence_fts", "belief_fts"] as const;
  const indexTables = ["evidence", "beliefs", "vectors"] as const;
  const phases: FastRestorePhase[] = [
    {
      id: "verify_checksums",
      order: 0,
      beforeTargetWrites: true,
      streaming: true,
    },
    {
      id: "publish_files",
      order: 1,
      streaming: true,
    },
    {
      id: "bulk_insert",
      order: 2,
      batches: batches.length,
    },
    {
      id: "rebuild_fts",
      order: 3,
      singlePass: true,
      runCount: 1,
      tables: [...ftsTables],
    },
    {
      id: "rebuild_indexes",
      order: 4,
      singlePass: true,
      runCount: 1,
      tables: [...indexTables],
    },
    {
      id: "verify_parity",
      order: 5,
      singlePass: true,
      runCount: 1,
    },
  ];

  return {
    schema: FAST_RESTORE_PLAN_SCHEMA,
    batchSize,
    chunkSize: batchSize,
    totalRows,
    batchCount: batches.length,
    fileCount: files.length,
    totalFileBytes,
    variableLimit,
    columnsPerRow,
    rowsPerStatement,
    batches,
    files,
    pragmas,
    phases,
    singleFinalFtsRebuild: {
      enabled: true,
      runCount: 1,
      tables: [...ftsTables],
      strategy: "deferred_single_final_pass",
    },
    singleFinalIndexRebuild: {
      enabled: true,
      runCount: 1,
      deferSecondaryIndexes: true,
      tables: [...indexTables],
      strategy: "deferred_single_final_pass",
    },
    checksumParity: {
      algorithm: "sha256",
      verifyBeforePublish: true,
      streaming: true,
      parity: 1,
    },
    recallParity: {
      parity: 1,
      verifyAuditChain: true,
      verifyCounts: true,
      rebuildFtsSinglePass: true,
      rebuildIndexesSinglePass: true,
    },
  };
}
