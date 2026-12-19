/**
 * Durable daemon job store (backlog D4a).
 *
 * Background `ingest`, `enrich`, `reembed` and `forget` jobs currently live in
 * per-process `Map`s inside `server.ts`. A daemon restart therefore erases the
 * only record that work was in flight: the browser's `jobId` 404s, `/health`
 * cannot say a run was interrupted, and an operator cannot tell a crashed run
 * from one that never started.
 *
 * `DaemonJobStore` persists that operational metadata in the same SQLite file
 * the engine already owns. The table is deliberately **not** part of the
 * knowledge graph: it is a sibling of `http_idempotency` and `git_connections`,
 * created additively with `CREATE TABLE IF NOT EXISTS` and never read or
 * written by `CortexEngine`. No evidence, belief or tombstone row is touched,
 * so the single-write-path obligation (`OB-02`) and the durable deletion
 * ledger (`OB-09`) are preserved by construction: this module never opens
 * either table.
 *
 * Lifecycle, in one line: `queued → running → completed | failed | aborted`,
 * plus `interrupted`, which only {@link DaemonJobStore.recoverOrphans} writes
 * for a previous boot's unfinished rows. Terminal rows are pruned per `kind` to
 * the newest `maxHistoryPerKind` (64 by default); `queued`/`running` rows are
 * never pruned, because a restart must still be able to find and interrupt
 * them.
 */

import type { DatabaseHandle, SqlValue } from "@mocaos/cortex-core";

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

export type DaemonJobKind = "ingest" | "enrich" | "reembed" | "forget";

/** Statuses that mean "this run is over"; the only rows retention may prune. */
export type DaemonJobTerminalStatus = "completed" | "failed" | "aborted" | "interrupted";

export type DaemonJobStatus = "queued" | "running" | DaemonJobTerminalStatus;

export const DAEMON_JOB_KINDS: readonly DaemonJobKind[] = Object.freeze([
  "ingest",
  "enrich",
  "reembed",
  "forget",
]);

export const DAEMON_JOB_STATUSES: readonly DaemonJobStatus[] = Object.freeze([
  "queued",
  "running",
  "completed",
  "failed",
  "aborted",
  "interrupted",
]);

const DAEMON_JOB_TERMINAL_STATUSES: readonly DaemonJobTerminalStatus[] = Object.freeze([
  "completed",
  "failed",
  "aborted",
  "interrupted",
]);

const KIND_SET: ReadonlySet<string> = new Set(DAEMON_JOB_KINDS);
const STATUS_SET: ReadonlySet<string> = new Set(DAEMON_JOB_STATUSES);
const TERMINAL_SET: ReadonlySet<string> = new Set(DAEMON_JOB_TERMINAL_STATUSES);

/** Default per-kind terminal history retained in `daemon_jobs`. */
export const DEFAULT_DAEMON_JOB_HISTORY = 64;

/** Written by restart recovery; kept verbatim so operators can grep for it. */
export const DAEMON_JOB_INTERRUPTED_ERROR = "daemon restarted before job completed";

/** Default `list()` row cap; a themed history is never unbounded by accident. */
const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1_000;

/** How many running jobs `/health` echoes back in the summary payload. */
const RUNNING_SUMMARY_LIMIT = 20;

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/**
 * Additive operational DDL. The three indexes are the read paths the daemon
 * actually uses: per-scope history, per-kind history, and the partial active
 * index that makes {@link DaemonJobStore.activeSummary} an index seek instead
 * of a table walk. `idx_daemon_jobs_active` is partial on purpose — terminal
 * rows never enter it, so `/health` never pays for retained history.
 */
