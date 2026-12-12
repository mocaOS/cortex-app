/**
 * Real Postgres wire client for the hub adapter — zero external npm deps.
 *
 * Bun 1.2 ships a native Postgres client (`import { SQL } from "bun"`), so this
 * package never needs `pg` or `postgres` at runtime. `BunSqlPgClient` is the
 * thinnest possible `PgQueryable` around it: every call goes through
 * `sql.unsafe(text, params)` with the adapter's `$n` bindings untouched, and
 * transactions are reserved connections (`sql.begin`) so `FOR UPDATE SKIP
 * LOCKED` concurrency is real.
 *
 * One transport adaptation is required: Bun's `unsafe` stringifies a JS array
 * as `a,b`, which Postgres rejects as a malformed array literal. Bound arrays
 * are therefore encoded as explicit `text[]` literals (the only arrays the
 * adapter binds are scope lists and evidence-id lists); every scalar is passed
 * through byte-for-byte.
 *
 * Tests and embedders may pass any other `PgQueryable` (a PgBouncer proxy, a
 * `pg` Pool wrapper) — this file is a convenience, not a requirement.
 */

import { SQL, type TransactionSQL } from "bun";

import type { MaybePromise, PgQueryable, PgQueryResult, PgRow } from "./adapter.ts";

export class PgClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PgClientError";
  }
}

export interface BunSqlPgClientOptions {
  /** Postgres URL; defaults to `CORTEX_PG_URL` when omitted. */
  url?: string;
  /** Connection pool size. Concurrent claimants need `>= 2`. */
  max?: number;
  /** Idle timeout in seconds. */
  idleTimeout?: number;
  /** Connection timeout in seconds. */
  connectionTimeout?: number;
  /** Return `int8` values as BigInt instead of strings. */
  bigint?: boolean;
}

/**
 * Postgres text-array literal for one bound JS array.
 *
 * `pg` encodes a JS array into an array literal itself, but Bun's
 * `SQL.unsafe` stringifies it comma-separated (`a,b`), which Postgres rejects
 * as `malformed array literal`. Every array this package binds is a `text[]`
 * scope list or evidence-id list, so the Bun client encodes those explicitly
 * and leaves every scalar (`string`, `number`, `boolean`, `Uint8Array`) exactly
 * as the adapter bound it.
 */
export function toPgTextArrayLiteral(values: readonly unknown[]): string {
  const parts = values.map((value) => {
    if (value === null || value === undefined) return "NULL";
    const text = typeof value === "string" ? value : String(value);
    return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  });
  return `{${parts.join(",")}}`;
}

function encodePgParams(params: readonly unknown[]): unknown[] {
  return params.map((value) =>
    Array.isArray(value) ? toPgTextArrayLiteral(value as readonly unknown[]) : value,
  );
}

/** One reserved connection / savepoint, exposed as a `PgQueryable`. */
class BunSqlPgTransaction implements PgQueryable {
  constructor(private readonly tx: TransactionSQL) {}

  async query(sql: string, params: readonly unknown[] = []): Promise<PgQueryResult> {
    const rows = await this.tx.unsafe<PgRow[]>(sql, encodePgParams(params));
    return { rows, rowCount: rows.count ?? rows.length };
  }

  async transaction<T>(fn: (tx: PgQueryable) => MaybePromise<T>): Promise<T> {
    // A nested transaction is a savepoint on the already-reserved connection.
    return await this.tx.savepoint(async (sp) => fn(new BunSqlPgTransaction(sp)));
  }
}

/** `PgQueryable` backed by Bun's built-in Postgres client. */
export class BunSqlPgClient implements PgQueryable {
  readonly sql: SQL;

  constructor(urlOrOptions: string | URL | BunSqlPgClientOptions = {}) {
    const options: BunSqlPgClientOptions =
      typeof urlOrOptions === "string" || urlOrOptions instanceof URL
        ? { url: urlOrOptions.toString() }
        : { ...urlOrOptions };
    const url = options.url ?? process.env.CORTEX_PG_URL;
    if (!url) {
      throw new PgClientError(
        "no Postgres URL: pass a URL/options or set CORTEX_PG_URL",
      );
    }
    this.sql = new SQL({
      url,
      ...(options.max === undefined ? {} : { max: options.max }),
      ...(options.idleTimeout === undefined ? {} : { idleTimeout: options.idleTimeout }),
      ...(options.connectionTimeout === undefined
        ? {}
        : { connectionTimeout: options.connectionTimeout }),
      ...(options.bigint === undefined ? {} : { bigint: options.bigint }),
    });
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<PgQueryResult> {
    const rows = await this.sql.unsafe<PgRow[]>(sql, encodePgParams(params));
    return { rows, rowCount: rows.count ?? rows.length };
  }

  async transaction<T>(fn: (tx: PgQueryable) => MaybePromise<T>): Promise<T> {
    return await this.sql.begin(async (tx) => fn(new BunSqlPgTransaction(tx)));
  }

  /** Close the pool; safe to call once at shutdown. */
  async close(): Promise<void> {
    await this.sql.close();
  }
}

/** Convenience factory: throws when no URL is configured. */
export function createBunSqlPgClient(
  urlOrOptions: string | URL | BunSqlPgClientOptions = {},
): BunSqlPgClient {
  return new BunSqlPgClient(urlOrOptions);
}
