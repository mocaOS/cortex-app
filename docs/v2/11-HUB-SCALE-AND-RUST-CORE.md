# 11 — Hub Scale-Out and the Native Rust Core

**Status:** normative for the *replaceable engine boundary*, the Team Hub and Postgres adapters, the hub-only
compliance mode, the sync transports and the `cortexd` distribution. Keywords MUST / MUST NOT / SHOULD follow
RFC 2119. Descriptive where it restates docs 02/03/05/06/08/10.

**Contract ids:** `cortex/record@2` and `cortex/recall@2` (frozen, unchanged), `cortex/storage-adapter@2`,
`cortex/hub-policy@1`, `cortex/sync-segment@1`, `cortex/erasure-receipt@1` (reused from doc 05 §14.4),
`cortex/dist@1`.

**Depends on:** [`02-RECORD-AND-DERIVATION-MODEL.md`](./02-RECORD-AND-DERIVATION-MODEL.md) (wire format, DDL,
reason codes), [`03-RETRIEVAL-AND-GRAPH-ENGINE.md`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md) (frozen `Storage`,
arm math, performance envelope), [`05-SWARM-ACCOUNTABILITY-AND-SECURITY.md`](./05-SWARM-ACCOUNTABILITY-AND-SECURITY.md)
(sync, receipts, hub-only compliance, residency), [`06-HARNESSES-AND-VIBECODING.md`](./06-HARNESSES-AND-VIBECODING.md)
(Hermes catalog rules, §4.7), [`08-ROADMAP-AND-BENCHMARKS.md`](./08-ROADMAP-AND-BENCHMARKS.md) (the 40-test
gate, Phase 3, stop conditions), [`10-PRODUCT-SHAPE-AND-KG-STACK.md`](./10-PRODUCT-SHAPE-AND-KG-STACK.md)
(`embedded`/`hub`/`rust-core` modes, G8/G9 acceptance criteria).

**This document answers one question:** *how does Cortex get from one SQLite file on one laptop to 100 million
facts and a 15 MB binary on a machine with no Node — without the product changing underneath the buyer?*

---

## 0. One paragraph

The engine boundary is frozen, so scale is an **adapter and distribution problem, never a semantics problem**.
Any backend — SQLite today, an always-on Team Hub, Postgres + pgvector + FTS tomorrow, a Rust `cortexd` the day
after — MUST produce byte-identical canonical records, the same SQLite file whenever it is asked to produce one, the
same 40/40 conformance results with 40/40 positive controls fired, the same 13/13 deletion behaviour, and a 0%
forbidden-hit rate. Above one million facts per scope the store may move behind a team hub with concurrent writers,
OIDC-bound principals and hub-authoritative erasure with signed per-replica receipts, exchanging encrypted sync
segments through object storage or iroh QUIC. At the edge, `cortexd` is the *same* engine as a ~15 MB static
binary with SIMD bit-vector popcount and bundled ONNX CPU inference, built only in public GitHub Actions with
`actions/attest-build-provenance` and SHA-256 pinning, because the Hermes catalog forbids an unattested binary.
Nothing here is built on a hunch: §8 names the exact metric thresholds that start either project, and the two
thresholds that would make us delete what we built.

---

## 1. The frozen boundary: what may never change

The `Storage` interface (doc 03 §9) is the only thing `packages/core` knows about persistence. Everything in this
document sits *behind* it or *around* it. `cortex/core` — the domain semantics — is not re-implementable at will:
it is pinned by the record model and by the conformance suite.

### 1.1 The five invariants an alternate backend MUST pass

| # | Invariant | Exact check | Failure code |
|---|---|---|---|
| **B-1** | `cortex/record@2` wire parity | Independent canonicalisation of the doc 02 §11 test vectors produces **byte-identical** canonical bytes, `sha256Hex`, `payloadHash` and a signature that the TypeScript verifier accepts — and vice versa. Domain separation strings (`cortex/evidence/v2`, …) are byte-identical. | `wire_parity` |
| **B-2** | SQLite file schema parity | An embedded `.cortex/scope.db` written by any backend opens in `embedded` with `PRAGMA integrity_check = ok`; a normalised `.schema` dump digests to the same DDL fingerprint; `user_version = 200` for the v2.0 DDL; a re-export from `hub` to `embedded` yields a file whose ordered logical record digest equals the hub's. | `schema_parity` |
| **B-3** | 40/40 deterministic conformance + 40/40 positive controls | 13 deletion steps + 20 acceptance tests + 7 engine/adapter invariants (doc 08 §3–§5, doc 10 §2.4(d)) all `pass`, and every test's `positive_control` fired. `control_fired: false` is an `error`, never a pass. | `conformance_incomplete` |
| **B-4** | 13/13 deletion test | Each of the 13 steps is a separate assertion; the byte-identical re-feed (step 5) is rejected, all eight derived-artifact classes are absent (step 9), the receipt verifies offline (step 10), and the second replica has none of it (step 13). | `deletion_incomplete` |
| **B-5** | 0% forbidden-hit rate | Over the full recall suite, the share of returned items that should have been filtered (tombstoned value, wrong scope, wrong `as_of`, retracted, superseded without `includeHistory`) is **exactly 0**. Reported per run, never averaged away (doc 03 §10). | `forbidden_hit` |

These five are not a checklist a backend can negotiate. A backend passing 39 of 40 is not a backend; it is a
fork with a familiar name.

### 1.2 What is byte-identical, what is merely equivalent, and what may differ

Conflating these three is how "compatible" backends become different products, so the split is normative:

| Layer | Guarantee | Tested by |
|---|---|---|
| Canonical records, hashes, signatures, `beliefId`/`evidenceId` derivation, `normalizeValueKey`, standing resolution, integrity propagation, tombstone seq order, audit chain hashes, replayable entity ids | **Byte-identical** across every backend and both languages | `wire_parity`, `evidence.rebuild_from_retained`, `audit.chain_bytes` |
| The SQLite file itself when produced in `embedded` mode; the logical content of a hub→embedded export | **Byte-identical** file / **equal digest** after export | `schema_parity`, `hub.export_roundtrip` |
| FTS ranking | **Rank agreement**, not float equality: identical top-20 id sequence on the 12 fixture queries, ties broken by id ascending. BM25 scores are implementation-defined; a hub whose lexical arm orders the fixture differently is not Cortex. | `hub.fts_rank_agreement` |
| Vector shortlist ordering | **Exact id parity** at the same `shortlist` size when the index is exact; with an approximate index enabled the ids may differ, and `stats.arms.vector.index = "hnsw"` reports it | `adapter.vector_shortlist_parity` |
| Embedding floats | **Not byte-identical** across ONNX Runtime versions or platforms. The rule is `abs(cos(a,b)) ≥ 0.9999` for the same input and the same `embedder_id`, and a version change is a new id (`…@384:q8:ort1.22`) that forces re-embedding | `models.embedder_version_pinned` |
| PPR score vector | **abs(Δ) ≤ 1e-9** on the fixture, which requires the *same traversal order* (§6.4.2), not merely the same maths | `rust.ppr_1e-9` |
| Latency, RSS, on-disk layout, index physical structure, connection pooling | Free to differ; reported with hardware | `bench` |

The `fts` rule is the honest one. "Same BM25 numbers" is a claim no two engines can keep; "same ranking on a
frozen fixture, ties by id" is checkable in one command and is what a caller actually depends on.

### 1.3 The adapter contract is additive only

```ts
interface Storage {                       // doc 03 §9, frozen at v2.0
  open(path: string, opts: { durability: "normal" | "full" }): void;
  close(): void;
  transaction<T>(fn: () => T): T;
  exec(sql: string, params?: unknown[]): void;
  get<T>(sql: string, params?: unknown[]): T | undefined;
  all<T>(sql: string, params?: unknown[]): T[];
  ftsSearch(table: "evidence_fts" | "belief_fts",
             query: string, scopeIds: string[], limit: number): FtsHit[];
  vectorScan(scopeIds: string[], recordType: RecordType,
             queryBinary: Uint32Array, queryFloat: Float32Array,
             embedderId: string, shortlist: number, limit: number): VectorHit[];
  rangeScan(table: "entities" | "entity_links" | "relations", scopeIds: string[], limit: number): unknown[];
  checkpoint(): void;
  backupTo(path: string): void;
}
```

