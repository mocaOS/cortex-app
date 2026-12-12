# 21 — Production Recall Performance, Streaming v1 Import, Hermes Resilience & Service Lifecycle

**Normative.** Contract id: `cortex/perf-ops@1`.
**Depends on:** `03-RETRIEVAL-AND-GRAPH-ENGINE.md`, `07-MIGRATION-V1-TO-V2.md`, `13-UX-AND-OPERATOR-WORKFLOW.md`, `20-MULTI-SCOPE-SEARCH.md`.
**Constraint:** **Zero new `CORTEX_*` environment variables** (`arch.env_budget` remains strictly unchanged).

---

## 1. Recall Latency, Phase Timings & `/health` (`P1`)

### 1.1 Two-Stage Derived-Vector Scans
`evidence_context`, `triple_vectors`, and `entity_vectors` MUST scan in two stages instead of projecting 8 KiB float BLOBs for every in-scope row:
1. Scan `(id, binary)` over the scope/embedder/dim partition (backed by `idx_evidence_context_scan`, `idx_triple_vectors_scope`, and `idx_entity_vectors_scan`), shortlist by Hamming distance.
2. Fetch `float` BLOBs ONLY for the shortlisted IDs (`WHERE id IN (...)`) and rescore exact cosine.

### 1.2 Visibility Projections, Missing Indexes, Pragmas & Caches
- **Visibility maps:** `recallPipeline` MUST project lightweight visibility columns (omitting `content`, `media_json`, `metadata_json`, `signature`) and cache already-materialized default live visibility maps per scope behind a 1-row PK `scope_change_epochs` trigger table (tracking only `evidence`, `beliefs`, `entities`, `entity_aliases` so `api_keys` usage updates and `traversal_traces` writes never bust warm recall caches) plus `PRAGMA data_version` for cross-connection commits. Full rows are loaded by PK only for returned items.
- **Missing indexes & bounded PPR arms:**
  - `idx_entity_links_scope_subject ON entity_links(scope_id, subject_id)`
  - `idx_derivations_scope_parent ON derivations(scope_id, parent_id)`
  - `idx_beliefs_scope_claim_seq ON beliefs(scope_id, claim_key, seq)`
  - `idx_beliefs_scope_normclaim_seq ON beliefs(scope_id, normalized_claim, seq)`
  - Partial dispute indexes `idx_beliefs_scope_contested` (`standing = 'contested' AND expired_at IS NULL`) and `idx_beliefs_scope_contradicts` (`metadata_json IS NOT NULL AND instr(metadata_json, 'contradictsBeliefIds') > 0 AND standing NOT IN ('retracted', 'superseded') AND expired_at IS NULL`), replacing unindexed `metadata_json LIKE` full-scope scans in `findContestedSiblingEvidence` alongside bounded anchor discovery (`512` rows), query-gated capped claim-key lookups (`<= 64`, `ORDER BY seq ASC`), subject-keyed `idx_entity_links_scope_subject` seeks (eliminating `SELECT DISTINCT entity_id` full-scope scans and hub-entity fanout), and per-form exact seeks in `claimKeyHits`.
  - `idx_auto_ent_name_weight`, `idx_auto_ent_owner_weight`, `idx_subject_mentions_entity_order_v2`, `idx_synonym_edges_a_cos`/`_b_cos`, `idx_semantic_gain_src_gain`/`_dst_gain`
  - SQL `LIMIT`s on `entity_links`, `derivations` and `subject_mentions`; `relations`, `synonym_edges` and `semantic_gain_edges` `OR` queries split into bounded indexed arms.
