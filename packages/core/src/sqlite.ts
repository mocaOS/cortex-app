/**
 * Universal embedded SQLite wrapper.
 *
 * Uses `bun:sqlite` when running on Bun and `node:sqlite` (`DatabaseSync`) on
 * Node 22+. No native npm build addons, no Docker, no external service.
 */

import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { ensureProjectedEdgeTables } from "./p60-edge-projection.ts";

export type SqlValue = null | number | string | bigint | Uint8Array;

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface Statement {
  run(...params: SqlValue[]): RunResult;
  get<T = Record<string, unknown>>(...params: SqlValue[]): T | undefined;
  all<T = Record<string, unknown>>(...params: SqlValue[]): T[];
  /** Optional streaming cursor forwarding to native `bun:sqlite` / `node:sqlite` `.iterate()`. */
  iterate?<T = Record<string, unknown>>(...params: SqlValue[]): Iterable<T>;
  finalize(): void;
}

export type SqliteDriver = "bun:sqlite" | "node:sqlite";

/**
 * In-process storage telemetry of one database handle (doc 11 §8.5).
 *
 * `journalBusyRate` is H2's `journal_busy_rate`: the share of **write**
 * statements that raised `SQLITE_BUSY` / `database is locked` after the
 * configured `busy_timeout` expired, in percent. The denominator is
 * `totalWrites` (`.run()` calls plus mutating `.exec()` batches), never
 * `totalStatements`, so a read-heavy process cannot dilute the trigger below
 * the documented `> 0.5 %` threshold. `totalStatements` stays available as the
 * denominator-free activity counter. Every number here is an in-process integer
 * incremented on the statement path; reading it costs zero syscalls.
 */
export interface BusyMetrics {
  /** Every `run`/`get`/`all`/`exec` this handle issued. */
  totalStatements: number;
  /** The subset that can contend for the journal: `.run()` + mutating `exec`. */
  totalWrites: number;
  /** Statements that lost the journal race (`SQLITE_BUSY` / `database is locked`). */
  busyErrors: number;
  /** `busyErrors / totalWrites * 100` — percent, not a 0–1 fraction. */
  journalBusyRate: number;
}

/** All-zero {@link BusyMetrics} for a handle that does not track them. */
export const ZERO_BUSY_METRICS: Readonly<BusyMetrics> = Object.freeze({
  totalStatements: 0,
  totalWrites: 0,
  busyErrors: 0,
  journalBusyRate: 0,
});

export interface DatabaseHandle {
  readonly driver: SqliteDriver;
  readonly path: string;
  exec(sql: string): void;
  prepare(sql: string): Statement;
  transaction<T>(fn: () => T): T;
  /**
   * Async-safe exclusive transaction (BEGIN IMMEDIATE) that keeps the
   * connection's nesting depth so sync `transaction()` calls inside the
   * callback become savepoints. Used by chunked restore/rebuild loops that
   * await embedder promises between writes.
   */
  transactionAsync?<T>(fn: () => Promise<T>): Promise<T>;
  close(): void;
  /** Zero-syscall statement/busy counters; see {@link BusyMetrics}. */
  busyMetrics?(): BusyMetrics;
  /** Zero-syscall separated timing counters; see {@link TimingMetrics}. */
  timingMetrics?(): TimingMetrics;
  /** Add external (search/build/queue) or internal timing attribution (ms). */
  recordTiming?(bucket: TimingBucket, ms: number): void;
}

export type TimingBucket = "statement" | "lockWait" | "wal" | "build" | "search" | "queue";

export interface TimingMetrics {
  statementMs: number;
  lockWaitMs: number;
  walMs: number;
  buildMs: number;
  searchMs: number;
  queueMs: number;
}

export const ZERO_TIMING_METRICS: Readonly<TimingMetrics> = Object.freeze({
  statementMs: 0,
  lockWaitMs: 0,
  walMs: 0,
  buildMs: 0,
  searchMs: 0,
  queueMs: 0,
});

const SCHEMA_INIT_REGISTRY = new WeakMap<
  DatabaseHandle,
  { schemaVersion: number; keys: Set<string> }
>();