Rules:

1. `Storage` moves bytes. It MUST NOT contain standing, scopes, cascade, tombstones-as-policy, or reason codes.
2. A new method is a **minor** version (`cortex/storage-adapter@2.x`); a changed signature or a changed return
   shape is a **major** version and a migration. No adapter may silently widen a parameter's meaning.
3. An adapter MUST declare its mode in the conformance result file — one of `embedded-sqlite`, `hub-sqlite`,
   `hub-postgres`, `rust-sqlite`. Two result files may differ in `environment`, `target` and latency — never in
   `tests`, `failures` or `score` (doc 10 §4.2 G8).
4. **No N-API / native addon.** v2 ships zero native addons (doc 03 §1.1). The Rust code therefore arrives as a
   *process* (`cortexd`), never as a `.node` module — an FFI boundary is a segfault surface and a distribution
   problem in one.

### 1.4 What the frozen boundary is worth

The boundary is the reason the buyer can say "we will start on a laptop and move to Postgres next year" without a
re-evaluation. The moment a hub changes a standing resolution, a normalisation rule, an id derivation or a
reason code, the migration is a re-implementation with a compatibility claim, and the conformance suite stops
meaning anything. That is the whole argument for accepting `fts` rank agreement and PPR 1e-9 as gates: they are
the cheapest possible proxies for "same product".

---

## 2. Team Hub Mode — the always-on replica

### 2.1 Why the hub exists at all

`embedded` is one process, one SQLite file, one writer (`WAL` lets readers proceed, but a single writer). Four
things break it, in order of real-world frequency:

1. **Concurrency.** Three harnesses × two agents each against one file produce `SQLITE_BUSY` under bursty writes.
   `busy_timeout = 5000` absorbs a spike; it does not absorb a team.
2. **Always-on availability.** A laptop that sleeps cannot be the write authority for five agents in three time
   zones. The hub is a process that does not sleep; that is its entire first selling point.
3. **Compliance.** "Delete a subject and show me the receipts" requires an authority. Doc 05 §14.4 gives receipts;
   a peer-to-peer mesh with no authority can only *aggregate* them.
4. **Volume.** Above ~1 M facts per scope the exact-scan envelope (doc 03 §10) is met only by partitioning and by
   binary-only vector storage.

### 2.2 Three modes, one product

| Mode | Storage | Writer model | Ceiling (facts/scope) | Gate |
|---|---|---|---|---|
| `embedded` `[default]` | `.cortex/scope.db` + WAL | single process, single writer | ~1 M | full 40-test conformance |
| `hub` (SQLite) | one directory on an always-on host | one hub process, serialised gateway | ~2 M | same 40, `hub.*` tests, write p95 < 5 ms |
| `hub` (Postgres) | Postgres ≥ 16 + `pgvector` + FTS | one hub service, N gateway workers, per-scope advisory lock | 100 M | same 40, `1M p95 < 120 ms`, `10M p95 < 250 ms` |
| `cortexd` | SQLite, Rust | same as `embedded` / `hub`-sqlite | same as its storage | same 40, `rust.*` tests |

The hub is **not a fourth product**; it is the same engine with a different `Storage` adapter and an identity
binding. A team that starts embedded and moves to the hub keeps its scope ids, principals, tombstones, audit chain
and receipts.

### 2.3 What the hub owns

| Responsibility | Rule |
|---|---|
| **Write authority** | In compliance mode the hub is the only writer; replicas pull. In team mode any replica may write and exchange segments (§5). |
| **Scope policy** | `ScopePolicy` and `min_distinct_*` live in the hub; a replica's policy is a *cache* and is re-verified on ingest. |
| **Principal binding** | OIDC/SSO binds humans to Ed25519 principals (§4.2). The hub does not hold agent state a record does not have. |
| **Erasure** | Hub-authoritative `forget`, per-replica receipts, `deletion_manifest` (§4.1). |
| **Residency** | `scope.policy.residency` enforced at sync, not by the binary (doc 05 §16.1). |
| **Checkpoints** | Signed `audit_checkpoint` every 1,024 entries, pinned by every registered replica (doc 02 §8.2). |

### 2.4 The hub MUST NOT become

| Temptation | Why not | Where it is banned |
|---|---|---|
| A hosted multi-tenant SaaS control plane | becomes the product, re-introduces the toll booth | doc 10 §4.3 |
| An ACL mirror of SharePoint/Azure/Drive | 40 SaaS ACL models inside the core is v1 again; ACLs change without a write, so they cannot be records | doc 00 §3 (tenet 11), doc 10 §1.2 |
| A mandatory hop for solo users | the funnel is zero-config embedded; requiring Postgres for two people kills minute-1 | doc 03 §1.3 |
| A chat/agent runtime | the harness owns the session | doc 10 §1.2 |
| A semantic index in the hub's trust domain | vectors are computed/verified by the caller; the hub stores what it is given | doc 05 §14.6 |

**ACL federation, stated once:** an external feeder (doc 00 §2 `packages/feeders`) resolves the vendor ACL,
decides *whether* a document enters a scope, records `source_uri` + `source_class` + `asserted_by`, and optionally
a `handoff` citing the access decision. The core never evaluates a SharePoint permission. When access changes,
the feeder records a retraction. "Federate, never mirror" is a testable rule: a grep for
`acl|group_id|sharepoint|graph.microsoft` across `packages/core` returns zero hits (`core.has_no_vendor_acl`).

---

## 3. Postgres + pgvector + FTS scale-out (1 M – 100 M facts)

"Facts" is defined once, so the numbers mean something: **`facts = count(evidence) + count(belief) + count(tombstone)`**
per scope, live or historical. Derived rows (FTS, vectors, entities, links) are excluded because they are
rebuildable and their count is a function of the fact count.

### 3.1 Table mapping (1:1, no surrender)

| SQLite (doc 02 Appendix A) | Postgres | Notes |
|---|---|---|
| `TEXT` ids (`ev:`/`bl:`/`ts:`/`wo:`) | `text` | unchanged; ids are content-derived, not generated by the DB |
| `INTEGER` seq | `bigint` | monotonic per `(scope_id, author)`; a `UNIQUE` constraint, not a sequence |
| `TEXT` JSON columns (`content`, `quotes`, `derived_from`, `policy_snapshot`, `support`, `operation`, `result`) | `jsonb` **or** `text` | Store canonical **`text`** (as written); `jsonb` only as a generated column for indexing. `jsonb` reorders keys — storing canonicalised bytes as `text` is what keeps `payloadHash` verifiable. |
| `BLOB qbinary` | `bytea` | 32 B at 256-d, 48 B at 384-d, 256 B at 2048-d; unchanged bytes |
| `BLOB vec_f32` | `bytea` or `vector(384)` | `bytea` in binary-only mode; `vector` only when exact rescore is wanted in SQL |
| `crypto_shred INTEGER` (0/1) | `boolean` | the only type that may change shape |
| `evidence_fts` / `belief_fts` (FTS5) | `tsvector` + GIN, or `pg_bm25` if available | rank agreement gate (§1.2) |
| `vectors` | `vectors` + optional `ivfflat`/`hnsw` on `qbinary` as `bit(n)` | exact scan is the default |
| `audit_log` / `audit_checkpoints` | same, monthly `PARTITION BY RANGE (seq)`, append-only | never updated; a trigger rejects `UPDATE`/`DELETE` |
| `derivations`, `entities`, `entity_links`, `relations` | same | `relation_id`, `entity_id` remain app-derived |
| `replica_heads` | same + `region`, `last_receipt_at` | hub-only additions are additive columns, never additive semantics |

Rules:

1. **No database-generated ids.** Every id is computed by the gateway from canonical bytes. A `gen_random_uuid()`
   default is a parity bug.
