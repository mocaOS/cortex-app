# `@mocaos/cortex-storage-postgres`

The **institutional hub storage adapter** for Cortex v2: Postgres 16+ with
`pgvector` and `tsvector`/GIN. It scales one scope from ~1 M to ~100 M facts
without changing a single record contract (`cortex/record@2`,
`cortex/recall@2`, `cortex/storage-adapter@2`, `cortex/multi-scope@1`).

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
import {
  BunSqlPgClient,
  createSqliteLogicalTarget,
  importScopeIntoSqlite,
  PostgresHubAdapter,
  verifyLogicalDigest,
} from "@mocaos/cortex-storage-postgres";
import { openDatabase } from "@mocaos/cortex-core";

// Bun 1.2+ ships the Postgres wire client: zero external npm dependencies.
const pool = new BunSqlPgClient({ url: process.env.CORTEX_PG_URL, max: 10 });
const adapter = new PostgresHubAdapter(pool, { dim: 384 });

await adapter.migrate();              // idempotent DDL, one transaction
const health = await adapter.healthCheck();
if (!health.ok) throw new Error(health.failures.join("; "));

await adapter.recordEvidence(evidenceRecord);
await adapter.assertBelief(beliefRecord);

// Single scope (byte-compatible with pre-multi-scope Cortex).
const single = adapter.hybridSearchSql({
  scopeId: "org:finance",
  query: "Reisekostenrichtlinie",
  queryVector,
  embedderId: "cortex-ngram-hash-v2@256",
  k: 10,
});

// Explicit multi-scope read (`cortex/multi-scope@1`).
const federated = adapter.hybridSearchSql({
  scopeIds: ["scope:repo-auth", "scope:repo-billing"],
  query: "Reisekostenrichtlinie",
  queryVector,
  embedderId: "cortex-ngram-hash-v2@256",
  k: 10,
});
const hits = await pool.query(federated.sql, federated.params); // every row carries scope_id

// Two-stage dense arm: exact bit shortlist, then exact cosine over it.
const dense = adapter.binaryShortlistSql({
  scopeIds: ["scope:repo-auth", "scope:repo-billing"],
  embedderId: "cortex-ngram-hash-v2@256",
  queryBits: queryBinary,           // 1 bit per dimension, dim / 8 bytes
  queryVector,
  k: 10,                            // stage-1 window defaults to max(64, 8 * k)
});

// Erasure cascade: one scope-locked transaction.
const forgotten = await adapter.forget({
  scopeId: "org:finance",
  evidenceIds: ["ev_…"],
});
// forgotten.deleted["subject_mentions" | "vectors" | …] = rows removed

// Hub -> embedded logical export (`hub.export_roundtrip`).
const snapshot = await adapter.exportScopeLogicalSnapshot("org:finance");
if (!verifyLogicalDigest(snapshot).ok) throw new Error("export digest mismatch");

const sqlite = openDatabase(":memory:"); // any embedded target
const target = createSqliteLogicalTarget(sqlite);
const roundTrip = importScopeIntoSqlite(snapshot, target);
// roundTrip.readBackDigest === snapshot.logicalDigest, roundTrip.tombstoneLeaks == []
// Several scopes may share one embedded database: target.readAll(scopeId) is
// scoped, and each import keeps its own logical digest.