function probeSchemaVersion(db: DatabaseHandle): number {
  try {
    const row = db
      .prepare("PRAGMA schema_version")
      .get<{ schema_version?: number | bigint }>();
    return Number(row?.schema_version ?? 0);
  } catch {
    return 0;
  }
}

/** True when every named table/index/trigger/view already exists in sqlite_master. */
export function schemaObjectsPresent(
  db: DatabaseHandle,
  names: readonly string[],
): boolean {
  const unique = [...new Set(names.filter((name) => name.length > 0))];
  if (unique.length === 0) return true;
  try {
    const placeholders = unique.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT name FROM sqlite_master WHERE name IN (${placeholders})`)
      .all<{ name: string }>(...unique);
    return rows.length === unique.length;
  } catch {
    return false;
  }
}

/** Runs an idempotent schema upgrade at most once per (handle, key), probe-first. */
export function ensureSchemaOnce(
  db: DatabaseHandle,
  key: string,
  isReady: () => boolean,
  apply: () => void,
): void {
  let entry = SCHEMA_INIT_REGISTRY.get(db);
  const schemaVersion = probeSchemaVersion(db);
  if (!entry) {
    entry = { schemaVersion, keys: new Set<string>() };
    SCHEMA_INIT_REGISTRY.set(db, entry);
  } else if (entry.schemaVersion !== schemaVersion) {
    // DDL happened on this handle (drop/recreate/upgrade): re-probe honestly.
    entry.schemaVersion = schemaVersion;
    entry.keys.clear();
  }
  if (entry.keys.has(key)) return;
  if (isReady()) {
    entry.schemaVersion = probeSchemaVersion(db);
    entry.keys.add(key);
    return;
  }
  apply();
  entry.schemaVersion = probeSchemaVersion(db);
  entry.keys.add(key);
}

/** Extracts object names from CREATE ... IF NOT EXISTS SQL statements. */
export function extractSchemaObjectNames(sql: string): string[] {
  const names = new Set<string>();
  const re =
    /CREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX|TRIGGER|VIEW)\s+IF\s+NOT\s+EXISTS\s+([A-Za-z_][A-Za-z0-9_]*)/giu;
  for (const match of sql.matchAll(re)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names];
}

export const VECTOR_CHANGE_LOG_DDL = `
CREATE TABLE IF NOT EXISTS vector_change_log (
  scope_id TEXT NOT NULL,
  index_gen INTEGER NOT NULL,
  gen INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  embedder_id TEXT NOT NULL,
  dim INTEGER NOT NULL,
  writer_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert','delete','retract','rebuild')),
  target_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  target_kind TEXT NOT NULL,
  coverage TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope_id, index_gen, seq)
);
CREATE INDEX IF NOT EXISTS idx_vector_change_log_scope_seq
  ON vector_change_log(scope_id, index_gen, seq);
CREATE INDEX IF NOT EXISTS idx_vector_change_log_scope_retention
  ON vector_change_log(scope_id, index_gen DESC, seq DESC);
CREATE INDEX IF NOT EXISTS idx_vector_change_log_scope_latest
  ON vector_change_log(scope_id, index_gen DESC, seq DESC, rowid DESC);
`;

const VECTOR_CHANGE_LOG_OBJECTS = [
  "vector_change_log",
  "idx_vector_change_log_scope_seq",
  "idx_vector_change_log_scope_retention",
  "idx_vector_change_log_scope_latest",
] as const;

/** Additive migration: creates the reference-only vector change log once per handle. */
export function ensureVectorChangeLogSchema(db: DatabaseHandle): void {
  ensureSchemaOnce(
    db,
    "sqlite:vector-change-log",
    () => schemaObjectsPresent(db, VECTOR_CHANGE_LOG_OBJECTS),
    () => db.exec(VECTOR_CHANGE_LOG_DDL),
  );
}

type DatabaseCtor = new (path: string) => {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    iterate?(...params: unknown[]): Iterable<unknown>;
    finalize?(): void;
  };
  close(): void;
};

const requireFromHere = createRequire(import.meta.url);

/**
 * Cleanup callbacks bound to one database handle (Wave P4).
 *
 * The read-only cold-reader worker registers here so `db.close()` always
 * terminates its worker thread and rejects in-flight reads instead of leaving
 * a thread or file descriptor behind. Hooks run once, before the SQLite handle
 * closes, and a throwing hook can never prevent the handle from closing.
 */
const DATABASE_CLOSE_HOOKS = new WeakMap<DatabaseHandle, Set<() => void>>();

export function onDatabaseClose(db: DatabaseHandle, hook: () => void): void {
  if (!db || typeof db !== "object") return;
  let hooks = DATABASE_CLOSE_HOOKS.get(db);
  if (!hooks) {
    hooks = new Set();
    DATABASE_CLOSE_HOOKS.set(db, hooks);
  }
  hooks.add(hook);
}

/**
 * Keywords whose statement can contend for the write lock: DML, DDL, VACUUM and
 * transaction control. A leading `SELECT` (or a read-only `PRAGMA`) never
 * enters the H2 write denominator.
 */
const WRITE_KEYWORDS: ReadonlySet<string> = new Set([
  "ALTER",
  "ANALYZE",
  "ATTACH",
  "BEGIN",
  "COMMIT",
  "CREATE",
  "DELETE",
  "DETACH",
  "DROP",
  "END",
  "INSERT",
  "REINDEX",
  "RELEASE",
  "REPLACE",
  "ROLLBACK",
  "SAVEPOINT",
  "UPDATE",
  "VACUUM",
]);

/**
 * Strip leading whitespace, `--` line comments and `/* … *&#47;` block comments
 * so the first keyword of a statement is reachable with a plain regex. Bounded
 * (20 strips) so a pathological input can never loop.
 */
function stripSqlLead(sql: string): string {
  let rest = sql;
  for (let guard = 0; guard < 20; guard += 1) {
    rest = rest.replace(/^\s+/u, "");
    if (rest.startsWith("--")) {
      const newline = rest.indexOf("\n");
      if (newline < 0) return "";
      rest = rest.slice(newline + 1);
      continue;
    }
    if (rest.startsWith("/*")) {
      const close = rest.indexOf("*/", 2);
      if (close < 0) return "";
      rest = rest.slice(close + 2);
      continue;
    }
    break;
  }
  return rest;
}

/**
 * Whether one SQL string can take the write lock (H2's denominator).
 *
 * `.run()` is a write call by construction on every driver this wrapper
 * supports, so only `exec()` needs classification: its first keyword decides,
 * with `PRAGMA … = …` assignments counted (they change database or connection
 * state) and read-only pragmas (`PRAGMA data_version`) excluded. A multi-
 * statement `exec()` batch (the schema DDL) counts once, as one write call.
 */
function isWriteStatement(sql: string): boolean {
  const code = stripSqlLead(sql);
  const keyword = /^([A-Za-z]+)/u.exec(code)?.[1]?.toUpperCase();
  if (!keyword) return false;
  if (keyword === "PRAGMA") return code.includes("=");
  return WRITE_KEYWORDS.has(keyword);
}

function isBunRuntime(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
}

function loadDatabaseCtor(): { ctor: DatabaseCtor; driver: SqliteDriver } {
  const errors: string[] = [];
  if (isBunRuntime()) {
    try {
      const mod = requireFromHere("bun:sqlite") as { Database: DatabaseCtor };
      return { ctor: mod.Database, driver: "bun:sqlite" };
    } catch (err) {
      errors.push(`bun:sqlite: ${(err as Error).message}`);
    }
  }
  try {
    const mod = requireFromHere("node:sqlite") as { DatabaseSync: DatabaseCtor };
    return { ctor: mod.DatabaseSync, driver: "node:sqlite" };
  } catch (err) {
    errors.push(`node:sqlite: ${(err as Error).message}`);
  }
  if (!isBunRuntime()) {
    try {
      const mod = requireFromHere("bun:sqlite") as { Database: DatabaseCtor };
      return { ctor: mod.Database, driver: "bun:sqlite" };
    } catch (err) {
      errors.push(`bun:sqlite: ${(err as Error).message}`);
    }
  }
  throw new Error(
    `Cortex core requires Bun (bun:sqlite) or Node 22+ (node:sqlite): ${errors.join("; ")}`,
  );
}

function normalizeValue(value: unknown): SqlValue {
  if (value === undefined || value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError("Cannot bind non-finite number to SQLite");
    return value;
  }
  if (typeof value === "string" || typeof value === "bigint") return value;
  if (value instanceof Uint8Array) return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "object") return JSON.stringify(value);
  throw new TypeError(`Cannot bind value of type ${typeof value} to SQLite`);
}