2. **No `ON CONFLICT DO UPDATE`** on evidence, beliefs or tombstones. Idempotent re-offer inserts nothing
   (`ON CONFLICT DO NOTHING`) and the gateway compares the stored hash; an update is `unaudited_record`.
3. **Scope is a leading column** on every table that holds it: `(scope_id, …)` indexes mirror doc 03 §1.2. Row
   Level Security MAY be layered on top; it MUST NOT replace the predicate.
4. **Append-only enforcement** lives in `hub-policy@1`: `REVOKE UPDATE, DELETE` on `audit_log`,
   `audit_checkpoints`, `evidence` for the application role; a separate `cortex_maintenance` role holds the only
   `DELETE` (crypto-shred key destruction, FTS/vector wipe).
5. **Timestamps stay `text` RFC 3339.** A `timestamptz` would round to microseconds and break two-clock equality
   on fixture replay.

### 3.2 Concurrency without changing the semantics

The gateway is still the single door. Scale changes *how many gateways* exist, not how many write paths.

| Concern | Mechanism |
|---|---|
| Two writers, same `(scope, author)` | `SELECT … FOR UPDATE` on the author's head row, then insert; `UNIQUE (scope_id, author_principal_id, seq)` is the backstop. A duplicate `(seq, hash)` is idempotent; a duplicate `(seq, ≠hash)` is **equivocation** (doc 02 §10.3). |
| Work-order claim | one statement, `UPDATE work_orders SET status='claimed', claimed_by=$1, heartbeat_at=now() WHERE work_order_id=$2 AND (status='open' OR (status='claimed' AND heartbeat_at + lease_ms < now())) RETURNING attempt`. Second claimant gets `already_claimed`. |
| Standing resolution under concurrency | resolved inside the same transaction, reading the group `FOR UPDATE` (the `(scope_id, claim_key_norm, value_hash)` rows), so two simultaneous corroborations cannot both read "1 principal" and write "1". |
| Cascade (`forget`) | one transaction per scope, `SET LOCAL statement_timeout`, advisory lock `pg_advisory_xact_lock(hashtext(scope_id))`, because the withdraw→compute→rebuild→republish order (doc 02 §7.2) is not composable across concurrent deletes. |
| `importSyncBundle` | `SET LOCAL synchronous_commit = off` for the batch, one transaction, tombstones first; a crash mid-batch is a clean roll-forward, not a partial scope. |
| Read isolation | `REPEATABLE READ` for recall; a recall sees one snapshot, so arm 4's two clocks and arm 5's scope predicate cannot straddle a commit. |

No `SERIALIZABLE` by default: the write set is small and per-scope; serialisable isolation would turn a busy team
into a retry storm for a guarantee the gateway already provides by locking the group.

### 3.3 Lexical arm on Postgres

Three permitted implementations, one gate:

| Implementation | Notes |
|---|---|
| `tsvector` + GIN, `ts_rank_cd` | `german` config for DE, `simple` for identifiers; weights `{title A, body B}`; `remove_diacritics` is emulated by a `cortex_fold()` immutable function applied at index and query time — identical input folding to doc 02 §6.2 steps 1–7 |
| `pg_bm25` (ParadeDB) | real BM25 with `k1=1.2, b=0.75`; closest to FTS5 behaviour |
| SQLite FTS5 sidecar per scope | the honest fallback: the hub keeps `evidence_fts` in a small SQLite file per scope, because rank agreement is trivial when it is the same engine |

The gate is `hub.fts_rank_agreement`: top-20 id sequence identical to the embedded result on the 12 fixture
queries, per `(scope, query, table)`. Padding with extra candidates is allowed; reordering is not. A hub whose
lexical arm is *better* than the fixture still fails, and that is intentional — "better" is not "the same
product".

Prefix behaviour is explicit: German compounds are matched by a prefix index (`Reisekosten*`). On `tsvector` this
is `to_tsquery('cortex_fold(…) & …:*')` with a `text_pattern_ops` index on a folded `terms` table; the fixture
(`Reisekosten`, `Reisekostenrichtlinie`) must return the same ids.

### 3.4 Dense arm on Postgres

```
stage 1 (shortlist): hamming(qbinary, row.qbinary) via bit_count(qbinary # row.qbinary)
                     ORDER BY distance LIMIT max(64, 8*k)
stage 2 (rescore):   cosine(q.vec_f32, row.vec_f32) over the shortlist
```

- `qbinary` is stored as `bytea` and cast to `bit(32*n)` for `bit_count` — XOR is `#`, popcount is `bit_count`,
  both exact integers, so stage-1 ordering is reproducible and matches the JS engine byte-for-byte
  (`adapter.vector_shortlist_parity`).
- Exact scan is the default at every scale up to 10 M facts per scope. At 384-d that is 48 B/row ⇒ 480 MB of scan
  data at 10 M, which is a ~0.4 s full scan; above 2 M rows per scope the hub switches to **int8 rescore over the
  partition** first (doc 03 §4.2), then to an approximate index.
- Approximate indexes (`ivfflat` with `lists = 4·sqrt(n)`, or `hnsw` with `m=16, ef_construction=200`) MAY be used
  as a stage-1 accelerator **only** with exact stage-2 rescore over `max(64, 8k)` candidates, and MUST be reported:
  `stats.arms.vector.index = "ivfflat|hnsw"`, `stats.arms.vector.exact = false`. Conformance always runs with the
  index disabled, so an ANN shortcut cannot hide a parity failure.
- `embedder_id` remains part of the key; a query vector from a different space is `embedder_mismatch`, never a
  comparison (doc 03 §4.1).

### 3.5 Storage and latency at institutional scale

Bytes per fact are the doc 03 §10 numbers, unchanged: ~1.3 KB at 256-d with `vec_f32`, ~1.8 KB at 384-d,
~150 B in binary-only mode. Index overhead on Postgres is not free, so the envelope is stated with the plan:

| Facts/scope | Binary-only bytes | 384-d f32 bytes | Plan | Recall p95 target |
|---|---|---|---|---|
| 1 M | ~150 MB + indexes | ~1.8 GB | single table, exact scan | < 120 ms (doc 03) |
| 10 M | ~1.5 GB | ~18 GB | scope-partitioned, monthly `audit_log`, int8 rescore | < 250 ms |
| 100 M | ~15 GB | ~180 GB | `vectors` partitioned by `hash(scope_id)`; per-scope `evidence` partitions; binary-only mandatory | < 400 ms, `skipped` reported above |

100 M factual records is ~15 GB in binary-only mode, of which ~4 GB is the binary shortlist; the same corpus with
384-d f32 vectors is ~180 GB. The honest statement: at 100 M facts the *store* is fine and the *embedded* engine is
not, which is exactly why the boundary exists. Above 100 M per scope, shard by scope — never inside a scope,
because arm 5 and the cascade both assume one scope is one transaction domain.

### 3.6 What Postgres costs, honestly

| Gained | Paid |
|---|---|
| Concurrent writers, always-on authority, PITR/`pg_dump` discipline the customer already runs | an operator the solo path never needed; a connection pool; a second backup story |
| `pgvector` + `bytea` shortlist at 10 M facts inside the latency envelope | 10–40% higher bytes/fact from index overhead and MVCC bloat; `VACUUM` is now a product concern |
| Hub-authoritative erasure and receipts | every replica must be reachable or marked non-compliant (§4.1) |
| Residency per scope and SSO | more moving parts in the trust boundary; the hub's host key becomes a real asset |

Non-goals, restated because they are the ones that creep: **Postgres is never required** for solo or small-team
installs; **no vendor ACL mirroring**; **no hub-only query features** (recall is the same five arms); **no
per-tenant database** (one database, scope predicate, RLS optionally on top).

---

## 4. Hub-only compliance mode

Triggered by `scope.policy.compliance: true` or `residency != "any"` on an `org` scope (doc 05 §14.5).

### 4.1 Erasure with per-replica receipts

