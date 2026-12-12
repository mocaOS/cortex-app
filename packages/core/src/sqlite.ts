/**
 * Universal embedded SQLite wrapper.
 *
 * Uses `bun:sqlite` when running on Bun and `node:sqlite` (`DatabaseSync`) on
 * Node 22+. No native npm build addons, no Docker, no external service.
 */

import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type SqlValue = null | number | string | bigint | Uint8Array;

export interface RunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface Statement {
  run(...params: SqlValue[]): RunResult;
  get<T = Record<string, unknown>>(...params: SqlValue[]): T | undefined;
  all<T = Record<string, unknown>>(...params: SqlValue[]): T[];
  finalize(): void;
}

export type SqliteDriver = "bun:sqlite" | "node:sqlite";

/**
 * In-process storage telemetry of one database handle (doc 11 §8.5).
 *
 * `journalBusyRate` is the share of executed statements that raised
 * `SQLITE_BUSY` / `database is locked` *after* the configured `busy_timeout`
 * — the H2 trigger's `journal_busy_rate`, expressed in percent so it compares
 * directly against the documented `> 0.5 %` threshold. Every number here is a
 * counter incremented on the statement path; reading it costs zero syscalls.
 */
export interface BusyMetrics {
  totalStatements: number;
  busyErrors: number;
  journalBusyRate: number;
}

/** All-zero {@link BusyMetrics} for a handle that does not track them. */
export const ZERO_BUSY_METRICS: Readonly<BusyMetrics> = Object.freeze({
  totalStatements: 0,
  busyErrors: 0,
  journalBusyRate: 0,
});

export interface DatabaseHandle {
  readonly driver: SqliteDriver;
  readonly path: string;
  exec(sql: string): void;
  prepare(sql: string): Statement;
  transaction<T>(fn: () => T): T;
  close(): void;
  /** Zero-syscall statement/busy counters; see {@link BusyMetrics}. */
  busyMetrics?(): BusyMetrics;
}

type DatabaseCtor = new (path: string) => {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    finalize?(): void;
  };
  close(): void;
};

const requireFromHere = createRequire(import.meta.url);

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
   * `totalStatements` counts every `run`/`get`/`all`/`exec` this handle
   * issued; `busyErrors` counts the subset that threw `SQLITE_BUSY` (or the
   * `database is locked` message) after `busy_timeout` expired. Both are plain
   * in-process integers — the success path pays one `++` and no syscall — and
   * the error path only pattern-matches the message before rethrowing the
   * original error object unchanged.
   */
  private totalStatements = 0;
  private busyErrors = 0;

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
    this.exec("PRAGMA journal_mode = WAL");
    this.exec("PRAGMA foreign_keys = ON");
    this.exec("PRAGMA busy_timeout = 5000");
    this.exec("PRAGMA synchronous = NORMAL");
    this.exec("PRAGMA temp_store = MEMORY");
    // Recall hot path (doc 21 §1.2): a 64 MiB page cache keeps the scope's hot
    // b-tree pages resident instead of re-reading them from disk on every leg,
    // and the 256 MiB memory map removes the per-page read syscall on the
    // covering-index scans the recall legs issue. Both are per-connection and
    // purely additive — no schema, no data and no query semantics change.
    this.exec("PRAGMA cache_size = -65536");
    this.exec("PRAGMA mmap_size = 268435456");
    // A larger WAL autocheckpoint interval turns 1,000-page checkpoint bursts
    // into one 2,000-page burst: fewer fsync stalls on a write-heavy import
    // while the WAL still stays bounded at the default journal size limit.
    this.exec("PRAGMA wal_autocheckpoint = 2000");
  }

  exec(sql: string): void {
    this.totalStatements += 1;
    try {
      this.db.exec(sql);
    } catch (err) {
      this.noteStatementError(err);
      throw err;
    }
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
      busyErrors: this.busyErrors,
      journalBusyRate:
        this.totalStatements > 0
          ? Number(((this.busyErrors / this.totalStatements) * 100).toFixed(4))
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
        }
      },
      get: <T = Record<string, unknown>>(...params: SqlValue[]) => {
        this.totalStatements += 1;
        try {
          return raw.get(...params) as T | undefined;
        } catch (err) {
          this.noteStatementError(err);
          throw err;
        }
      },
      all: <T = Record<string, unknown>>(...params: SqlValue[]) => {
        this.totalStatements += 1;
        try {
          return raw.all(...params) as T[];
        } catch (err) {
          this.noteStatementError(err);
          throw err;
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
    this.exec("BEGIN IMMEDIATE");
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

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const stmt of this.cache.values()) stmt.finalize();
    this.cache.clear();
    this.directChangesStmt?.finalize?.();
    this.db.close();
  }
}

export function openDatabase(path = ":memory:"): DatabaseHandle {
  return new UniversalDatabase(path);
}

/** Bind helper that turns undefined/boolean/Date/object into legal SQLite values. */
export function bindParams(params: unknown[]): SqlValue[] {
  return params.map(normalizeValue);
}