class UniversalDatabase implements DatabaseHandle {
  readonly driver: SqliteDriver;
  readonly path: string;
  private readonly db: InstanceType<DatabaseCtor>;
  private readonly cache = new Map<string, Statement>();
  /**
   * Cached `SELECT changes() AS c` for `bun:sqlite`.
   *
   * `bun:sqlite`'s `Statement.run().changes` reports the `total_changes()`
   * delta (including rows written by `AFTER INSERT/UPDATE/DELETE` triggers),
   * whereas `node:sqlite` and SQLite's `sqlite3_changes()` report only the
   * rows directly modified by the statement. Reading `SELECT changes()` keeps
   * both drivers identical whenever schema triggers (`scope_change_epochs`,
   * `traversal_traces` sync triggers) fire.
   */
  private readonly directChangesStmt?: { get(): unknown; finalize?(): void };
  private depth = 0;
  private closed = false;
  /**
   * Zero-syscall `journal_busy_rate` (doc 11 §8.1 H2 / §8.5).
   *
   * `totalStatements` counts every `run`/`get`/`all`/`exec` this handle issued;
   * `totalWrites` narrows that to the calls that can contend for the journal
   * (every `.run()` plus a mutating `exec()`, see {@link isWriteStatement}) so
   * H2's "`SQLITE_BUSY` share of writes" is never diluted by read traffic;
   * `busyErrors` counts the statements that threw `SQLITE_BUSY` (or the
   * `database is locked` message). All three are plain in-process integers —
   * the success path pays one `++` and no syscall — and the error path only
   * pattern-matches the message before rethrowing the original error object
   * unchanged.
   */
  private totalStatements = 0;
  private totalWrites = 0;
  private busyErrors = 0;
  private readonly timing: TimingMetrics = {
    statementMs: 0,
    lockWaitMs: 0,
    walMs: 0,
    buildMs: 0,
    searchMs: 0,
    queueMs: 0,
  };

