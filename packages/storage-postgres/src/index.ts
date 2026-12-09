/**
 * @mocaos/cortex-storage-postgres — public surface.
 *
 * Postgres 16 + pgvector + tsvector institutional hub backend for Cortex v2.
 * No native driver is required: pass any `PgQueryable`.
 */

export * from "./schema.ts";
export * from "./adapter.ts";
export * from "./pg-client.ts";