- **Bounded mention SQL:** `listSubjectMentionsByEntity` MUST enforce a SQL `LIMIT` rather than materializing every mention row and slicing in JS.
- **Lazy `int8` partition:** `hydrateVectorIndex()` MUST NOT load or allocate `Int8Array` mirrors when exact float vectors are available from SQLite.
- **SQLite pragmas (`sqlite.ts`):** `PRAGMA cache_size = -65536` (64 MiB), `PRAGMA mmap_size = 268435456` (256 MiB), `PRAGMA wal_autocheckpoint = 2000`.
- **LRU caches:**
  - `evidencePlaintextCache`: true insertion-order LRU eviction instead of clearing 100% of cached entries on cap overflow.
  - `loadScopeKnownEntities`: memoized per scope watermark.
  - Query-embedding LRU (`256` entries, keyed by `embedder.id + text`).
  - Rerank-score LRU (`512` entries, keyed by `reranker.id + queryHash + docHash`) so repeated queries reuse cross-encoder scores safely.

### 1.3 Additive `RecallPhaseStats` (`RecallStats.phases`)
```ts
export interface RecallPhaseStats {
  visibilityMs?: number;
  embedMs?: number;
  ftsMs?: number;
  vectorMs?: number;
  contextMs?: number;
  tripleMs?: number;
  pprMs?: number;
  propositionLiftMs?: number;
  fusionMs?: number;
  rerankHttpMs?: number;
  chainScoringMs?: number;
  excerptMs?: number;
  decryptMs?: number;
  dbMs?: number;
  embedCacheHit?: boolean;
  rerankCacheHits?: number;
}
```
All fields are optional and additive on `RecallStats.phases?: RecallPhaseStats` so existing consumers and snapshots stay backwards-compatible, and MUST be emitted consistently on both single-scope and multi-scope (`"*"` / `scopeIds`) recall.

### 1.4 Pure Read-Only, Fast `GET /health`
- `traversal_traces` adds an indexed `beyond_reachability INTEGER NOT NULL DEFAULT 0` column (safely migrated on legacy DBs), replacing the unindexed `LIKE '%beyond_reachability%'` table scan.
- `GET /health` authenticates with `recordUsage: false` so health probes NEVER execute `UPDATE api_keys` or acquire a SQLite WAL write lock.
- `/health` splits store counts (`scopes`, `evidence`, `beliefs`, `gainEdges`, `evidenceLinks`, `subjectMentions`, `claimFacets` on O(1) `(dataVersion, auditMaxSeq, scopeCount, enrichment MAX(rowid))` watermarks with a coarse 5-minute safety net for non-audited mid-table shrinks — zero 5 s periodic recounts) from `abstentions` (on `(dataVersion, auditMaxSeq, traceMaxRowid)`), so a recall writing to `traversal_traces` never forces a store-wide recount.

---

## 2. Streaming, Batched, Checkpointed `import-v1` & Embedder Safety (`P2`)

### 2.1 Indexed Belief Lookups
`activeBeliefsByClaim` and `activeBeliefsByNormalizedClaim` MUST use the covering indexes `(scope_id, claim_key, seq)` and `(scope_id, normalized_claim, seq)` (via `UNION ALL` instead of unindexable `OR` + `ORDER BY seq`), eliminating per-assertion full-scope `beliefs` scans. `activeWatches` MUST short-circuit before `tokenSet(content)` when no watches exist.

### 2.2 Streaming Archive Reader & Compact Stream Metadata
- `packages/core/src/v1.ts` provides a streaming reader (`readV1Manifest`, `streamV1Section`) reading ZIP central directory offsets (supporting Zip64 EOCD) and inflating one entry at a time line-by-line via `zlib.createInflateRaw()` — stripping unused v1 `embedding` float arrays on parse unless explicitly kept.
- `import-v1` MUST NOT store multi-megabyte raw NDJSON streams as evidence plaintext. Each stream records a compact provenance evidence entry carrying `sha256`, `bytes`, `records`, and `fileName`.
- `--dry-run` counts records by streaming without materializing parsed object arrays in heap.