const DAEMON_JOBS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS daemon_jobs (
  id            TEXT PRIMARY KEY,
  kind          TEXT NOT NULL,
  scope_id      TEXT NOT NULL,
  status        TEXT NOT NULL,
  last_status   TEXT,
  phase         TEXT,
  request_json  TEXT,
  progress_json TEXT,
  result_json   TEXT,
  error         TEXT,
  owner         TEXT NOT NULL,
  pid           INTEGER NOT NULL,
  created_at    INTEGER NOT NULL,
  started_at    INTEGER,
  heartbeat_at  INTEGER,
  finished_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_daemon_jobs_scope_created ON daemon_jobs(scope_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_daemon_jobs_kind_created ON daemon_jobs(kind, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_daemon_jobs_active ON daemon_jobs(created_at DESC) WHERE status IN ('queued','running');
`;

/**
 * Per-handle DDL guard, exactly like `AUX_SCHEMA_READY` in `server.ts`: the
 * schema is additive and idempotent, so re-running it would be *correct* but
 * pointless statement traffic on every construction.
 */
const DAEMON_JOBS_SCHEMA_READY = new WeakSet<DatabaseHandle>();

/** Create the operational table and indexes if they do not exist yet. */
export function ensureDaemonJobsSchema(db: DatabaseHandle): void {
  if (DAEMON_JOBS_SCHEMA_READY.has(db)) return;
  db.exec(DAEMON_JOBS_SCHEMA_SQL);
  DAEMON_JOBS_SCHEMA_READY.add(db);
}

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/**
 * The fields a caller must supply to persist a job. `owner`, `pid` and
 * `createdAt` default to the store's own identity and clock so a caller cannot
 * accidentally write an orphan that recovery will never claim. `request`,
 * `progress` and `result` are opaque JSON: the store serializes them verbatim
 * and never interprets them.
 */
export interface DaemonJobCreate {
  id: string;
  kind: DaemonJobKind;
  scopeId: string;
  status?: DaemonJobStatus;
  lastStatus?: DaemonJobTerminalStatus;
  phase?: string | null;
  request?: unknown;
  progress?: unknown;
  result?: unknown;
  error?: string | null;
  owner?: string;
  pid?: number;
  createdAt?: number;
  startedAt?: number;
  heartbeatAt?: number;
  finishedAt?: number;
}

/** A persisted job, exactly as read back from `daemon_jobs`. */
export interface DaemonJobRecord {
  id: string;
  kind: DaemonJobKind;
  scopeId: string;
  status: DaemonJobStatus;
  /** How the run actually ended, when that is finer than `status`. */
  lastStatus?: DaemonJobTerminalStatus;
  phase?: string;
  request?: unknown;
  progress?: unknown;
  result?: unknown;
  error?: string;
  /** Boot/process identity that owns this row; recovery keys off it. */
  owner: string;
  pid: number;
  createdAt: number;
  startedAt?: number;
  heartbeatAt?: number;
  finishedAt?: number;
}

/**
 * Mutable lifecycle fields. `null` clears a nullable column (`phase`, `error`)
 * or payload (`progress`, `result`); `undefined` leaves it untouched.
 */
export interface DaemonJobUpdate {
  status?: DaemonJobStatus;
  lastStatus?: DaemonJobTerminalStatus;
  phase?: string | null;
  progress?: unknown;
  result?: unknown;
  error?: string | null;
  startedAt?: number;
  heartbeatAt?: number;
  finishedAt?: number;
}

export interface DaemonJobListOptions {
  kind?: DaemonJobKind;
  scopeId?: string;
  /**
   * Scope allowlist. An **empty** array returns no rows — an allowlist with no
   * entries can never silently widen into "all scopes".
   */
  scopeIds?: readonly string[];
  status?: DaemonJobStatus;
  limit?: number;
  /** Rows to skip before the page; negative/non-finite values clamp to `0`. */
  offset?: number;
}

/**
 * Optional phase narrowing for {@link DaemonJobStore.latestForScope}.
 *
 * The ledger shares the `enrich` kind between graph enrichment and vision
 * captioning (vision rows carry `phase: "vision"`), so a scoped latest lookup
 * must be able to select or exclude one phase without a schema change.
 */
export interface DaemonJobLatestScopeOptions {
  /** Only rows whose `phase` equals this value. */
  phase?: string;
  /** Skip rows whose `phase` equals this value (`NULL` counts as absent). */
  excludePhase?: string;
}

/** Compact projection of one live job for the `/health` payload. */
export interface DaemonJobSummaryItem {
  id: string;
  kind: DaemonJobKind;
  scopeId: string;
  phase?: string;
  startedAt?: number;
  heartbeatAt?: number;
}

/**
 * `GET /health`'s O(1) view of daemon work. `running` is capped at
 * {@link RUNNING_SUMMARY_LIMIT} (identity/liveness only), `queued` and
 * `interrupted` are counts, and every field is clipped to the caller's
 * allowed scopes. `busy` is true iff the clipped active set is non-empty.
 */
export interface DaemonJobsSummary {
  busy: boolean;
  running: DaemonJobSummaryItem[];
  queued: number;
  interrupted: number;
}

export interface DaemonJobStoreOptions {
  /** Boot identity; must differ across restarts so recovery can claim rows. */
  owner?: string;
  pid?: number;
  /** Terminal rows kept per kind. Active rows are never pruned. */
  maxHistoryPerKind?: number;
  now?: () => number;
}

interface DaemonJobRow {
  id: string;
  kind: string;
  scope_id: string;
  status: string;
  last_status: string | null;
  phase: string | null;
  request_json: string | null;
  progress_json: string | null;
  result_json: string | null;
  error: string | null;
  owner: string;
  pid: number;
  created_at: number;
  started_at: number | null;
  heartbeat_at: number | null;
  finished_at: number | null;
}

interface DaemonJobSummaryRow {
  id: string;
  kind: string;
  scope_id: string;
  phase: string | null;
  started_at: number | null;
  heartbeat_at: number | null;
}

const SELECT_COLUMNS = `id, kind, scope_id, status, last_status, phase,
  request_json, progress_json, result_json, error, owner, pid,
  created_at, started_at, heartbeat_at, finished_at`;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

let OWNER_SEQUENCE = 0;

/**
 * Default owner: one fresh token per store instance. A restart constructs a new
 * store and therefore a new owner, which is exactly what makes the prior
 * boot's rows recoverable. No environment variable is read.
 */
function defaultOwner(pid: number, now: number): string {
  OWNER_SEQUENCE += 1;
  return `daemon-${pid}-${now.toString(36)}-${OWNER_SEQUENCE.toString(36)}`;
}

function normalizePid(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

function normalizeHistory(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_DAEMON_JOB_HISTORY;
  return Math.max(0, Math.trunc(value));
}

function normalizeLimit(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_LIST_LIMIT;
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.trunc(value)));
}

function normalizeOffset(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.trunc(value));
}

function requireKind(value: string): DaemonJobKind {
  if (!KIND_SET.has(value)) {
    throw new Error(`DaemonJobStore: kind must be one of ${DAEMON_JOB_KINDS.join(", ")}`);
  }
  return value as DaemonJobKind;
}

function requireStatus(value: string): DaemonJobStatus {
  if (!STATUS_SET.has(value)) {
    throw new Error(`DaemonJobStore: status must be one of ${DAEMON_JOB_STATUSES.join(", ")}`);
  }
  return value as DaemonJobStatus;
}

function requireTerminalStatus(value: string): DaemonJobTerminalStatus {
  if (!TERMINAL_SET.has(value)) {
    throw new Error(
      `DaemonJobStore: lastStatus must be one of ${DAEMON_JOB_TERMINAL_STATUSES.join(", ")}`,
    );
  }
  return value as DaemonJobTerminalStatus;
}

/** Distinct, non-empty scopes; an allowlist never grows by deduplication. */
function normalizeScopes(scopes: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of scopes) {
    const scope = raw.trim();
    if (scope.length === 0 || seen.has(scope)) continue;
    seen.add(scope);
    out.push(scope);
  }
  return out;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => "?").join(", ");
}

/** `undefined`/`null` store as SQL NULL; everything else as compact JSON. */
function encodePayload(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const json = JSON.stringify(value);
  return json === undefined ? null : json;
}

/** Tolerant read: corrupt or `null` JSON is absent, never a thrown error. */
function decodePayload(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed === null ? undefined : parsed;
  } catch {
    return undefined;
  }
}

function rowToRecord(row: DaemonJobRow): DaemonJobRecord {
  const record: DaemonJobRecord = {
    id: row.id,
    kind: row.kind as DaemonJobKind,
    scopeId: row.scope_id,
    status: row.status as DaemonJobStatus,
    owner: row.owner,
    pid: Number(row.pid),
    createdAt: Number(row.created_at),
  };
  if (row.last_status !== null) record.lastStatus = row.last_status as DaemonJobTerminalStatus;
  if (row.phase !== null) record.phase = row.phase;
  if (row.error !== null) record.error = row.error;
  const request = decodePayload(row.request_json);
  if (request !== undefined) record.request = request;
  const progress = decodePayload(row.progress_json);
  if (progress !== undefined) record.progress = progress;
  const result = decodePayload(row.result_json);
  if (result !== undefined) record.result = result;
  if (row.started_at !== null) record.startedAt = Number(row.started_at);
  if (row.heartbeat_at !== null) record.heartbeatAt = Number(row.heartbeat_at);
  if (row.finished_at !== null) record.finishedAt = Number(row.finished_at);
  return record;
}

/**
 * True for a durable vision-captioning run.
 *
 * Vision shares the frozen `enrich` job kind; its rows are identified by the
 * `vision` phase (and, for rows written before the phase column was populated,
 * the request's `vision: true` marker). Both status surfaces use this predicate
 * so an enrich lookup never returns a vision run, and a vision lookup never
 * returns a graph-enrichment run.
 */
export function isVisionDaemonJob(record: DaemonJobRecord): boolean {
  if (record.kind !== "enrich") return false;
  if (record.phase === "vision") return true;
  const request = record.request;
  if (typeof request !== "object" || request === null) return false;
  return (request as Record<string, unknown>)["vision"] === true;
}

function rowToSummary(row: DaemonJobSummaryRow): DaemonJobSummaryItem {
  const item: DaemonJobSummaryItem = {
    id: row.id,
    kind: row.kind as DaemonJobKind,
    scopeId: row.scope_id,
  };
  if (row.phase !== null) item.phase = row.phase;
  if (row.started_at !== null) item.startedAt = Number(row.started_at);
  if (row.heartbeat_at !== null) item.heartbeatAt = Number(row.heartbeat_at);
  return item;
}

function emptySummary(): DaemonJobsSummary {
  return { busy: false, running: [], queued: 0, interrupted: 0 };
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/**
 * Durable operational job ledger. This is the **only** writer of
 * `daemon_jobs`; knowledge-graph tables are never referenced.
 */
export class DaemonJobStore {
  readonly db: DatabaseHandle;
  readonly owner: string;
  readonly pid: number;
  readonly maxHistoryPerKind: number;
  private readonly nowFn: () => number;

  constructor(db: DatabaseHandle, options: DaemonJobStoreOptions = {}) {
    ensureDaemonJobsSchema(db);
    this.db = db;
    this.nowFn = options.now ?? (() => Date.now());
    this.pid = normalizePid(options.pid, process.pid);
    const configuredOwner = options.owner?.trim();
    this.owner =
      configuredOwner !== undefined && configuredOwner.length > 0
        ? configuredOwner
        : defaultOwner(this.pid, this.nowFn());
    this.maxHistoryPerKind = normalizeHistory(options.maxHistoryPerKind);
  }

  // ---- low-level ----

  private allRows<T>(sql: string, params: SqlValue[] = []): T[] {
    return this.db.prepare(sql).all<T>(...params);
  }

  // `bun:sqlite` resolves a miss to `null` while `node:sqlite` uses
  // `undefined`; the wrapper types only the latter, so normalise here.
  private getRow<T>(sql: string, params: SqlValue[] = []): T | undefined {
    return this.db.prepare(sql).get<T>(...params) ?? undefined;
  }

  private runSql(sql: string, params: SqlValue[] = []): number {
    return this.db.prepare(sql).run(...params).changes;
  }

  private countRows(sql: string, params: SqlValue[] = []): number {
    return this.getRow<{ n: number }>(sql, params)?.n ?? 0;
  }

  private rowById(id: string): DaemonJobRow | undefined {
    return this.getRow<DaemonJobRow>(
      `SELECT ${SELECT_COLUMNS} FROM daemon_jobs WHERE id = ?`,
      [id],
    );
  }

  /** The single retention query: newest N terminal rows of one kind survive. */
  private pruneKind(kind: string): number {
    return this.runSql(
      `DELETE FROM daemon_jobs
        WHERE kind = ?
          AND status NOT IN ('queued','running')
          AND id NOT IN (
            SELECT id FROM daemon_jobs
             WHERE kind = ?
               AND status NOT IN ('queued','running')
             ORDER BY created_at DESC, id DESC
             LIMIT ?
          )`,
      [kind, kind, this.maxHistoryPerKind],
    );
  }

  // ---- writes ----

  /**
   * Insert a job atomically. The caller owns `id` (the daemon already mints
   * stable ids such as `ingest_<base36>_<counter>`); the store owns identity
   * (`owner`, `pid`) and the creation timestamp unless explicitly overridden.
   */
  create(input: DaemonJobCreate): DaemonJobRecord {
    const id = input.id.trim();
    if (id.length === 0) throw new Error("DaemonJobStore.create: id must be non-empty");
    const scopeId = input.scopeId.trim();
    if (scopeId.length === 0) throw new Error("DaemonJobStore.create: scopeId must be non-empty");
    const kind = requireKind(input.kind);
    const status = input.status === undefined ? "queued" : requireStatus(input.status);
    const lastStatus =
      input.lastStatus === undefined ? null : requireTerminalStatus(input.lastStatus);
    const owner = input.owner?.trim();
    const createdAt = input.createdAt ?? this.nowFn();

    this.db.transaction(() => {
      this.runSql(
        `INSERT INTO daemon_jobs (
           id, kind, scope_id, status, last_status, phase,
           request_json, progress_json, result_json, error,
           owner, pid, created_at, started_at, heartbeat_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          kind,
          scopeId,
          status,
          lastStatus,
          input.phase ?? null,
          encodePayload(input.request),
          encodePayload(input.progress),
          encodePayload(input.result),
          input.error ?? null,
          owner !== undefined && owner.length > 0 ? owner : this.owner,
          normalizePid(input.pid, this.pid),
          Number(createdAt),
          input.startedAt ?? null,
          input.heartbeatAt ?? null,
          input.finishedAt ?? null,
        ],
      );
    });

    const row = this.rowById(id);
    if (row === undefined) throw new Error(`DaemonJobStore.create: job ${id} was not persisted`);
    return rowToRecord(row);
  }

  /**
   * Patch the mutable lifecycle fields. A transition into a terminal status
   * also runs the per-kind retention prune in the same transaction, so history
   * can never grow past `maxHistoryPerKind` even across a crash.
   */
  update(id: string, patch: DaemonJobUpdate): DaemonJobRecord | undefined {
    const existing = this.rowById(id);
    if (existing === undefined) return undefined;

    const sets: string[] = [];
    const params: SqlValue[] = [];
    const set = (column: string, value: SqlValue): void => {
      sets.push(`${column} = ?`);
      params.push(value);
    };

    if (patch.status !== undefined) set("status", requireStatus(patch.status));
    if (patch.lastStatus !== undefined) {
      set("last_status", requireTerminalStatus(patch.lastStatus));
    }
    if (patch.phase !== undefined) set("phase", patch.phase);
    if (patch.progress !== undefined) set("progress_json", encodePayload(patch.progress));
    if (patch.result !== undefined) set("result_json", encodePayload(patch.result));
    if (patch.error !== undefined) set("error", patch.error);
    if (patch.startedAt !== undefined) set("started_at", Number(patch.startedAt));
    if (patch.heartbeatAt !== undefined) set("heartbeat_at", Number(patch.heartbeatAt));
    if (patch.finishedAt !== undefined) set("finished_at", Number(patch.finishedAt));

    if (sets.length === 0) return rowToRecord(existing);

    const terminal = patch.status !== undefined && TERMINAL_SET.has(patch.status);
    this.db.transaction(() => {
      this.runSql(`UPDATE daemon_jobs SET ${sets.join(", ")} WHERE id = ?`, [...params, id]);
      if (terminal) this.pruneKind(existing.kind);
    });

    const row = this.rowById(id);
    return row === undefined ? undefined : rowToRecord(row);
  }

  /**
   * Claim crash recovery: every `queued`/`running` row owned by another boot
   * becomes `interrupted`, with a terminal timestamp and the documented error.
   * The current owner's live rows and all terminal rows are untouched. Returns
   * the number of rows recovered.
   */
  recoverOrphans(currentOwner: string = this.owner): number {
    const configured = currentOwner.trim();
    const owner = configured.length > 0 ? configured : this.owner;

    return this.db.transaction(() => {
      const kinds = this.allRows<{ kind: string }>(
        `SELECT DISTINCT kind FROM daemon_jobs
          WHERE status IN ('queued','running') AND owner <> ?`,
        [owner],
      );
      if (kinds.length === 0) return 0;

      const recovered = this.runSql(
        `UPDATE daemon_jobs
            SET status = 'interrupted',
                last_status = 'interrupted',
                finished_at = ?,
                error = ?
          WHERE status IN ('queued','running') AND owner <> ?`,
        [this.nowFn(), DAEMON_JOB_INTERRUPTED_ERROR, owner],
      );
      // Recovery writes terminal rows, so it must respect the same cap.
      for (const row of kinds) this.pruneKind(row.kind);
      return recovered;
    });
  }

  // ---- reads ----

  get(id: string): DaemonJobRecord | undefined {
    const row = this.rowById(id);
    return row === undefined ? undefined : rowToRecord(row);
  }

  /**
   * Most recent job of `kind` in `scopeId`; the durable twin of the old Map.
   *
   * `options.phase` / `options.excludePhase` filter the shared `enrich` kind so
   * vision (`phase: "vision"`) and graph enrichment can never shadow each other
   * in a scoped status answer.
   */
  latestForScope(
    kind: DaemonJobKind,
    scopeId: string,
    options: DaemonJobLatestScopeOptions = {},
  ): DaemonJobRecord | undefined {
    const conditions = ["kind = ?", "scope_id = ?"];
    const params: SqlValue[] = [requireKind(kind), scopeId];
    if (options.phase !== undefined) {
      if (options.phase === "vision") {
        conditions.push(
          "(COALESCE(phase, '') = 'vision' OR (request_json IS NOT NULL AND json_valid(request_json) AND COALESCE(json_extract(request_json, '$.vision'), 0) = 1))",
        );
      } else {
        conditions.push("phase = ?");
        params.push(options.phase);
      }
    }
    if (options.excludePhase !== undefined) {
      if (options.excludePhase === "vision") {
        conditions.push(
          "(COALESCE(phase, '') <> 'vision' AND NOT (request_json IS NOT NULL AND json_valid(request_json) AND COALESCE(json_extract(request_json, '$.vision'), 0) = 1))",
        );
      } else {
        conditions.push("COALESCE(phase, '') <> ?");
        params.push(options.excludePhase);
      }
    }
    const row = this.getRow<DaemonJobRow>(
      `SELECT ${SELECT_COLUMNS} FROM daemon_jobs
        WHERE ${conditions.join(" AND ")}
        ORDER BY created_at DESC, id DESC
        LIMIT 1`,
      params,
    );
    return row === undefined ? undefined : rowToRecord(row);
  }

  /**
   * Parameterized history read, newest first. `scopeIds` is an allowlist: an
   * empty array yields no rows, and scope ids are bound as parameters (never
   * interpolated), so a hostile id cannot widen the predicate.
   */
  list(options: DaemonJobListOptions = {}): DaemonJobRecord[] {
    const conditions: string[] = [];
    const params: SqlValue[] = [];

    if (options.kind !== undefined) {
      conditions.push("kind = ?");
      params.push(requireKind(options.kind));
    }
    if (options.scopeId !== undefined) {
      conditions.push("scope_id = ?");
      params.push(options.scopeId.trim());
    }
    if (options.scopeIds !== undefined) {
      const scopes = normalizeScopes(options.scopeIds);
      if (scopes.length === 0) return [];
      conditions.push(`scope_id IN (${placeholders(scopes.length)})`);
      params.push(...scopes);
    }
    if (options.status !== undefined) {
      conditions.push("status = ?");
      params.push(requireStatus(options.status));
    }

    const where = conditions.length === 0 ? "" : ` WHERE ${conditions.join(" AND ")}`;
    const rows = this.allRows<DaemonJobRow>(
      `SELECT ${SELECT_COLUMNS} FROM daemon_jobs${where}
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?`,
      [...params, normalizeLimit(options.limit), normalizeOffset(options.offset)],
    );
    return rows.map(rowToRecord);
  }

  /**
   * O(1) `/health` summary.
   *
   * The active half is served by the partial `idx_daemon_jobs_active` index
   * (only `queued`/`running` rows enter it) and the running projection is
   * capped at {@link RUNNING_SUMMARY_LIMIT}. The interrupted count is a bounded
   * count over retained terminal rows, not a walk of core tables. With an
   * allowlist, every clause is scope-filtered; an empty allowlist returns the
   * all-zero summary rather than another tenant's `busy: true`.
   */
  activeSummary(allowedScopes?: readonly string[]): DaemonJobsSummary {
    let scopeClause = "";
    let scopeParams: SqlValue[] = [];
    if (allowedScopes !== undefined) {
      const scopes = normalizeScopes(allowedScopes);
      if (scopes.length === 0) return emptySummary();
      scopeClause = ` AND scope_id IN (${placeholders(scopes.length)})`;
      scopeParams = scopes;
    }

    const running = this.allRows<DaemonJobSummaryRow>(
      // The `IN` predicate is written out verbatim so SQLite can prove it
      // implies the partial index's `WHERE status IN ('queued','running')`;
      // `status = 'running'` alone would fall back to a table scan.
      `SELECT id, kind, scope_id, phase, started_at, heartbeat_at
         FROM daemon_jobs
        WHERE status IN ('queued','running') AND status = 'running'${scopeClause}
        ORDER BY created_at DESC, id DESC
        LIMIT ${RUNNING_SUMMARY_LIMIT}`,
      scopeParams,
    ).map(rowToSummary);

    const queued = this.countRows(
      `SELECT COUNT(*) AS n FROM daemon_jobs
        WHERE status IN ('queued','running') AND status = 'queued'${scopeClause}`,
      scopeParams,
    );
    const interrupted = this.countRows(
      `SELECT COUNT(*) AS n FROM daemon_jobs WHERE status = 'interrupted'${scopeClause}`,
      scopeParams,
    );

    return { busy: running.length > 0 || queued > 0, running, queued, interrupted };
  }
}