  constructor(path: string) {
    const { ctor, driver } = loadDatabaseCtor();
    if (path !== ":memory:" && !path.startsWith("file:")) {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.driver = driver;
    this.path = path;
    this.db = new ctor(path);
    if (driver === "bun:sqlite") {
      this.directChangesStmt = this.db.prepare("SELECT changes() AS c");
    }
    // Set busy_timeout FIRST so concurrent processes opening the same WAL file
    // wait on `PRAGMA journal_mode = WAL` instead of throwing SQLITE_BUSY at 0 ms.
    this.exec("PRAGMA busy_timeout = 5000");
    // Only issue the WAL-mode write PRAGMA when the file is not already in WAL
    // mode; reading `PRAGMA journal_mode` avoids unnecessary exclusive-lock
    // contention when multiple processes open an existing WAL database together.
    const modeStmt = this.db.prepare("PRAGMA journal_mode") as {
      get: () => unknown;
      finalize?: () => void;
    };
    let currentModeRow: { journal_mode?: string } | undefined;
    try {
      currentModeRow = modeStmt.get() as { journal_mode?: string } | undefined;
    } finally {
      modeStmt.finalize?.();
    }
    if (String(currentModeRow?.journal_mode ?? "").toLowerCase() !== "wal") {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const walStart = performance.now();
        try {
          this.exec("PRAGMA journal_mode = WAL");
          break;
        } catch (err) {
          this.noteTiming("lockWait", performance.now() - walStart);
          const msg = err instanceof Error ? err.message : String(err);
          if (attempt < 4 && /SQLITE_BUSY|database is locked/iu.test(msg)) continue;
          throw err;
        }
      }
    }
    this.exec("PRAGMA foreign_keys = ON");
    this.exec("PRAGMA synchronous = NORMAL");
    this.exec("PRAGMA temp_store = MEMORY");
    // Recall hot path (doc 21 §1.2): a 64 MiB page cache keeps the scope's hot
    // b-tree pages resident instead of re-reading them from disk on every leg,
    // and the 256 MiB memory map removes the per-page read syscall on the
    // covering-index scans the recall legs issue. Both are per-connection and
    // purely additive — no schema, no data and no query semantics change.
    this.exec("PRAGMA cache_size = -16384");
    this.exec("PRAGMA mmap_size = 67108864");
    // A larger WAL autocheckpoint interval turns 1,000-page checkpoint bursts
    // into one 2,000-page burst: fewer fsync stalls on a write-heavy import
    // while the WAL still stays bounded at the default journal size limit.
    this.exec("PRAGMA wal_autocheckpoint = 2000");
  }