```
0. request    cortex forget --subject data-subject:42 --scope org:finance --crypto-shred
1. resolve    hub enumerates every evidence/belief row whose payload or citation names the subject
              (payload scan + explicit target list; the target list is signed and stored)
2. withdraw   barrier-first cascade per doc 02 §7.2 — withdraw, compute, rebuild, republish
3. shred      DELETE encryption_keys rows; wipe plaintext/FTS/vectors; retain hash + signature
4. tombstone  one tombstone per (scope, valueHash), seq monotonic, signed
5. receipt    hub writes cortex/erasure-receipt@1 (doc 05 §14.4) and pushes a receipt request to
              every registered replica holding the scope
6. collect    each replica applies the tombstone first, cascades, shreds, signs its own receipt
7. seal       deletion_manifest = hub receipt + Σ replica receipts; each receipt's audit_leaf must
              verify against the replica's signed checkpoint
```

Rules:

- **One receipt per replica that held the data.** "Complete" means every registered replica returned a receipt
  whose `audit_leaf` verifies — never "erased everywhere".
- `receipt_deadline_hours` `[default 72]`. A replica that misses it is marked `non_compliant` in `replica_heads`
  and **reads of that scope from that replica are refused** until it catches up. This is the only enforcement a hub
  can honestly offer over a device it does not control.
- A replica that holds no copy returns a **negative receipt** (`targets: []`, `reason: "never_held"`). Silence is
  never a receipt.
- Crypto-shred is mandatory in compliance mode for `human_statement`, `primary_document` and `imported_v1`
  (doc 02 §2.1); the hash, signature, `source_class`, `recorded_at`, tombstone and audit leaf survive, which is what
  makes the erasure provable without keeping what was erased.
- `cortex audit receipts --subject …` prints the manifest; `cortex verify --receipts` re-verifies every leaf
  offline with public keys only.
- Gate: `hub.erasure_receipt` — delete on the hub, three replicas, one offline past the deadline ⇒ manifest lists
  two verified receipts plus one `non_compliant`, and the offline replica's read is refused. Positive control: a
  *different* subject's data survives on all three.

### 4.2 RBAC, SSO and OIDC principal binding

The rule that keeps identity from leaking into the record model: **the IdP authenticates; Ed25519 signs.** OIDC
never becomes a signing authority, and no record ever carries an OIDC token, email or group name in a hashed
position.

```ts
interface PrincipalBinding {
  bindingId: string;                 // "pb:" + 32 hex
  issuer: string;                    // https://idp.example.com  (exact, allowlisted)
  subject: string;                   // OIDC "sub" — stable per issuer, never an email
  principalId: string;               // pr_… Ed25519 identity that will sign records
  ownerPrincipalId?: string;         // required when kind = service|agent
  roles: Role[];                     // owner | curator | writer | reader | auditor | dpo
  scopeGrants: Array<{ scopeId: string; capability: Capability[] }>;
  boundAt: string; boundBy: string;  // boundBy is a human/curator principal
  notAfter?: string;                 // for contract staff and break-glass
  signature: string;                 // signed by boundBy over the canonical binding
}
```

| Role | May | MAY NOT |
|---|---|---|
| `owner` | create scopes, bind principals, set policy, retire replicas | approve their own beliefs (producer ≠ approver) |
| `curator` | `approveBelief`, `forget`, resolve contests, raise integrity by explicit approval | change scope policy or bind principals |
| `writer` | `recordEvidence`, `assertBelief`, claim/submit work orders | approve, forget beyond own records |
| `reader` | `recall`, `graph`, `why` | any mutation; `includeHistory` only if granted |
| `auditor` | `verify`, receipts, manifests, SIEM export | read payloads (hashes and audit rows only) |
| `dpo` | trigger subject erasure, read the deletion inventory | approve beliefs, read unrelated scopes |

Binding rules:

1. **Session ≠ principal.** A logged-in session mints a short-lived `service` principal (TTL ≤ 15 min, refreshed)
   whose `ownerPrincipalId` is the human's principal. Records are signed by that principal, so standing and Sybil
   counting are unaffected by login method.
2. **First contact is `pending`.** An unknown `(issuer, subject)` creates a `pending` binding that may read one
   public scope and nothing else; a curator/owner must bind it. No just-in-time *writer* accounts.
3. **Group → role is an explicit allowlist**, not a prefix match — `cortex-owners → owner`,
   `cortex-finance-writers → writer`. An unmapped group grants nothing; a claim that fails to parse grants
   nothing (`no_scope_grant`).
4. **Agents bind, humans approve.** An agent's principal MUST carry `ownerPrincipalId` (doc 02 §3.2) and MAY NOT
   hold `owner`/`curator`. A service principal without an owner is rejected (`owner_required`).
5. **Revocation is two-step and asymmetric:** revoke the binding (no new sessions) *and* sign a
   `principal.revoke` record (later signatures `revoked_at_use`). History verifies exactly as written.
6. **Verification parameters are pinned:** `iss` allowlist, `aud = "cortex"`, `alg ∈ {RS256, ES256, EdDSA}`,
   `exp`/`nbf` with ≤ 60 s skew, JWKS cached with `kid` pinning, no `none`, no implicit flow, PKCE for all
   browser flows. SAML is reached through an OIDC bridge, never implemented.
7. **Break-glass** is a named `owner` binding with `notAfter ≤ 24 h`, an audit entry on creation and on first use,
   and a mandatory post-hoc review task. It is a record, not a password.

Gate: `hub.principal_binding` — an OIDC user with `writer` on `team:platform` recalls and records there, gets
`scope_violation` on `org:finance`, and cannot `approveBelief`; a `curator` can. Positive control: the same user
granted `curator` on `org:finance` can approve there after re-binding. Offline: every binding verifies from stored
records and public keys, with the IdP switched off.

### 4.3 Residency and what compliance mode does not buy

- `scope.policy.residency = "eu"` ⇒ a segment may only land on a replica whose `region ∈ EU`; a non-EU pull is
  `residency_violation` (doc 05 §16.1). Residency is a **sync-time** property, not a binary property.
- Compliance mode does not make a hostile device forget; it makes non-cooperation *visible and expensive*
  (`non_compliant`, reads refused, contract language).
- Compliance mode does not encrypt against the hub operator: the hub holds the scope keys. Blind-hub operation
  (§5.5) is a separate, later claim.

---

## 5. Sync exchange: encrypted object storage and iroh QUIC

Two transports, **one segment format**, one set of semantics (set union, tombstones first, per-author chains,
equivocation quarantine — doc 05 §14).

### 5.1 The segment

```ts
interface SyncSegment {
  schema: "cortex/sync-segment@1";
  scopeHash: string;                 // sha256(scopeId) — no plaintext scope names in object keys
  authorHash: string;                // sha256(principalId)
  seqFrom: number; seqTo: number;    // inclusive (author, seq] range, contiguous
  prevSegmentHash: string | null;    // chain over segments, so an omitted segment is detectable
  records: SignedRecord[];           // doc 05 §14.2 bodies, each with its own signature
  sealedAt: string;
  cipher: { alg: "A256GCM"; ivB64: string; tagB64: string; keyId: string };
  signature: string;                 // over canonical(segment minus cipher minus signature)
}
```

- **Segments are immutable once sealed** and named by `(authorHash, seqTo)`. A re-seal with different content at
  the same range is equivocation at the segment layer and is quarantined.
- **Records inside keep their own signatures**; the segment signature is a transport seal, never a replacement.
- Segment size target: ≤ 512 records or ≤ 4 MB, whichever first. A single huge record is its own segment.
- Tombstones travel in their own segment stream, fetched **first** on every sync, before any content segment, so
  the denylist is applied before a record can be stored (doc 05 §14.3).

### 5.2 Object-storage exchange (S3-compatible, first transport)

