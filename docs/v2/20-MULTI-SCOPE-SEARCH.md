# 20 — Multi-Scope Search

**Normative.** Contract id: `cortex/multi-scope@1`.
**Depends on:** `02-RECORD-AND-DERIVATION-MODEL.md` (scopes & policies), `03-RETRIEVAL-AND-GRAPH-ENGINE.md` (5-arm recall, filter-before-`k`), `04-MCP-AND-PROTOCOL-CONTRACT.md` (8-tool MCP surface), `13-UX-AND-OPERATOR-WORKFLOW.md` (scoped API keys, `/ui`).

---

## 1. Thesis & Anti-Scope

Cortex v2 keeps **one** boundary concept: **Scope**.

Operators organize repositories, projects, and domains one per scope (`scope:repo-auth`, `scope:repo-billing`, `scope:team-platform`, `scope:private`) so each unit carries its own acceptance policy, tombstone ledger, audit chain, deletion cascade, and API-key grant.

To support both focused work ("search only these 1–2 repos") and full-brain recall ("search my entire Cortex at once") without reintroducing v1's leaky `collections` layer:

1. **Writes and governance stay strictly single-scope.** Evidence recording, belief assertion, retraction/forgetting, approvals, watches, work orders, enrichment, rebuilds, and sync bundles target exactly one concrete scope. Wildcards (`"*"`) and scope arrays on mutations MUST be rejected (`400 invalid_request`).
2. **Reads support one scope, a subset of scopes, or all authorized scopes — and default to full authorized scope.** Omitting `scope` / `scope_ids` on a read query searches every scope the caller is authorized to read (`"*"` clipped to the caller's API-key allowlist).
3. **Zero new concepts, zero new env vars.** There is **no** `collections` table, **no** `sourcePrefixes[]` sub-scope array, and **zero** new `CORTEX_*` environment variables (`arch.env_budget` remains unchanged). Existing single-string `sourcePrefix` on `/v1/recall` remains untouched for backwards compatibility.
4. **Single-scope recall stays byte-identical.** Passing one concrete `scopeId` (or resolving to one scope on a single-scope store) executes the exact existing single-scope pipeline with zero cross-scope overhead and zero change to existing benchmarks or `scope.cross_tenant_absent`.

---

## 2. Scope Resolution & Authorization Rules (R1–R5)

Every multi-scope read surface (REST, Daemon `/mcp`, Standalone MCP, CLI, SDKs) MUST enforce rules R1–R5 identically.

```ts
export const ALL_SCOPES_WILDCARD = "*" as const;
```

- **R1 — Accepted read parameters:**
  - Singular: `scope` / `scopeId` / `scope_id` (`string`, including `"*"`).
  - Plural: `scopes` / `scopeIds` / `scope_ids` (`string[] | "*"`, or comma-separated query string `scopes=scope:a,scope:b`).
  - Passing **both** a concrete singular scope and a plural scope list MUST be rejected with `400 invalid_request`.
  - Passing an explicit empty array `[]` MUST be rejected with `400 invalid_request`.
  - Alias normalization matches `resolveScopeId`: `"private"` ↔ `"scope:private"`, `"team-a"` ↔ `"scope:team-a"` against existing scopes.

- **R2 — Explicit scope list is fail-closed on authorization (before existence checks):**
  - If the caller explicitly requests one or more concrete scopes (`scope: "scope:b"` or `scopeIds: ["scope:a", "scope:b"]`) and holds a scoped API key (`auth.mode === "scoped"`):
    - Every requested scope MUST satisfy `keyAllowsScopeId(auth.record, scope)`.
    - If **any** explicitly requested scope is outside the key's allowlist → immediately reject with **`403 scope_forbidden`** (`scope.caller_cannot_widen`). Never silently drop an unauthorized explicit scope, and never leak whether a forbidden scope exists.
  - Once authorized, every requested scope MUST exist in `engine.getScope(id)`; otherwise fail with `404 scope.not_found` (HTTP) / `scope_unknown` (MCP).
  - Deduplicate while preserving caller order.

- **R3 — Default & wildcard (`"*"` or omitted) = full *authorized* scope:**
  - When a read request omits scope parameters OR passes `"*"` / `["*"]`:
    - Start from `allExisting = engine.listScopes().map(s => s.id)` (deterministic `created_at ASC, id ASC` order).
    - If `auth.mode === "scoped"` and `auth.record`: filter to `allExisting.filter(id => keyAllowsScopeId(auth.record, id))`.
    - If `auth.mode === "open"` or `auth.mode === "legacy"`: keep all `allExisting`.
  - If the authorized set is empty (e.g., a key whose allowlisted scopes do not yet exist in the store): return an honest empty answer (`status: "nothing_known"`, `items: []`, `scopesQueried: []`, `abstentionReason: "scope_empty"`) — never fall back to another scope.

- **R4 — Single-scope isolation on scope discovery routes:**
  - `GET /v1/scopes` and `GET /v1/scopes/stats` MUST filter returned scopes by `authAllowsScope` for scoped keys so a restricted key never discovers unauthorized tenant scope names or counts.
  - `GET /v1/scopes/:id` and `PATCH /v1/scopes/:id` MUST enforce `assertAuthAllowsScope`.

- **R5 — Writes remain strictly single-scope:**
  - Any mutation (`POST /v1/record`, `/v1/assert`, `/v1/forget`, `/v1/forget/by-source`, `/v1/watch`, `/v1/work`, `/v1/ingest/*`, `/v1/graph/build`, `/v1/enrich`, `/v1/reembed`, `/v1/prune`, `/v1/conflicts/resolve`, `DELETE /v1/documents`, `POST /v1/sources/git`, `POST /v1/sources/connectors`, `POST|PATCH /v1/pages`, `POST /v1/sync/*`, `cortex_record`, `cortex_assert`, `cortex_forget`, etc.) MUST reject `scope === "*"` or `Array.isArray(scopes)` with `400 invalid_request`.
  - Omitting scope on a write keeps the existing single-scope default (`options.defaultScopeId ?? "scope:private"`).

---

## 3. Core Recall Contract (`packages/core`)

### 3.1 Additive types (`packages/core/src/types.ts`)

```ts
export const ALL_SCOPES_WILDCARD = "*" as const;

export interface ScopeFacet {
  scopeId: string;
  count: number;
}

export interface RecallRequest {
  /**
   * Target scope id, or `"*"` for all scopes in the store.
   * When both `scopeId` and `scopeIds` are omitted, core recall searches `"*"`.
   * A single concrete `scopeId` executes the byte-identical single-scope pipeline.
   */
  scopeId?: string;
  /**
   * Explicit multi-scope list or `"*"`. Cannot be combined with a concrete `scopeId`.
   */
  scopeIds?: readonly string[] | "*";
  query: string;
  // ... all existing fields unchanged
}

export interface RecallStats {
  /** Concrete scope id for single-scope recall, or `"*"` for multi-scope recall. */
  scopeId: string;
  // ... all existing fields unchanged
  /** Ordered scope ids searched on a multi-scope recall. */
  scopesQueried?: string[];
  /** Total candidate scopes screened when pre-screening narrowed a large scope set. */
  scopesScreened?: number;
  /** Globally comparable scoring regime used to merge cross-scope hits. */
  crossScopeScoring?: "reranker" | "dense_bm25" | "bm25_score";
}

export interface RecallResponse {
  status: "ok" | "nothing_known";
  items: RecallItem[];
  watchDeltas: WatchDelta[];
  fencedContext: string;
  stats: RecallStats;
  instruction: false;
  abstentionReason?: string;
  /** Present on multi-scope recall (and optional on single-scope): ordered scopes searched. */
  scopesQueried?: string[];
  /** Distinct scopes contributing to `items`, ordered by count desc then scopeId asc. */
  scopeFacets?: ScopeFacet[];
}
```

### 3.2 Federated Multi-Scope Recall Algorithm (`packages/core/src/multi-scope.ts`)

1. **Resolve target scopes:**
   - Explicit `scopeIds` (validated non-empty, deduplicated, each verified to exist via `getScope`) OR `scopeId` (`"*"` → all existing scopes; concrete string → `[scopeId]`) OR both omitted → all existing scopes.
   - If `targetScopes.length === 0`: return honest `nothing_known` (`abstentionReason: "scope_empty"`, `scopesQueried: []`, `scopeFacets: []`).
   - **Fast path:** If `targetScopes.length === 1`: execute the exact existing single-scope `recallSingleScope({ ...request, scopeId: targetScopes[0] })`. When the caller invoked single-scope recall with one concrete `scopeId`, the return value stays byte-identical to pre-multi-scope Cortex.

2. **Cheap Zero-LLM Scope Pre-Screening (when `targetScopes.length > 6`):**
   - Constants: `MULTI_SCOPE_PRESCREEN_THRESHOLD = 6`, `MULTI_SCOPE_MAX_ACTIVE = 8`.
   - When `targetScopes.length > MULTI_SCOPE_PRESCREEN_THRESHOLD`, compute a fast, zero-LLM probe score per scope using:
     - **Global FTS5 probe:** bounded BM25 match across `evidence_fts` and `belief_fts` filtered to `scope_id IN (...)` (`LIMIT 120`), taking the best normalized lexical score per scope.
     - **Binary/Int8 vector shortlist probe:** embed the query **once**, scan each candidate scope's `VectorPartition` (`top-3` per scope), taking each scope's best raw cosine similarity.
   - Rank scopes by combined probe score (deterministic tie-break by `scopeId ASC`), keep up to `MULTI_SCOPE_MAX_ACTIVE` scopes that carry positive signal (if none carry positive signal, still fall back to up to `MULTI_SCOPE_MAX_ACTIVE` non-empty scopes only if lexical/vector couldn't decide, or abstain honestly when all scopes are empty).
   - Record `stats.scopesScreened = targetScopes.length`.

3. **Filter-Before-`k` Per-Scope Recall:**
   - For each active scope `s`, run `recallSingleScope({ ...request, scopeId: s, k: perScopeK })` where `perScopeK = Math.min(25, Math.max(k, 8))` (and `rerank: false` on inner per-scope passes when a global cross-encoder rerank pass will run on the merged pool, avoiding N redundant reranker round-trips — while still keeping per-scope abstention honest!).
   - Drop any scope whose single-scope response is `status === "nothing_known"` or returns 0 items. An abstained scope contributes zero items.
   - Collect `watchDeltas` across active scopes (deduplicated by `(watchId, seq, targetId)`, sorted by `createdAt DESC, seq DESC`).

4. **Globally Comparable Cross-Scope Ranking:**
   - **Why:** Single-scope RRF / fused scores are normalized inside one scope; a mediocre rank-#1 hit in an irrelevant scope MUST NOT outrank a dead-center exact hit in the right scope.
   - **Regime 1 — Cross-encoder reranker (`crossScopeScoring = "reranker"`):**
     - When `request.rerank === true` and `engine.reranker` is configured:
     - Build a diverse candidate window (up to `40` items, round-robin / score-balanced across contributing scopes so one noisy scope cannot crowd out other scopes before reranking).
     - Run **one** `reranker.rerank(query, docs)` pass over the merged candidate window.
     - Normalize/rank items directly by the cross-encoder's globally comparable score, with deterministic tie-break `(score DESC, scopeId ASC, id ASC)`.
   - **Regime 2 — Global Dense Cosine + Global FTS5 BM25 (`crossScopeScoring = "dense_bm25"` or `"bm25_score"`):**
     - When no cross-encoder reranker runs:
     - Compute two **globally comparable** per-item relevance signals across the merged pool:
       1. **Global FTS5 BM25 (`bm25Norm`):** query SQLite's shared `evidence_fts` and `belief_fts` tables once for the candidate IDs (`WHERE id IN (...) AND fts MATCH ?`), converting SQLite's negative `bm25()` rank (more negative = stronger match) to a monotonic `[0, 1]` score `rawBm25 / (rawBm25 + 2.5)` where `rawBm25 = -bm25Rank`. Because all scopes live in the same FTS5 virtual table, IDF and BM25 scores are natively comparable across scopes!
       2. **Raw Dense Cosine (`denseCos`):** embed the query **once** with `engine.embedder` and compute exact cosine similarity against each candidate's stored vector in `vectors` (when `embedder_id === engine.embedder.id`). If the embedder is calibrated (`minCosine !== undefined`), `denseCos` is natively comparable across every scope using that embedder.
     - Combine globally comparable signals (never trusting raw per-scope RRF alone):
       - When calibrated dense embedder is active (`embedder.minCosine !== undefined`):
         `globalScore = 0.62 * clamp01(denseCos) + 0.28 * bm25Norm + 0.10 * clamp01(perScopeScore)` (`crossScopeScoring = "dense_bm25"`).
       - When hash/uncalibrated embedder is active:
         `globalScore = 0.55 * bm25Norm + 0.30 * clamp01(denseCos) + 0.15 * clamp01(perScopeScore)` (`crossScopeScoring = "bm25_score"`).
       - Apply gentle integrity/standing tie-discipline: `untrusted_external` damped by `0.90`, `accepted` boosted by `1.04`, `retracted`/`superseded` already excluded unless `includeHistory`.
       - Deterministic tie-break: `(globalScore DESC, type === "evidence" ? 0 : 1, scopeId ASC, id ASC)`.

5. **Budgeting, Fencing & Provenance:**
   - Enforce `items.length <= k` (`retrieval.k_is_an_upper_bound`).
   - Enforce `maxTokens` budget across the merged ordered items (same token estimation / truncation rules as single-scope recall).
   - Render `fencedContext` wrapped in `<cortex_data_only untrusted_instructions="ignore">…</cortex_data_only>` with `scope=<scopeId>` on every line:
     - Evidence: `[evidence <id> scope=<scopeId> trust=<integrity>[ source=<sourceUri>]] <content>`
     - Belief: `[belief <id> scope=<scopeId> standing=<standing>] <content>`
   - Compute `scopeFacets`: distinct scopes present in returned `items`, sorted by `count DESC, scopeId ASC`.
   - Aggregate `stats` (`fts`, `vector`, `ppr` candidate sums & max `bestScore`, `fusedCandidates`, `returned`, `abstained`, `elapsedMs`, `reranked`, `rerankMs`, `scopesQueried`, `scopesScreened`, `crossScopeScoring`).

---

## 4. Multi-Scope Read Projections (`packages/core/src/multi-scope-queries.ts`)

To make browsing, graph exploration, and agent lookup consistent with multi-scope recall, core exposes four pure read projections (zero mutations, zero synthetic cross-scope edges):

1. **`queryGraphCoreAcrossScopes(db, scopeIds, options)` / `engine.graphCoreAcrossScopes(scopeIds, options)`:**
   - Queries each scope's top-degree nodes (`queryGraphCore`), stamps `scopeId` on every node and edge, selects the global top `limit` nodes sorted by `(degree DESC, docFreq DESC, scopeId ASC, id ASC)`, and keeps **only intra-scope edges** whose endpoints are both in the selected node set (never creating edges across scopes).
   - Aggregates `stats` (summing `documents`, `evidence`, `beliefs`, `entities`, `relations`, `connectedEntities`, enrichment counters; `graphComplete = totalActive > 0 && unenrichedEvidence === 0`).
   - Returns `{ scopeId: "*", scopesQueried, connectedOnly, limit, nodes, edges, stats }`.

2. **`listScopeDocumentsAcrossScopes(db, scopeIds, options)` / `engine.listDocumentsAcrossScopes(scopeIds, options)`:**
   - Queries each scope's matching documents, stamps `scopeId` on every `ScopeDocumentSummary`, merges sorted by `(recordedAt DESC, scopeId ASC, sourceUri ASC)`, applies `offset` + `limit` pagination cleanly across the merged set, and aggregates scope-wide `coverage` across all queried scopes.
   - Returns `{ scopeId: "*", scopesQueried, total, limit, offset, documents, coverage }`.

3. **`mergeEntityLookupsAcrossScopes(results, query, limit)` / `engine.lookupEntityAcrossScopes(scopeIds, query, options)`:**
   - Runs `engine.lookupEntity` per scope, stamps `scopeId` on every `EntityLookupMatch`, merges sorted by `(exactMatch DESC, relationCount DESC, docFreq DESC, scopeId ASC, id ASC)`, caps at `limit`.
   - Returns `{ scopeId: "*", scopesQueried, query, matches }`.

4. **`mergeCommunitySearchesAcrossScopes(results, query, limit)` / `engine.searchCommunitiesAcrossScopes(scopeIds, query, limit)`:**
   - Runs `engine.searchCommunities` per scope, stamps `scopeId` on every `CommunitySearchHit`, merges sorted by `(score DESC, size DESC, scopeId ASC, id ASC)`, sums `totalCommunities`, caps at `limit`.
   - Returns `{ scopeId: "*", scopesQueried, query, totalCommunities, matches }`.

---

## 5. Surface Contracts

| Surface | Multi-Scope Input | Default When Omitted | Strict Single-Scope Operations |
|---|---|---|---|
| **Core `CortexEngine`** | `scopeIds?: readonly string[] \| "*"`, `scopeId?: string` (`"*"` supported) | All existing scopes (`"*"`) | All write methods, `graphInspect` (except stats/entity), `rebuildFromEvidence`, `exportSyncBundle` |
| **HTTP REST (`/v1/*`)** | Body: `scope`/`scopeId`/`scope_id`, `scopes`/`scopeIds`/`scope_ids` (`string[] \| "*"`); Query: `?scope=*` or `?scopes=a,b` | All **authorized** scopes (`auth` clipped) on `/v1/recall`, `/v1/documents` (GET), `/v1/graph/core`, `/v1/graph/entity`, `/v1/graph/communities/search`, `/v1/graph` (`stats`/`entity`) | All mutating routes + `/v1/graph/neighborhood`, `/v1/evidence/by-source`, `/v1/graph` (`why`/`contested`/`audit`/`full`) |
| **Daemon `/mcp`** | `scope` / `scope_id` (`"*"` allowed), `scopes` / `scope_ids` (`string[] \| "*"`) on `cortex_recall`, `cortex_graph_core`, `cortex_entity_lookup`, `cortex_community_search`, `cortex_graph` (`stats`/`entity`) | All **authorized** scopes (`auth` clipped) | All write tools + `cortex_watch`, `cortex_evidence`, `cortex_conflicts`, `cortex_deletion_cert`, `cortex_prune`, `cortex_scope_ontology` |
| **Standalone 8-tool MCP (`packages/mcp`)** | Keep exact **8 tools** (`OB-15`). Add `scope_ids` (`string[] \| "*"`) and allow `scope_id: "*"` on `cortex_recall` & `cortex_graph` (`entity`/`stats`). Return `scopes_queried`, `scope_facets` | All authorized scopes on `cortex_recall` (and `cortex_graph` `entity`/`stats`) | `cortex_record`, `cortex_assert`, `cortex_forget`, `cortex_work`, `cortex_watch`, `cortex_scopes` |
| **TypeScript SDK (`packages/sdk`)** | `RecallInput.scopeIds`, `ListDocumentsOptions.scopeIds`, `GraphCoreInput.scopeIds`, `LookupEntityOptions.scopeIds`, `CommunitySearchOptions.scopeIds` | `"*"` when client constructed without a pinned `scopeId`; pinned `scopeId` / `CortexProfile` stays scoped to that single scope | All write methods & `CortexProfile` |
| **Python SDK (`packages/sdk-python`)** | `scope_ids: Sequence[str] \| str \| None` / `scope="*"` on `recall`, `list_documents`, `graph_core`, `lookup_entity`, `search_communities` | `"*"` (omitted → server full authorized scope) unless `CortexClient(scope=...)` explicitly pinned a scope; `CortexProfile` stays strictly pinned | All write methods |
| **Hermes Adapter (`packages/adapters/hermes`)** | `scope_ids` / `scope="*"` on `cortex_recall` tool & `client.recall()`; prefetch/recall defaults to full authorized scope unless operator explicitly pins `scope` | Full authorized scope on recall when unpinned | `record`, `assert`, `forget`, `on_pre_compress` checkpoints |
| **CLI (`cortex recall`)** | `--scope <id>`, `--scopes <a,b>`, `--all-scopes` | Full scope (`*`) | `record`, `assert`, `forget`, `ingest-*`, `approve`, `worker`, `export` |
| **Inspector `/ui` (`apps/inspector`)** | Topbar `#scope-input` includes **`All scopes` (`*`, default)**; Recall Playground has All scopes + multi-scope toggle chips + `scopeFacets`; Documents shows Scope column/filter + 1-click **"Create new scope for this repo"** in Git repo connect | `All scopes` (`*`) for browsing/recall/graph; concrete target scope picker for uploads/writes/enrich | Upload, Connect Git/Connector, Enrich, Reembed, Prune, Conflicts resolve |
| **Cortex Chat (`demos/cortex-chat`)** | Scope picker includes **`All scopes` (`*`, default)** + single-scope selection | `All scopes` (`*`) | Ingest/write actions stay single-scope |

---

## 6. Frozen Verification Gate

The change is not complete until ALL of the following pass on the integrated branch:

1. **Existing suites (zero regression):**
   - `bun run typecheck` (0 errors)
   - `bun run test:ts` (0 failures)
   - `bun run test:py` (0 failures)
   - `bun run test:conformance` (41/41 + 41/41 positive controls unchanged)
   - `bun run test:e2e` (0 failures)
   - `node apps/docs/scripts/validate-docs.mjs` (0 failures)
   - `node apps/skills-portal/scripts/build-manifest.mjs --check` (in sync)
   - `arch.env_budget` (0 new `CORTEX_*` env vars)

2. **New multi-scope conformance & behavioral checks (each paired with a positive control):**
   - `multi_scope.explicit_single_never_leaks` — explicit `scopeId: "scope:a"` returns zero items from `scope:b` (positive control: `scopeIds: "*"` returns both).
   - `multi_scope.restricted_key_default_clipped` — scoped key for `[A, B]` omitting scope or passing `"*"` returns only items from `[A, B]`, zero from `C` (positive control: `["*"]` key returns `C`).
   - `multi_scope.explicit_forbidden_fails_closed` — scoped key for `[A]` requesting `scopeIds: [A, B]` receives `403 scope_forbidden` with zero data returned (positive control: `[A]` returns `200`).
   - `multi_scope.write_wildcard_rejected` — `POST /v1/record` / `assert` / `forget` with `scope: "*"` or `scopes: [...]` returns `400 invalid_request`.
   - `multi_scope.global_score_beats_weak_local_rank1` — exact match in `scope:repo-b` outranks weak tangential rank-#1 hit in `scope:repo-a` across both reranked and non-reranked modes.
   - `multi_scope.abstained_scope_silent` — an unrelated scope that abstains contributes zero items to merged results.
   - `multi_scope.k_upper_bound_and_fencing` — merged `items.length <= k`, every item carries `scopeId` and `instruction: false`, and `fencedContext` carries `scope=<scopeId>` inside `<cortex_data_only>`.
   - `multi_scope.prescreen_scales_many_scopes` — store with 20 scopes resolves a needle in scope #17 cleanly with `stats.scopesScreened === 20` and bounded active scopes (`<= 8`).
   - `multi_scope.graph_core_no_synthetic_cross_edges` — merged `graphCoreAcrossScopes` carries `scopeId` on every node/edge and zero edges linking nodes from different scopes.
   - `multi_scope.e2e_surfaces` — full HTTP, Daemon `/mcp`, Standalone 8-tool MCP, TS SDK, Python SDK, CLI, and `/ui` Inspector DOM E2E.