  exec(sql: string): void {
    this.totalStatements += 1;
    if (isWriteStatement(sql)) this.totalWrites += 1;
    const startedAt = performance.now();
    try {
      this.db.exec(sql);
    } catch (err) {
      this.noteStatementError(err);
      throw err;
    } finally {
      const elapsed = Math.max(0, performance.now() - startedAt);
      this.noteTiming("statement", elapsed);
      const code = stripSqlLead(sql);
      const keyword = /^([A-Za-z]+)/u.exec(code)?.[1]?.toUpperCase() ?? "";
      if (keyword === "CREATE" || keyword === "ALTER" || keyword === "DROP" ||
          keyword === "REINDEX" || keyword === "ANALYZE") {
        this.noteTiming("build", elapsed);
      } else if (keyword === "COMMIT" || keyword === "END") {
        this.noteTiming("wal", elapsed);
      } else if (keyword === "PRAGMA" && /wal_(?:checkpoint|autocheckpoint)|journal_mode/iu.test(code)) {
        this.noteTiming("wal", elapsed);
      }
    }
  }

  private noteTiming(bucket: TimingBucket, ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.timing[`${bucket}Ms`] += ms;
  }

  recordTiming(bucket: TimingBucket, ms: number): void {
    this.noteTiming(bucket, ms);
  }

  timingMetrics(): TimingMetrics {
    return {
      statementMs: Number(this.timing.statementMs.toFixed(6)),
      lockWaitMs: Number(this.timing.lockWaitMs.toFixed(6)),
      walMs: Number(this.timing.walMs.toFixed(6)),
      buildMs: Number(this.timing.buildMs.toFixed(6)),
      searchMs: Number(this.timing.searchMs.toFixed(6)),
      queueMs: Number(this.timing.queueMs.toFixed(6)),
    };
  }

  /**
   * Counts one failed statement against `busyErrors` when SQLite says the write
   * lost the journal race. Pure string inspection of an error already in hand:
   * zero syscalls, and the caller rethrows the *same* object.
   */
  private noteStatementError(err: unknown): void {
    if (err instanceof Error && /SQLITE_BUSY|database is locked/iu.test(err.message)) {
      this.busyErrors += 1;
    }
  }

  busyMetrics(): BusyMetrics {
    return {
      totalStatements: this.totalStatements,
      totalWrites: this.totalWrites,
      busyErrors: this.busyErrors,
      journalBusyRate:
        this.totalWrites > 0
          ? Number(((this.busyErrors / this.totalWrites) * 100).toFixed(4))
          : 0,
    };
  }

  prepare(sql: string): Statement {
    const cached = this.cache.get(sql);
    if (cached) return cached;
    const raw = this.db.prepare(sql);
    const stmt: Statement = {
      run: (...params: SqlValue[]) => {
        this.totalStatements += 1;
        this.totalWrites += 1;
        const startedAt = performance.now();
        try {
          const result = raw.run(...params);
          let changes = Number(result.changes);
          if (this.directChangesStmt && changes > 0) {
            const direct = (this.directChangesStmt.get() as { c?: number } | undefined)?.c;
            if (typeof direct === "number" && Number.isFinite(direct)) {
              changes = direct;
            }
          }
          return { changes, lastInsertRowid: result.lastInsertRowid };
        } catch (err) {
          this.noteStatementError(err);
          throw err;
        } finally {
          this.noteTiming("statement", performance.now() - startedAt);
        }
      },
      get: <T = Record<string, unknown>>(...params: SqlValue[]) => {
        this.totalStatements += 1;
        const startedAt = performance.now();
        try {
          return raw.get(...params) as T | undefined;
        } catch (err) {
          this.noteStatementError(err);
          throw err;
        } finally {
          this.noteTiming("statement", performance.now() - startedAt);
        }
      },
      all: <T = Record<string, unknown>>(...params: SqlValue[]) => {
        this.totalStatements += 1;
        const startedAt = performance.now();
        try {
          return raw.all(...params) as T[];
        } catch (err) {
          this.noteStatementError(err);
          throw err;
        } finally {
          this.noteTiming("statement", performance.now() - startedAt);
        }
      },
      iterate: <T = Record<string, unknown>>(...params: SqlValue[]): Iterable<T> => {
        this.totalStatements += 1;
        const startedAt = performance.now();
        try {
          if (typeof raw.iterate === "function") {
            return raw.iterate(...params) as Iterable<T>;
          }
          return raw.all(...params) as T[];
        } catch (err) {
          this.noteStatementError(err);
          throw err;
        } finally {
          this.noteTiming("statement", performance.now() - startedAt);
        }
      },
      finalize: () => {
        raw.finalize?.();
      },
    };
    this.cache.set(sql, stmt);
    return stmt;
  }

