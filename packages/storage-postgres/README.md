# `@mocaos/cortex-storage-postgres`

The **institutional hub storage adapter** for Cortex v2: Postgres 16+ with
`pgvector` and `tsvector`/GIN. It scales one scope from ~1 M to ~100 M facts
without changing a single record contract (`cortex/record@2`,
`cortex/recall@2`, `cortex/storage-adapter@2`).

There is **no mandatory native driver**. The adapter accepts any structural
`PgQueryable` — a `pg` Pool, a `postgres`/postgres.js client, `bun:sql`, a
PgBouncer proxy, or a recording test double:

```ts
interface PgQueryable {
  query(sql: string, params?: readonly unknown[]):
    | { rows: Record<string, unknown>[]; rowCount?: number | null }
    | Promise<{ rows: Record<string, unknown>[]; rowCount?: number | null }>;
  transaction<T>(fn: (tx: PgQueryable) => T | Promise<T>): T | Promise<T>;
}
```

## Usage

```ts
import { BunSqlPgClient, PostgresHubAdapter } from "@mocaos/cortex-storage-postgres";

// Bun 1.2+ ships the Postgres wire client: zero external npm dependencies.
const pool = new BunSqlPgClient({ url: process.env.CORTEX_PG_URL, max: 10 });
const adapter = new PostgresHubAdapter(pool, { dim: 384 });

await adapter.migrate();              // idempotent DDL, one transaction
const health = await adapter.healthCheck();
if (!health.ok) throw new Error(health.failures.join("; "));

await adapter.recordEvidence(evidenceRecord);
await adapter.assertBelief(beliefRecord);

const claim = await adapter.claimWorkOrder({
  scopeId: "org:finance",
  leaseOwner: "worker-eu-1",
  leaseMs: 30_000,
});

const { sql, params } = adapter.hybridSearchSql({
  scopeId: "org:finance",
  query: "Reisekostenrichtlinie",
  queryVector,
  embedderId: "cortex-ngram-hash-v2@256",
  k: 10,
});
const hits = await pool.query(sql, params);

const receipt = await adapter.recordDeletionReceipt({
  scopeId: "org:finance",
  subject: "data-subject:42",
  targets: [{ kind: "evidence", id: "ev_…", contentHash: "9f2…" }],
  normalizedKeys: ["sha256:…"],
  tombstones: ["ts_…"],
  retracted: ["bl_…"],
  survivors: [],
  cryptoShredded: true,
  auditLeaf: { seq: 91822, entryHash: "ab…" },
  replica: "hub-eu-1",
  at: Date.now(),
  signature,
});

const audit = await adapter.verifyAuditChain();
```

## What the schema guarantees

- **1:1 table parity** with the embedded SQLite store (`docs/v2/11` §3.1):
  `scopes`, `principals`, `evidence`, `encryption_keys`, `vectors`, `beliefs`,
  `derivations`, `entities`, `entity_links`, `auto_entity_links`,
  `relations`, `tombstones`, `audit_log`, `work_orders`, `watches`,
  `intents`, `handoffs`, `replica_heads`, `deletion_receipts`.
- **Scope is a leading column** on every index that holds it. The hub never
  becomes a multi-tenant SaaS: one database, one `scope_id` predicate.
- **Lexical arm**: `tsv tsvector GENERATED ALWAYS AS (...) STORED` with a GIN
  index on `evidence` and `beliefs`; `ts_rank_cd` + `websearch_to_tsquery`
  over the immutable `cortex_fold()` function.
- **Dense arm**: `vec vector(dim)` with an HNSW index
  (`m=16, ef_construction=200`) plus the canonical `binary_bits bytea`
  shortlist; exact rescore stays available.
- **No database-generated ids** — every `ev:`/`bl:`/`ts:` id is computed by
  the gateway. Re-offers are `ON CONFLICT DO NOTHING`; there is no
  `DO UPDATE` on evidence or beliefs.
- **Scoped, value-keyed tombstones** are enforced before insert and before
  either retrieval arm's `LIMIT`, so `forbidden_hit` is 0 by construction.
- **`FOR UPDATE SKIP LOCKED`** atomic work-order leases; a second claimant
  gets `already_claimed` instead of blocking.
- **Append-only audit chain**: `audit_log` and `audit_checkpoints` reject
  `UPDATE`/`DELETE` with a trigger, and `verifyAuditChain()` recomputes every
  entry hash and Ed25519 signature.
- **Per-replica erasure receipts**: `deletion_receipts` stores one signed
  `cortex/erasure-receipt@1` per `(scope, subject, replica)`.

Timestamps are `bigint` epoch-ms (not `timestamptz`), because the frozen
`cortex/record@2` model uses integer milliseconds and rounding would break
two-clock equality on fixture replay.

## SQL-injection posture

Every user-supplied value is bound as `$n`; `hybridSearchSql()` returns
`{ sql, params }` and never interpolates a scope id, query, vector or limit.
The single interpolation in the package is a validated integer embedding
dimension in `CREATE TABLE … vector(dim)`.

## Tests

```sh
bun test packages/storage-postgres/test
npx tsc --noEmit -p packages/storage-postgres/tsconfig.json
```

The suite runs hermetically against a strict recording `PgQueryable`; it does
not require a live Postgres server. `test/live-pg.test.ts` adds a real
Postgres 16 + `pgvector` conformance run and skips unless `CORTEX_PG_URL` is
set:

```sh
podman run -d --rm --name cortex-pg16-test -p 15432:5432 \
  -e POSTGRES_PASSWORD=cortex_test -e POSTGRES_DB=cortex \
  docker.io/pgvector/pgvector:pg16

CORTEX_PG_URL=postgres://postgres:cortex_test@127.0.0.1:15432/cortex \
  bun test packages/storage-postgres/test
```