### 2.3 Batched Transactions & Resumable Checkpoints
- Phases run in order (`documents → chunks → entities → relationships → communities → retired`) in bounded `500`-row batches using `recordEvidenceBatch` / `assertBeliefBatch` inside transactions, deferring `recomputeScopeDegrees` to once at the end of the relations phase.
- Additive `import_checkpoints(import_id, scope_id, phase, cursor, rows_done, updated_at)` persists progress atomically per batch so re-running an interrupted import resumes cleanly from the last completed cursor without repeating finished work.

### 2.4 Fail-Closed Embedder Safety & `--env-file`
- `import-v1` reads BOTH `manifest.embedding_model` and `manifest.embedding_dimension` AND inspects existing vectors in the target scope.
- When the archive manifest or existing scope declares a non-hash embedding model/dimension, and the active embedder is the default zero-config hash fallback (`cortex-ngram-hash-v2@256`), `import-v1` MUST fail closed (`v1_import.embedder_mismatch`) with actionable remediation instructions (`--env-file <path>` or matching `CORTEX_EMBEDDING_*`), unless the caller explicitly passes `--allow-default-embedder` (or `--dry-run`).
- CLI adds `--env-file <path>` (a CLI flag, zero new `CORTEX_*` env vars), prints active DB path + embedder ID/dim + tier, and warns when a daemon is reachable or may concurrently write the same SQLite DB.

---

## 3. Hermes MemoryProvider Circuit Breaker & Bounded Prefetch (`P3`)

- Per-instance HTTP circuit breaker on `CortexClient` (`closed | open | half_open`, monotonic backoff `30s → 60s → 120s`, `1.5s` `/health` half-open probe). HTTP error responses (`status is not None`) prove the daemon is reachable and do NOT trip the breaker.
- Ambient `prefetch()` / `queue_prefetch()` pass `allow_cli=False` and `timeout_ceiling_s=2.0` — NEVER spawning a cold-start CLI subprocess during Hermes's 8 s prefetch budget. A read timeout under a tightened `timeout_ceiling_s` budget raises `code="timeout"` and cools down per-query without tripping the shared breaker (so explicit `cortex_recall` calls keep working), while connection refused, DNS errors, and full-budget timeouts still open the breaker and surface the concise `last_error` cause. Explicit tools and writes retain existing loopback fallback; `on_pre_compress(require_checkpoint=True)` still fails closed.
- `queue_prefetch` enforces single-flight deduplication (`_prefetch_inflight`, max `1` in-flight, `15s` negative failure TTL, guaranteed `finally` release) so down daemons never stack stuck threads.
- `recall_status()` and `hermes cortex status --json` expose `transport`, `daemon_reachable`, `circuit_state`, `circuit_open_until`, `circuit_retry_in_s`, `reachability_probed`, `last_error`, and `last_error_code`, keeping recall errors separate from background write errors; config-only human status labels unprobed fields clearly as `not probed`.

---

## 4. Service Lifecycle & Operations (`P4`)

- `cortex service install|status|uninstall` renders the platform supervisor. On Linux it generates `~/.config/systemd/user/cortex.service` with an **absolute** interpreter path (`process.execPath`), explicit `Environment=PATH=<interpDir>:/usr/local/bin:/usr/bin:/bin`, `EnvironmentFile=-%h/.config/cortex/cortex.env`, `Restart=on-failure`, `WantedBy=default.target`, runtime path validation at install time, and `systemctl --user enable --now` (or clear manual activation instructions when the user bus is absent). On macOS it generates `~/Library/LaunchAgents/eco.cortex.cortex.plist` with `0600` permissions; launchd has no `EnvironmentFile=` equivalent, so env-file values are loaded at install time into the plist's `EnvironmentVariables` and printed as `[REDACTED]` on `--dry-run`/`--json` while the installed plist keeps the real secrets.
- `cortex serve` honors existing `CORTEX_HOST` and `CORTEX_PORT` (already in `.env.example`) when flags are omitted and maps `EADDRINUSE` to a clear message.
- Setup and migration docs/skills accurately document the shipped CLI commands, stopping the daemon before offline imports, `--env-file`, and systemd/launchd user service setup.