```
s3://<bucket>/<prefix>/v1/
  scopes/<scopeHash>/manifest.json                     # scope policy digest, residency, segment count
  scopes/<scopeHash>/heads/<authorHash>.json           # {seq, hash, segmentHash}, signed
  scopes/<scopeHash>/tombstones/<seqTo10>.seg          # fetched first, always
  scopes/<scopeHash>/authors/<authorHash>/<seqTo10>.seg
  scopes/<scopeHash>/receipts/<replicaHash>/<requestHash>.json
  scopes/<scopeHash>/checkpoints/<seq10>.json
  locks/<scopeHash>/<authorHash>.lease                 # writer lease, short TTL
```

- **Encryption is per scope, not per bucket.** One AES-256-GCM content key per scope, wrapped for each replica
  with an X25519 ECDH + HKDF derived key (each replica unwraps with its own private key). The bucket operator sees
  opaque blobs plus `scopeHash`; keys never leave the hub or a replica.
- **Conditional writes make the bucket append-only:** segments are `PUT … If-None-Match: *`; a second writer that
  finds the object present re-reads the head and rebases. Leases are advisory (a stuck lease expires by TTL and is
  audited as `lease_expired`), because object stores have no real locks.
- **Nothing mutable except heads, manifests and leases**; those carry a monotonically increasing `seq`/`etag` so a
  lost update is detectable rather than silent.
- **Durability:** the bucket is a *transfer medium*, not the source of truth. A hub that loses its database can be
  rebuilt from segments + receipts only if it also kept the audit checkpoints — otherwise it is a new replica.
  Stated because "S3 is our backup" is the most expensive sentence in this document.
- **Egress:** only changed segments, `O(changed)`; second sync transfers heads and zero payload (doc 10 §4.2 G10).

Gate: `sync.s3_convergence` — two replicas diverge offline (A: 3 writes, B: 2 + 1 tombstone), one sync round
converges to one view, tombstone at max seq on both, re-offered copy rejected, receipts verify, second sync is a
no-op. Positive control: a *new* record synced in the same round is stored and recallable on both.

### 5.3 iroh P2P QUIC (second transport)

Object storage requires a bucket and a credential. Teams that cannot have either get `iroh`: QUIC with hole
punching and relay fallback, so two laptops behind NAT converge without a bucket and without us building NAT
traversal (doc 08 §Phase 3: "never build NAT traversal").

| Element | Decision |
|---|---|
| Transport | QUIC over TLS 1.3, ALPN `cortex/sync/2`, one bidirectional stream per segment, flow-controlled |
| Identity | node key ≠ principal key; a signed `NodeBinding {nodeId, principalId, scopeId, notAfter, signature}` authorises a node to speak for a principal for a scope |
| Addressing | ticket URI `cortex://<nodeId>@<relay>?scope=<scopeHash>`; tickets are exchanged out of band (CLI, QR, config) |
| Peer discovery | none beyond the ticket; no DHT, no gossip, no global namespace |
| Relay | iroh relay for hole punching; sees ciphertext only; compliance scopes MUST use a self-hosted relay (`CORTEX_SYNC_RELAY`) |
| Selection | `CORTEX_SYNC_TRANSPORT=s3` / `iroh` / `both`; default `none` (sync is opt-in, doc 03 §1.3) |
| Convergence | identical to §5.2: heads → missing ranges → tombstones first → apply → receipt; one round trip on the fixture |
| Failure | unreachable peer ⇒ queue the intent, retry with backoff, never widen the scope, never fall back to plaintext |

Gate: `sync.iroh_convergence` — same fixture as `sync.s3_convergence` over two nodes behind simulated NAT, one
relay, ciphertext-only relay log assertion, and a forged `NodeBinding` (wrong scope) rejected with
`node_binding_scope_mismatch`. Positive control: a valid binding syncs.

### 5.4 Identical behaviour, two transports

| Property | S3 | iroh |
|---|---|---|
| Segment format | `cortex/sync-segment@1` | same |
| Tombstone precedence | first | first |
| Equivocation | quarantine + audit on both sides | same |
| `O(changed)` | yes (manifest diff) | yes (heads diff) |
| Offline queue | lease + retry | intent + retry |
| Residency | bucket region + replica region | relay region + replica region |
| Receipts | per replica, signed | same |

A team may use both at once (bucket for durability, iroh for LAN speed); the format is the compatibility layer, and
a record synced by either path is byte-identical.

### 5.5 What sync does not claim

- Not E2EE group-key revocation in 2027: per-scope keys are distributed out of band (doc 05 §14.6).
- Not a blind hub: the hub opens scope keys. A blind-hub mode (hub stores ciphertext and re-encrypted vectors
  only) is a later claim with its own cost — vector search over ciphertext is either the caller's or nobody's.
- Not a guarantee over an unregistered copy, and not a merge of contradictory values; dissent stays `contested`.

---

## 6. Native Rust single binary — `cortexd`

### 6.1 What it is

`cortexd` is the same engine — same records, same SQLite file, same MCP/HTTP contract, same 8 verbs, same reason
codes — as **one static binary** with **no Node or Bun at runtime**. It is the answer to three concrete problems,
not to a language preference:

1. **Distribution on machines with no runtime.** Hermes catalog entries, air-gapped installs, minimal containers,
   and the "install Cortex on this box with nothing on it" request.
2. **RSS and cold start.** A 45 MB idle binary that answers its first recall in <100 ms replaces a ~80 MB Node
   process with a ~1 s cold start.
3. **The vector and PPR kernels.** 8 M popcounts and a sparse power iteration are the two places where a runtime
   without vector popcount leaves measurable performance on the table.

### 6.2 Why Rust and why *not* a rewrite

| Rust buys | Rust does not buy |
|---|---|
| one static binary, no runtime, no `node_modules`, no native addon | correctness; the 40-test gate still decides |
| `u64::count_ones` over SIMD lanes, deterministic integer results | a better BM25 or PPR — the maths is frozen |
| bounded RSS (no GC, no JIT) at a stated ceiling | faster disk on the write path (fsync dominates) |
| `ort` (ONNX Runtime) in-process, no `onnxruntime-node` shim | model quality; models are pinned, not chosen |
| reproducible builds with `--remap-path-prefix` + `--locked` | a smaller install than "no model download" |

The engine's domain layer is ported *after* the conformance suite is the gate (doc 08 §10.1: "do not rewrite the
engine in Rust before the conformance suite is the gate"). The first Rust code to ship is the two kernels, tested
against the JS fixtures; the full engine follows only when the binary can pass all 40 as a drop-in.

**Naming and the size gate, reconciled with doc 10 §4.2 G9.** The artifact is `cortexd` (the daemon); `cortex` is
kept as a compatibility alias where doc 10 G9 and older install snippets use that name. Doc 10's **≤ 25 MB** gate
applies to the *default* artifact, which targets ≤ 15 MB here and therefore passes with margin. `cortexd-full`
(statically linked ONNX Runtime) is a separately named, separately attested artifact with its own disclosed
budget; it never counts against the 25 MB gate and never replaces the default on a no-model machine.

### 6.3 Footprint budget

| Artifact | Target | Composition |
|---|---|---|
| `cortexd` `[default]` | **≤ 15 MB** stripped, static (`x86_64-unknown-linux-musl`, `aarch64-unknown-linux-musl`) | tokio (current-thread), serde/serde_json, ed25519-dalek, aes-gcm, sha2, rusqlite (bundled SQLite, FTS5), rustls, clap, tracing, PPR + bit-vector kernels |
| `cortexd-full` | ≤ 38 MB | the above + `ort` statically linked (ONNX Runtime CPU, `load-dynamic = false`) and the two embedder graphs' *loader* (weights fetched, not embedded) |
| Model weights | not in the binary | `granite-embedding-97m-multilingual-r2@384:q8` ~98 MB, `en-de-embedding-distilled@256:q8` ~31.6 MB; `cortexd models install <id>` verifies a pinned SHA-256 and caches under `$CORTEX_HOME/models/` |
| Idle RSS, no model | ≤ 45 MB | stated in the release notes, measured by `bench` |
| Cold start to first recall | < 100 ms p95 | measured on the reference laptop, 1 k facts |
| Write p95 | < 5 ms | unchanged contract (doc 03 §10) |