  transaction<T>(fn: () => T): T {
    if (this.depth > 0) {
      const savepoint = `cortex_sp_${this.depth}`;
      this.exec(`SAVEPOINT ${savepoint}`);
      this.depth += 1;
      try {
        const result = fn();
        this.exec(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (err) {
        this.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.exec(`RELEASE SAVEPOINT ${savepoint}`);
        throw err;
      } finally {
        this.depth -= 1;
      }
    }
    const lockStart = performance.now();
    try {
      this.exec("BEGIN IMMEDIATE");
    } finally {
      const lockElapsed = performance.now() - lockStart;
      if (lockElapsed >= 0.5) this.noteTiming("lockWait", lockElapsed);
    }
    this.depth = 1;
    try {
      const result = fn();
      this.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.exec("ROLLBACK");
      } catch {
        // transaction may already be rolled back by SQLite
      }
      throw err;
    } finally {
      this.depth = 0;
    }
  }

  async transactionAsync<T>(fn: () => Promise<T>): Promise<T> {
    if (this.depth > 0) {
      const savepoint = `cortex_asp_${this.depth}`;
      this.exec(`SAVEPOINT ${savepoint}`);
      this.depth += 1;
      try {
        const result = await fn();
        this.exec(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (err) {
        this.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        this.exec(`RELEASE SAVEPOINT ${savepoint}`);
        throw err;
      } finally {
        this.depth -= 1;
      }
    }
    const lockStart = performance.now();
    try {
      this.exec("BEGIN IMMEDIATE");
    } finally {
      const lockElapsed = performance.now() - lockStart;
      if (lockElapsed >= 0.5) this.noteTiming("lockWait", lockElapsed);
    }
    this.depth = 1;
    try {
      const result = await fn();
      this.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.exec("ROLLBACK");
      } catch {
        // transaction may already be rolled back by SQLite
      }
      throw err;
    } finally {
      this.depth = 0;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const hooks = DATABASE_CLOSE_HOOKS.get(this);
    if (hooks) {
      DATABASE_CLOSE_HOOKS.delete(this);
      for (const hook of [...hooks]) {
        try {
          hook();
        } catch {
          /* cleanup hooks must never stop the handle from closing */
        }
      }
    }
    for (const stmt of this.cache.values()) stmt.finalize();
    this.cache.clear();
    this.directChangesStmt?.finalize?.();
    this.db.close();
  }
}

export function openDatabase(path = ":memory:"): DatabaseHandle {
  const db = new UniversalDatabase(path);
  // Additive only: create the Wave 60 rebuildable projection tables/triggers
  // when the evidence table is already present. Read helpers remain pure
  // SELECTs; old v2.2.0 readers ignore the extra tables.
  try {
    ensureProjectedEdgeTables(db);
  } catch {
    // Missing evidence table is created by WriteGateway.initSchema() later;
    // ensureProjectedEdgeTables() will then install the additive triggers.
  }
  try {
    ensureVectorChangeLogSchema(db);
  } catch {
    // Read-only or legacy handles may not accept DDL; WriteGateway.initSchema()
    // retries the additive migration on the write path.
  }
  return db;
}

/** Bind helper that turns undefined/boolean/Date/object into legal SQLite values. */
export function bindParams(params: unknown[]): SqlValue[] {
  return params.map(normalizeValue);
}