const audit = await adapter.verifyAuditChain();
```

## What the schema guarantees

- **1:1 table parity** with the embedded SQLite store (`docs/v2/11` §3.1):
  `scopes`, `principals`, `evidence`, `encryption_keys`, `vectors`, `beliefs`,
  `derivations`, `entities`, `entity_links`, `auto_entity_links`,
  `auto_entity_stats`, `relations`, `tombstones`, `audit_log`,
  `audit_checkpoints`, `work_orders`, `watches`, `watch_events`, `intents`,
  `handoffs`, `replica_heads`, `deletion_receipts`.
- **Full additive parity** for the Wave 27–38 derived surfaces:
  `subject_mentions`, `semantic_gain_edges`, `evidence_links`, `claim_facets`,
  `traversal_traces` (indexed `beyond_reachability`), `enrichment_state`
  (including `status`), `entity_degrees`, `evidence_context`, `triple_vectors`,
  `entity_vectors`, `synonym_edges`, `community_summaries`,
  `community_summary_vectors`, `join_key_mentions`, `entity_aliases`,
  `import_checkpoints`. These are derived and rebuildable, but an
  erasure-complete hub must still scrub and export them, so they are part of
  the contract.
- **Wave 4/Wave 7 belief indexes**: covering `(scope_id, claim_key, seq)` and
  `(scope_id, normalized_claim, seq)`, plus the partial dispute indexes
  `idx_beliefs_scope_contested` and `idx_beliefs_scope_contradicts`
  (`strpos(metadata_json, 'contradictsBeliefIds') > 0` mirrors SQLite's
  `instr(...)`).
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
two-clock equality on fixture replay. The two blobs on `evidence_context`,
`triple_vectors` and `entity_vectors` are named `binary_bits`/`float_bits`
(`binary`/`float` are reserved words in Postgres), matching `vectors`.

## Multi-scope reads (`cortex/multi-scope@1`)

`hybridSearchSql` accepts **either** one concrete `scopeId` **or** an explicit
`scopeIds` list:

- `scopeId` keeps the pre-multi-scope `scope_id = $1` predicate, so
  single-scope recall stays byte-compatible.
- `scopeIds` switches **every** arm — lexical evidence, lexical belief, vector
  and both tombstone exclusions — to `scope_id = ANY($1::text[])`, applied
  before each arm's `LIMIT` (filter-before-`k`). Duplicates are removed while
  preserving caller order.
- Passing both forms, an empty list, a non-string entry, or the literal `"*"`
  fails closed with `CortexError("invalid_request", …)`. The wildcard is
  expanded to concrete authorized scopes by the SQL caller before it reaches
  the adapter, so `"*"` can never silently match zero rows.
- The tombstone exclusion is **row-correlated** (`t.scope_id = e.scope_id`,
  `t.scope_id = b.scope_id`) even in multi-scope mode: tombstones are
  scope-local policy, so a tombstone in scope B never suppresses a live record
  in scope A that shares its `value_hash`.
- Every returned row carries `scope_id`, so a cross-scope hit remains
  attributable.

`binaryShortlistSql` implements §3.4 exactly: stage 1 orders by the exact
Hamming distance `bit_count(byte_a XOR byte_b)` (integer, reproducible,
identical to the JS engine — `adapter.vector_shortlist_parity`), bounded by
`max(64, 8 * k)`; stage 2 rescores only that shortlist with exact cosine over
`vec`, filtered by `embedder_id` so two embedding spaces are never compared.
Stage 1 also binds `v.dim = $4`: 380-d and 384-d keys both occupy 48 bytes, so
the dimension is the only thing that keeps those buckets apart.

## Erasure cascade (`forget`)

`forget({ scopeId, evidenceIds })` runs **one transaction** that first takes
`pg_advisory_xact_lock(hashtext($1))` (the withdraw → compute → rebuild order
is not composable across concurrent deletes), then applies the
transaction-local `statement_timeout` guard from doc 11 §3.2 (bound through
`set_config`, default 60 s, overridable with `statementTimeoutMs`), and then
issues one parameterised `DELETE` per derived table:

`enrichment_state`, `evidence_context`, `subject_mentions`,
`join_key_mentions`, `claim_facets`, `semantic_gain_edges`, `evidence_links`,
`traversal_traces`, `triple_vectors`, `vectors`, `community_summary_vectors`,
`community_summaries`, `entity_aliases`, `entity_links`, `derivations`.

`community_summaries`/`community_summary_vectors` follow their evidence-id
provenance list (vectors deleted before the summaries they reference), and
`entity_aliases` are removed only when every link that named the entity came
from retracted evidence (aliases before links, so the surviving-link check
sees the pre-delete state).

`scrubDerivedForEvidence(tx, scopeId, evidenceIds)` exposes the same scrub for
a caller that already holds a transaction. Wildcards (`"*"`) and scope arrays
are rejected on this write path (§R5).

## Hub → embedded logical export (`hub.export_roundtrip`)

`exportScopeLogicalSnapshot(scopeId)` reads only **logical** columns, in
canonical order (`seq`, then id), and returns
`{ scope, principals, evidence, beliefs, derivations, tombstones, auditLog,
tombstoneFiltered, logicalDigest }`. `logicalDigest` is SHA-256 over the
canonical sorted logical records, so it is independent of physical row order,
driver column order and derivation/vector state. Evidence and beliefs already
covered by a scoped tombstone are dropped and listed in `tombstoneFiltered`,
which makes "zero tombstoned leaks" checkable.

`importScopeIntoSqlite(snapshot, target)` writes tombstones first, imports the
survivors and proves the round trip: the target's logical digest must equal the
hub's and no tombstoned value may survive. A snapshot whose digest does not
verify fails closed and writes nothing. `createSqliteLogicalTarget(db)` is the
concrete SQLite staging sink (`hub_export_records`, keyed by
`(scope_id, table_name, record_id)`), so scope A and scope B can be imported
into one embedded database with per-scope digests and `readAll(scopeId)`
returning only that scope's records. The embedded gateway builds its domain
tables from those records.

The top-level `scopeId` is part of the logical record set, so relabelling an
export changes `logicalDigest`; the scope's `created_by` principal is always
included in `principals`.

## SQL-injection posture

Every user-supplied value is bound as `$n`; `hybridSearchSql()` and
`binaryShortlistSql()` return `{ sql, params }` and never interpolate a scope
id, query, vector, path or limit. Multi-scope lists are bound as JS arrays and
cast server-side (`$1::text[]`). The only interpolation in the package is a
validated integer embedding dimension in `CREATE TABLE … vector(dim)`.

`BunSqlPgClient` encodes a bound JS array as an explicit Postgres text-array
literal before calling `sql.unsafe` (Bun stringifies arrays as `a,b`, which
Postgres rejects); `pg` clients encode arrays themselves, so `PgQueryable`
implementations stay interchangeable.

## Tests

```sh
bun test packages/storage-postgres/test
npx tsc --noEmit -p packages/storage-postgres/tsconfig.json
```

The suite runs hermetically against a strict recording `PgQueryable` plus a
real in-memory SQLite target for the export round trip; it does not require a
live Postgres server. `test/parity-and-multiscope.test.ts` covers all 16
additive tables and their indexes, the atomic derived scrub, multi-scope
filter-before-`k` and scope-local tombstone correlation, the wildcard and
injection proofs, the dimension-keyed bit shortlist and the tamper/round-trip
gates. `test/live-pg.test.ts` adds a real Postgres 16 +
`pgvector` conformance run and skips unless `CORTEX_PG_URL` is set:

```sh
podman run -d --rm --name cortex-pg16-test -p 15432:5432 \
  -e POSTGRES_PASSWORD=cortex_test -e POSTGRES_DB=cortex \
  docker.io/pgvector/pgvector:pg16

CORTEX_PG_URL=postgres://postgres:cortex_test@127.0.0.1:15432/cortex \
  bun test packages/storage-postgres/test
```