Release profile: `opt-level = 3`, `lto = "fat"`, `codegen-units = 1`, `panic = "abort"`, `strip = "symbols"`.
A binary that exceeds the budget is not shipped smaller by deleting a feature; it is not shipped.

### 6.4 The kernels

#### 6.4.1 Bit-vector scan

256-d vector = 8 × `u32` = 32 B. 1 M rows = 32 MB of scan data: a mid-size L3 holds it, and a stream from DRAM at
20–40 GB/s still costs only ~1–2 ms — which is why the kernel is memory-bound, not compute-bound.

| Target | Path | Notes |
|---|---|---|
| x86-64 with `avx512vpopcntdq` | `VPOPCNTDQ` on 512-bit registers: 16 `u32` per instruction, 2 instructions per 256-d row | ~2 M instructions per 1 M rows; memory-bound at ~32 MB ⇒ ~1.5–3 ms |
| x86-64 with `avx2` (no vector popcount) | Harley–Seal / nibble-LUT with `vpshufb`, 256-bit | ~3–6 ms per 1 M rows |
| aarch64 | `NEON`: `vcntq_u8` + `vpadalq_u8`, 128-bit, unrolled ×4 | ~4–8 ms per 1 M rows |
| fallback | scalar `u64::count_ones` over `u64x4` | the reference result; used in tests to prove SIMD parity |

Rules:

- **Runtime dispatch**, compile-time-checked: `is_x86_feature_detected!("avx512vpopcntdq")` →
  `is_x86_feature_detected!("avx2")` → scalar; `std::arch` intrinsics behind `#[target_feature(enable = …)]`, one
  `unsafe` block per kernel, each with a scalar twin.
- **Determinism is free**: popcount is an integer. SIMD and scalar MUST return the identical shortlist for the same
  `(query, rows)` — `rust.bitvector_parity` asserts exact id equality on every fixture, not approximate.
- **Ties** break by `(distance, record_id)` ascending, identical to the JS engine, so a 32-way tie at 8 bits still
  orders the same.
- **No alignment assumption** on row storage; tails are masked, never over-read (a 1-byte over-read at the end of an
  mmap'd file is a segfault, not a rounding error).
- Above the scan budget (1 M vectors/scope) the same degradation ladder as doc 03 §4.2 applies — int8 rescore, then
  `skipped: "vector_budget"`. Rust does not get to exceed the latency contract because it can.

#### 6.4.2 PPR

Sparse CSR built per query from in-scope edges (doc 03 §5.1), `d = 0.5`, `tol = 1e-6`, `max_iter = 30`.

- **Traversal order is normative**, because 1e-9 across languages survives only if the summation order is
  identical: nodes sorted by `(scope_id, type, id)`, edges sorted by their full key, neighbours accumulated in
  ascending node index, `f64` accumulation, `f32` output.
- A different summation order is documented to drift beyond 1e-9 by iteration ~10; therefore the order is part of
  the contract, not an implementation detail (`rust.ppr_1e-9`).
- The JS engine keeps its own path until `cortexd` passes; the fixtures are the referee and are shared by both
  implementations, never forked.

#### 6.4.3 ONNX embedding via `ort`

- `ort` crate, CPU execution provider only, `intra_threads = physical_cores − 1` (doc 03 §8), `inter_op_threads = 1`.
- Default `cortexd` has **no** ORT (Tier 0, deterministic embedder, hermetic tests). `cortexd-full` links ORT; both
  expose the same `CORTEX_EMBEDDER` contract and the same `embedder_id` stamping, including dtype and runtime
  version.
- **Not bit-exact across versions**: ORT reorders kernels per platform. Hence the float rule in §1.2
  (`|cos| ≥ 0.9999` for the same input and id) and the id including the ORT minor version. A record embedded by two
  runtimes is two spaces if the ids differ; re-embedding is a `custom` work order, never a silent comparison.
- Model weights are fetched or vendored, never `git`-committed, and always verified against a pinned SHA-256 in
  `models.lock`. A checksum mismatch is `model_checksum_mismatch` and a refusal to load, not a warning.

### 6.5 Contract parity

| Surface | Requirement |
|---|---|
| MCP | `cortexd serve --mcp stdio` and `cortexd serve --http 127.0.0.1:8787` speak doc 04 exactly: `2026-07-28` stateless, `server/discover`, 8 verbs, typed errors, `structuredContent` from the same schema |
| Schema source of truth | one `schema/*.json` in the repo; both implementations validate against it in CI (`schema_drift` gate) |
| CLI | `init`, `serve`, `recall`, `record`, `assert`, `forget`, `approve`, `worker`, `watch`, `verify`, `export`, `import-v1` — same flags, same output shapes |
| SQLite file | byte-compatible: a file written by `cortexd` opens in the Node engine and vice versa (`schema_parity` both directions) |
| Reason codes | identical strings; unknown codes preserved (doc 02 §11) |
| `stats` | same fields; `stats.runtime = { kind: "rust", version }` is additive |
| Self-check | `cortexd verify --self-check` runs the conformance subset (deletion 13 + acceptance 20 + 7 invariants) against a temp scope in < 60 s, no network |

### 6.6 Build reproducibility

- `rust-toolchain.toml` pins the channel and components; `Cargo.lock` is committed; CI builds with `--locked` and
  `--frozen`.
- `SOURCE_DATE_EPOCH` fixed; `--remap-path-prefix` maps the runner's checkout path so two machines produce the same
  bytes; `RUSTFLAGS` are pinned in the workflow, not in a global config.
- No build script may touch the network, read `$HOME`, or emit a timestamp. `cargo vendor` is committed for the
  binary path so a network outage cannot change the build.
- SBOM: `cargo cyclonedx` output attached to every release; `cargo deny` for licences and advisories
  (`Apache-2.0`/`MIT`/`BSD-3-Clause` allowlist, `openssl` denied in favour of `rustls`).
- A second runner must reproduce the SHA-256 of the Linux x64 artifact, or the release is marked
  `reproducibility_unverified` and the catalog entry waits.

### 6.7 Update policy

**No self-updater.** `cortexd --version` prints semver + commit + build id. An upgrade is: download the artifact,
check the SHA-256 against the release manifest, replace the file, run `cortexd verify --db … --keys …`. The
database schema does not change between minor versions; a major version requires `cortexd migrate --dry-run` first,
and the dry run's report is committed with the upgrade ticket. A binary that phones home for updates is a binary
that cannot be audited offline.

---

## 7. Hermes catalog attestation architecture

Doc 06 §4.7 already forbids compiled binaries in the Hermes catalog **unless** they are built by the plugin repo's
public GitHub Actions with `actions/attest-build-provenance`, pinned by checksum and disclosed. This section is the
implementation of that sentence, and the reason `cortexd` exists as a *release artifact* rather than a nice-to-have.

### 7.1 What the catalog checks

| Check | Requirement |
|---|---|
| Entry ref | plugin entry loads at a **full 40-character commit SHA** — never a branch, never a tag |
| `hermes plugins validate` | green, with `--install-deps` |
| `capabilities` | matches what actually registers (tools/hooks/env/network) |
| `requires_hermes` | present in both `plugin.yaml` and the catalog entry |
| Binary | attested by the plugin repo's public workflow, SHA-256 pinned, provenance disclosed |
| Updater | none; no core overrides; credentials only via Hermes |

### 7.2 The pipeline

```
tag v2.0.0
  └─ .github/workflows/release.yml               (public, default branch, pinned actions by SHA)
       ├─ matrix: linux-x64-musl, linux-aarch64-musl, darwin-arm64, darwin-x64, windows-x64
       ├─ cargo build --release --locked --frozen
       ├─ strip + SHA-256SUMS + SBOM (cyclonedx) + LICENSE/NOTICE
       ├─ actions/attest-build-provenance@<commit-sha>   # v2.x, pinned by SHA
       │    subject-path: dist/*
       ├─ second-runner reproducibility job (linux-x64 must match SHA-256)
       └─ release assets: cortexd-<target>, SHA256SUMS, *.sigstore.json, sbom.json
```

- **`actions/attest-build-provenance`** is called once per artifact with `subject-path` pointing at the binary, so
  the attestation's subject digest is the artifact's SHA-256. The provenance bundle (`*.sigstore.json`) is attached
  to the release, and `gh attestation verify` can check it offline after `gh` has cached the trust root.
- **Workflow pinning:** every `uses:` is pinned to a commit SHA (not `@v2`), `permissions:` is
  `{ contents: write, id-token: write, attestations: write }`, and no step uses a repository secret. The workflow
  file at the tagged commit *is* the trust root — an attestation proves "this workflow, this commit, this runner",
  and nothing about whether the workflow is honest. That residue is stated in the catalog entry.
- **SLSA level, claimed honestly:** build provenance (SLSA Build L3-shaped: hosted runner, isolated job, non-falsifiable
  provenance). Not "SLSA Level 3 certified"; certification is someone else's report.

### 7.3 The catalog entry

```yaml
binary:
  name: cortexd
  version: 2.0.0
  source_commit: "<40-char sha>"
  artifacts:
    - target: x86_64-unknown-linux-musl
      url: https://github.com/<owner>/<repo>/releases/download/v2.0.0/cortexd-x86_64-unknown-linux-musl
      sha256: "<64 hex>"
      size: 15073280
      provenance: https://github.com/<owner>/<repo>/releases/download/v2.0.0/cortexd-x86_64-unknown-linux-musl.sigstore.json
      attestation: actions/attest-build-provenance@v2
      licences: [Apache-2.0, MIT, BSD-3-Clause]
      sbom: https://github.com/<owner>/<repo>/releases/download/v2.0.0/sbom.cdx.json
  updater: none
  network: localhost-only-by-default
```

### 7.4 Verification runbook (four commands, offline after the first)

```bash
gh attestation verify ./cortexd-x86_64-unknown-linux-musl --repo <owner>/<repo>
sha256sum -c SHA256SUMS --ignore-missing
./cortexd --version            # semver + commit must equal source_commit
./cortexd verify --self-check  # 13-step + 20 acceptance + 7 invariants on a temp scope
```

If any of the four fails, the binary is not loaded. The catalog entry lists `sha256` so a user without `gh` can
still pin; the provenance URL is the evidence, the checksum is the enforcement.

### 7.5 What is rejected

| Artifact | Reason |
|---|---|
| Binary built on a laptop or a self-hosted runner | no hosted-runner provenance; catalog rejects |
| Tag or branch ref instead of a 40-char SHA | cannot tie the binary to reviewed source |
| `latest` download URL | the artifact behind a URL can change after review |
| Self-updater, download-at-start, "check for updates" | an unverified code path is an unattested binary |
| Checksum mismatch, missing SBOM, missing NOTICE | `dist.manifest_incomplete` |
| Binary containing a second ONNX runtime or a vendored model weight | footprint and licence disclosure break |

Gate: `rust.attestation` — the release job fails if any artifact lacks an attestation, a checksum, an SBOM, or a
matching second-runner digest. Positive control: a deliberately unsigned artifact in a test workflow produces a
red job, proving the gate can fail.

---

## 8. Honest trigger metrics

The rule, in one line: **no rewrite without a measured trigger, and a trigger without demand is a hobby.**
Every metric below is emitted by the shipped engine (local `stats`, opt-in aggregate telemetry, zero egress by
default) and every decision is recorded as a short memo with the numbers, the window, the source and the control.

### 8.1 Hub triggers (Postgres or always-on `hub`)

| # | Metric | Threshold | Window | Why this number |
|---|---|---|---|---|
| H1 | `facts_per_scope` (evidence + beliefs + tombstones) | > **1,000,000** | sustained 14 days | doc 03 §10's documented ceiling for `embedded`: exact scan + rescore + FTS stops holding the 120 ms envelope as the fact count grows, and partitioning is the only honest fix |
| H2 | `journal_busy_rate` (`SQLITE_BUSY` after `busy_timeout`, share of writes) | > **0.5 %** | 7 days, ≤ 4 writers | the point where retries start changing application behaviour, not just logs |
| H3 | `recall_p95@1M` on the reference laptop | > **120 ms** | 7 days, conformance green | the documented 1 M envelope; green conformance proves it is the runtime, not the algorithm |
| H4 | Concurrent writers per scope sustained | ≥ **5** for ≥ **8 h/day** | 14 days | three harnesses × two agents is the real team shape (doc 10 §1.3) |
| H5 | Compliance demand: `org` scopes requesting `compliance: true` or `residency != "any"` | ≥ **1** with a signed customer requirement | one quarter | erasure with receipts needs an authority; a mesh can only aggregate |
| H6 | Always-on need: `write_refused_no_authority` (a replica could not write because the authority slept) | ≥ **1 %** of writes | 14 days | the laptop-as-authority failure, measured instead of guessed |

Decision rule: **H1 alone is sufficient** (the ceiling is arithmetic). Any **two of H2–H6** are sufficient. One of
H2–H6 alone is a spike, not a project. Postgres specifically requires H1 **or** (H4 **and** either H2 or H6): SQLite
on an always-on host already removes the sleeping-authority failure (H6), so what a hub of twelve writers cannot
solve is journal contention (H2) — and that is what buys a second system to operate.

### 8.2 `cortexd` triggers

| # | Metric | Threshold | Window | Why this number |
|---|---|---|---|---|
| R1 | `install_blocked_no_runtime`: installs abandoned because Node/Bun is absent or forbidden | ≥ **25** distinct users | one quarter | distribution, not performance; the catalog and air-gap requests are the only honest source |
| R2 | Cold start to first recall, p95 | > **1,000 ms** | 7 days | doc 08 §8.1 targets < 1 s; if Node cannot hold it, the runtime is the problem |
| R3 | Idle RSS, no model, p95 | > **80 MB** | 7 days | doc 03 §10's footprint contract; RSS is not a benchmark, it is a laptop |
| R4 | Profile share: `vector_scan + ppr` of recall p95 | ≥ **40 %** | one profile run on 1 M facts | if the kernels are not the cost, Rust's kernels buy nothing |
| R5 | `recall_p95@1M` with the algorithm's cost model already met (memory-bound, not compute-bound) | > **120 ms** in Rust spike **and** JS | one spike on the reference laptop | distinguishes "algorithm wrong" from "runtime wrong"; only the latter justifies a port |
| R6 | Rust spike speedup on the vector arm, same fixture, same hardware | ≥ **3×** | one spike | below 3× the binary is not worth a second implementation to maintain |

Decision rule: **R1 alone is sufficient** (a distribution need is not a performance argument and does not need one).
Otherwise **two of R2–R6**, and one of them MUST be a measured percentile or profile (R2, R3, R4 or R5), so
"Rust is nicer" cannot self-justify. R6 without R4 is a micro-benchmark and is explicitly insufficient.

### 8.3 Anti-triggers (what does **not** start either project)

| Temptation | Why it is not a trigger |
|---|---|
| A large logo wants "Postgres" | unless H1, H2 or H4 fires, they want a checkbox; sell the export |
| A benchmark loss | the suite is the referee; a hub does not make BM25 or PPR better |
| "The hub is more professional" | a second system to operate is a cost the solo user pays for nothing |
| `cortexd` for a smaller download | 15 MB vs a Node install is R1's argument; without R1 it is aesthetics |
| A rewrite "before the ecosystem drifts" | the suite is the gate, not the calendar (doc 08 §10.1) |
| A single slow query | profile it; if it is not `vector_scan`/`ppr`, neither project helps |

### 8.4 The decision memo

Every trigger firing produces one committed page, `docs/decisions/<date>-hub-or-cortexd.md`:

```
decision:      build-hub | build-cortexd | neither
trigger:       H1 (2,340,118 facts in team:platform, 14 days) | R1 (31 no-runtime installs) | …
evidence:      bench run id, profile flamegraph hash, conformance result file, telemetry window
control:       the same metric on a scope below threshold (proves the metric discriminates)
cost:          operator burden, build/maintenance estimate, migration plan
reversal:      what evidence would delete the path within 2 quarters
```

### 8.5 Instrumentation from day one

| Counter | Emitted by | Default egress |
|---|---|---|
| `facts_per_scope` (histogram) | `cortex_scopes` / `stats` | local; aggregate only with opt-in |
| `recall_p95_by_scale` (rows bucket, p50/p95/p99) | `bench`, `stats` | local |
| `journal_busy_rate` | storage adapter | local |
| `write_refused_no_authority` | replica sync | local |
| `install_blocked_no_runtime` | install conformance, catalog telemetry | opt-in aggregate |
| `forbidden_hit_rate` | every conformance run | committed with the result file |

No counter may be added to the write path if it costs a syscall; these are all in-process counters flushed with the
audit checkpoint.

### 8.6 Kill criteria (the reversal, stated before the build)

1. **Delete the hub** if, on the same 1 M-fact fixture and hardware, hub p95 recall is **≥** embedded p95, or if
   hub bytes/fact exceed embedded by **> 2×** with no compliance use in sight.
2. **Delete `cortexd`** if the binary misses **two of** the §6.3 budgets after two attempts, or if the second
   implementation cannot pass `rust.ppr_1e-9` and `adapter.vector_shortlist_parity` on the fixtures — a fork that
   disagrees on the score vector is a different product with a familiar name.
3. **Delete both** if H/R demand never materialises: six quarters without a single H1/H2/H4 scope above threshold
   and without R1's quarter means Cortex's real product is the embedded engine plus the conformance suite, and the
   correct response is to say so in the release notes.

---

## 9. Acceptance gates for this document

Added to the doc 08 registry; all run in CI, all carry a positive control.

| Test id | Assertion | Positive control |
|---|---|---|
| `adapter.wire_parity` | canonical bytes, hashes, `payloadHash` and signatures identical across implementations on the doc 02 §11 vectors, both directions | a one-byte payload change produces a different hash in both |
| `adapter.schema_parity` | `.schema` digest + `user_version` equal; hub→embedded export digest equals source | an embedded file written by the Node engine opens in `cortexd` and re-verifies |
| `adapter.conformance_40` | 40/40 pass, 40/40 `control_fired` | a deliberately broken normalisation turns the suite red |
| `adapter.deletion_13` | 13/13 on every adapter, both `crypto_shred` variants | a sibling non-deleted nonce survives every step |
| `adapter.forbidden_hit_zero` | `forbidden_hit_rate == 0` over the full recall suite | a post-filtered scope bug raises the rate above 0 |
| `hub.fts_rank_agreement` | top-20 id sequence identical to embedded on 12 fixture queries | reordering the fixture's expected list fails the test |
| `adapter.vector_shortlist_parity` | exact-scan shortlist ids identical at `shortlist = max(64, 8k)` | an ANN index reports `index=hnsw` and is excluded from the parity run |
| `hub.scope_predicate` | guessed id from another tenant returns 0 rows, with RLS off | own id returns 1 row |
| `hub.residency` | non-EU replica refuses an EU scope bundle (`residency_violation`) | EU replica accepts it |
| `hub.erasure_receipt` | manifest lists verified receipts per replica; missed deadline ⇒ `non_compliant` and reads refused | another subject's data survives on all replicas |
| `hub.principal_binding` | OIDC writer confined to granted scopes; curator approves; binding verifies offline with the IdP off | re-binding as curator grants approval |
| `hub.export_roundtrip` | hub → embedded export yields a file whose logical digest equals the hub's, and which passes 40/40 | a mutated export fails `schema_parity` |
| `sync.s3_convergence` | one round trip to convergence, tombstones first, idempotent second sync | a new record synced in the same round is recallable |
| `sync.iroh_convergence` | same over two NAT'd nodes and one relay; relay sees ciphertext only | a valid `NodeBinding` syncs |
| `sync.segment_encrypted` | bucket/relay object bytes contain no plaintext of payload, title or scope name | the same record decrypts on the replica |
| `rust.bitvector_parity` | SIMD and scalar shortlists are id-identical on every fixture | the scalar path is the reference and is exercised |
| `rust.ppr_1e-9` | score vector within 1e-9 of the JS fixture with the normative traversal order | a shuffled summation order exceeds 1e-9 |
| `rust.no_node` | binary runs `serve --mcp stdio` and passes a recall in a container with no Node/Bun/`node_modules` | the same container with Node installed behaves identically |
| `rust.footprint` | ≤ 15 MB default artifact, ≤ 45 MB idle RSS, < 100 ms cold start | `cortexd-full` reports its larger, separate budget |
| `rust.attestation` | every artifact has provenance + SHA-256 + SBOM + second-runner digest | an unsigned artifact turns the job red |
| `core.has_no_vendor_acl` | zero ACL/vendor strings in `packages/core` | a seeded `sharepoint` string turns the grep red |

---

## 10. Non-goals, stated once

| Never | Why | Cost accepted |
|---|---|---|
| Requiring Postgres for solo or small-team installs | kills minute-1 and the funnel (doc 10 §2.1) | the hub is opt-in and the embedded path stays the default forever |
| Mirroring SaaS ACLs inside the core | ACLs are not records, change without a write, and 40 of them is v1 again | federate via feeders; an access change becomes a retraction |
| Making ANN the default | approximate recall changes results; exact scan meets the published envelope | 1 M/scope ceiling in `embedded`, int8 then ANN above 2 M in `hub`, always reported |
| A SaaS control plane, a chat surface, an app host | doc 10 §1.2 tripwires | teams self-host the hub |
| A native addon / FFI binding | segfault surface + distribution matrix; v2 ships zero native addons | Rust arrives as a process (`cortexd`), not a module |
| Building NAT traversal ourselves | a decade of edge cases for one feature | consume iroh; self-hosted relay for compliance scopes |
| A self-updater | an unattested code path is an unattested binary | manual upgrade plus `cortexd verify` |
| "One file" | SQLite is `db` + `-wal` + `-shm`; S3 is a transfer medium | say "one directory, one command, one backup file" |
| A hub-only query feature | recall must be the same five arms everywhere | no hub-specific ranking, no "hub mode" in the response |
| Claiming erasure on a hostile device | arithmetic cannot reach a device that does not answer | `non_compliant` + reads refused + contract language |

---

## 11. Worked trace: one scope crossing the boundary

```
2026-06  team:platform, embedded      facts 412k   p95 38 ms   busy 0.02%
2026-09  team:platform, embedded      facts 1.08M  p95 104 ms  busy 0.11%   (H1 fires at 1.0M, 14 d)
         decision memo                build-hub (H1 alone)
2026-10  hub (SQLite), always-on       facts 1.4M   p95 71 ms   busy 0.03%   writes 4/writer-min
                                     (moved host: always-on server, warm page cache)
2026-12  facts 2.6M, writers 7        p95 118 ms  busy 0.71%               (H4 + H2 fire on the SQLite hub)
         decision memo                hub-postgres (H4 ∧ H2)
2027-02  hub (Postgres 16 + pgvector) facts 2.9M   p95 96 ms   exact scan, 384-d, 8.1 GB
         conformance                 40/40, 40/40 controls, 13/13, forbidden 0.000
2027-03  a second team, no Node       R1 = 27 installs blocked
         decision memo                build-cortexd (R1 alone)
2027-05  cortexd 2.1.0               15.1 MB musl, idle 41 MB, cold 78 ms,
                                     bitvector SIMD 3.4 ms/1M rows, PPR 1e-9,
                                     attestation: linux x64 + aarch64, second-runner digest match
         conformance                 40/40 on rust-sqlite, same fixture ids
```

The trace is normative in one respect: **each move was bought by a metric, and the numbers that bought it are the
same numbers the buyer can re-run.** A migration that cannot point at H1, H4/H2 or R1 is a preference, and
preferences do not get to change the engine.
