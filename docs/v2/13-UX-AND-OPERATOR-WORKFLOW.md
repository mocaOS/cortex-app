# 13 — Operator UX, Uncapped Graph, Scoped Keys & Agentic Research

Status: Canonical implementation specification for Waves 16–20.

## 1. Why this specification exists

Cortex v2 already proved the engine: SQLite/FTS5 + HippoRAG-2 PPR + Ed25519 provenance + value-keyed tombstones + MemoRepair cascade + MCP `2026-07-28`, converging above 92 on the 6-pillar benchmark. Yet hands-on evaluation against real 1,614-document production workloads and production integrations surfaced six operator-facing gaps where v2 felt worse than v1:

1. **Cluttered, multi-colored UI.** The `/ui` surface exposed too many raw internal diagnostics at once, used too many competing status colors, and omitted the official Cortex brand banner. Real operators want a calm, monochrome interface with a single restrained orange accent and progressive disclosure.
2. **Wrong onboarding order.** After installation, **Documents & Sources** (file upload, browsable uploaded document list, and GitHub repository auto-ingest) is Step 1 — not an empty graph canvas. Without ingested documents, the graph is empty.
3. **Artificially capped graph promotion + disconnected dots.** Showing `maxEntities` / `maxRelations` caps makes operators feel data is silently missing. Meanwhile, sending 50,000 raw nodes in one `/v1/graph` response stalls the browser and renders disconnected dots instead of a navigable graph. The graph must promote **all** clean entities/relations without arbitrary caps, while the explorer loads a **snappy core subgraph** (highest-degree connected entities *with real weighted edges*), defaults to **Connected only**, supports **instant entity search**, and **expands neighborhoods on click**.
4. **Missing Scoped API Key management.** Real institutional and community deployments mint multiple keys with explicit least-privilege roles: public read-only keys (`cortex_ro_*`), ingest/submission keys (`cortex_in_*`), agent read-write keys (`cortex_rw_*`), and admin keys (`cortex_ad_*`) that can rotate per-member or per-agent keys. API key creation and copyable MCP/CLI snippets must be first-class in `/ui` and HTTP/MCP.
5. **No first-class GitHub repository auto-ingest in the daemon/UI.** Connecting one or more GitHub repositories (with branch, glob filters, optional PAT, manual sync, and periodic auto-sync) is a primary workflow for engineering teams and documentation swarms.
6. **Weak chat / deep research synthesis.** A single-pass recall without conversation history fails follow-up pronouns ("tell me everything you know about him"), gets polluted by tiny caption/separator chunks and garbled PDF streams, and crowds out diverse documents with repeated chunks of one transcript. Real chat and deep research require conversation history, cross-encoder reranking, prose-quality filtering, source diversity, fast entity/community lookups, and a multi-step function-calling **Researcher + Streaming Writer** loop.

## 2. Design Principles (Non-Negotiable)

- **Monochrome OKLCh + single orange accent.** Backgrounds, surfaces, borders, text, and muted indicators stay strictly neutral grayscale (chroma `0`), matching Cortex's calm aesthetic. One accent (`#f97316` / OKLCh orange) highlights the primary action and active state. Red is reserved strictly for destructive actions and hard errors.
- **Official Cortex branding.** Display the official Cortex banner (`cortex_banner_white.png`, bundled locally as a `data:image/png;base64` asset under `img-src 'self' data:` — zero external CDN dependency) in the top-left header of `/ui` and `demos/cortex-chat`.
- **Progressive disclosure.** Show only what operators need at each step:
  - **Step 1 — Documents** (default landing view): Upload files/folders, browse/search/delete ingested documents, and connect/sync GitHub repositories.
  - **Step 2 — Graph**: Core connected subgraph with real weighted edges, "Connected only" toggle (ON by default), node-count selector (`50 / 100 / 200 / 350`), instant entity search, click-to-expand neighborhood, and a clean right-hand inspector showing connections and source documents. Simple top-line stats: `Documents · Entities · Relations · Communities`.
  - **Step 3 — API Keys**: Mint, toggle, and revoke scoped keys (`read`, `ingest`, `write`, `admin`) with scope restrictions and copyable MCP / curl / SDK snippets.
  - **Secondary — Advanced** (via compact header icon/link): Cortex v2's governance & assurance surfaces — Curator Approvals & Contested Claims, Recall Playground, Ed25519 Audit Verification, Air-Gap Sync — cleanly organized without cluttering first-time users.
- **No legacy apps ecosystem.** Do not reintroduce v1's `/apps/*` runtime or app store; keep Cortex focused on the knowledge graph, sources, access keys, MCP, and governance.
- **Public OSS hygiene.** Keep all specs, code, tests, and docs strictly free of secrets, private network addresses, or private repository references.

## 3. Architecture & Contracts

### 3.1 Uncapped Graph Promotion & Lazy Graph Explorer (`packages/core`, `packages/cli`)

- **Uncapped promotion (`promoteAutoGraph`)**:
  - Default `maxEntities` and `maxRelations` become uncapped (`undefined` / `0` = promote all clean entities passing `isPromotableAutoName()` and all co-occurrence pairs with `COUNT(*) >= minCooccurrence`, default `2`, with batched SQL execution so 100k+ links complete in seconds without blowing memory).
  - Explicit `maxEntities` / `maxRelations` remain supported as optional API parameters for callers that want a smaller slice, while `/ui` removes the confusing cap inputs completely.
  - Completed ingest and GitHub sync jobs automatically promote new clean entities/relations incrementally.
- **Fast Core Subgraph (`GET /v1/graph/core`)**:
  - Params: `scope`, `limit` (default `120`, max `500`), `connectedOnly` (default `true`).
  - SQL-driven: selects the top `limit` entities ordered by relation degree (and `doc_freq` tiebreaker) where `degree > 0` when `connectedOnly=true`, then fetches **all edges between those selected nodes** (`from_entity_id IN (...) AND to_entity_id IN (...)`), plus lightweight scope stats (`documents`, `evidence`, `beliefs`, `entities`, `relations`, `communities`).
  - Target response size: `< 60 KB`; target latency: `< 100 ms` even on a 50k-entity / 500k-relation graph.
- **Lazy Neighborhood Expansion (`GET /v1/graph/neighborhood`)**:
  - Params: `scope`, `entityId` or `entity` (name), `limit` (default `30`, max `100`), optional `existingIds` (comma-separated, so cross-edges to nodes already on the canvas are also returned).
  - Returns: target entity metadata (`id`, `name`, `kind`, `docFreq`, `relationCount`), top connected neighbor nodes, weighted edges, and up to `8` diverse substantive source documents mentioning the entity.
  - Target latency: `< 30 ms`.
- **Fast Entity & Community Lookup (`GET /v1/graph/entity`, `GET /v1/graph/communities/search`)**:
  - Indexed SQL entity search (exact match first, then substring, ordered by `doc_freq DESC`) returning neighbors + diverse evidence passages.
  - Memoized community search returning matching clusters with `id`, `label`, `size`, `cohesion`, `entityNames`, `evidenceIds`.
  - Full MCP tool parity: `cortex_graph_core`, `cortex_entity_lookup`, `cortex_community_search`.

### 3.2 Documents Browser & GitHub Auto-Ingest (`packages/core`, `packages/feeders`, `packages/cli`)

- **Documents API**:
  - `GET /v1/documents?scope=&q=&sourceType=&limit=50&offset=0`: aggregates active `evidence` grouped by `source_uri` to return real documents (`sourceUri`, `filename`, `title`, `sourceType` (`upload` | `github` | `api`), `format`, `chunkCount`, `totalBytes`, `recordedAt`).
  - `DELETE /v1/documents`: body `{ scopeId, sourceUri, reason? }` retracts every chunk of that document through `forgetBySourcePrefix()` with full tombstone + audit trail.
- **Chunker Coalescing (`packages/feeders/src/chunker.ts`)**:
  - `chunkMarkdown` supports optional `minChars` (default `0` for backwards-compatible diffing; bulk upload & GitHub sync pass `minChars: 450`, `maxChars: 1800`) to coalesce consecutive short paragraphs, metadata lines, and captions inside the same heading section while keeping fenced code blocks atomic.
- **GitHub / Git Connections (`git_connections` table + `packages/feeders/src/github-sync.ts`)**:
  - SQLite table `git_connections`: `id`, `scope_id`, `name`, `repo_url`, `branch`, `globs_json` (default `["**/*.md","**/*.mdx","**/*.txt","**/*.pdf"]`), `token_ciphertext` (AES-256-GCM encrypted using the daemon's key store; never returned in API responses), `auto_sync_minutes` (`0` = manual), `last_commit_sha`, `last_synced_at`, `last_status` (`idle` | `syncing` | `ok` | `error`), `last_error`, `document_count`, `created_at`.
  - Sync engine clones into `<dataDir>/repos/<id>` (shallow / single-branch), pulls incremental updates, hashes files, ingests new/modified files with `sourceUri: "github://<owner>/<repo>/<path>"`, forgets deleted files, promotes Auto-KG entities/relations, and records `last_commit_sha` + `document_count`.
  - HTTP routes: `GET /v1/sources/github`, `POST /v1/sources/github`, `PATCH /v1/sources/github/:id`, `POST /v1/sources/github/:id/sync`, `DELETE /v1/sources/github/:id`.
  - Background scheduler checks connections with `auto_sync_minutes > 0` without blocking requests.
  - `deploy/coolify/Dockerfile.cortex` includes `git` so live container deploys sync repositories out of the box.

### 3.3 Scoped API Keys & Least-Privilege Access (`packages/core/src/api-keys.ts`, `packages/cli/src/auth.ts`)

- **Key Format & Storage (`api_keys` table)**:
  - Prefixed opaque secrets:
    - `read` → `cortex_ro_<48 hex>` (recall, graph, documents list, evidence read, MCP read tools)
    - `ingest` → `cortex_in_<48 hex>` (all `read` + record, batch ingest, dir ingest, GitHub sync)
    - `write` → `cortex_rw_<48 hex>` (all `ingest` + assert, forget, work orders, watches, scopes)
    - `admin` → `cortex_ad_<48 hex>` (all `write` + API key CRUD, curator approvals, GitHub connection CRUD, verification)
  - Stored strictly as `key_hash = sha256(rawKey)` + non-secret `key_prefix` (first 16 chars) for display. The full secret is returned **once** at creation time.
  - Fields: `id`, `name`, `key_prefix`, `key_hash`, `role`, `scopes_json` (`["*"]` or explicit scope IDs), `principal_id`, `is_active`, `request_count`, `last_used_at`, `created_at`, `revoked_at`.
- **Enforcement & Zero-Friction First Run**:
  - Accepts `X-API-Key` or `Authorization: Bearer <key>`.
  - When **zero** active API keys exist in SQLite and `CORTEX_API_KEY` is unset, local/LAN zero-auth mode stays open for easy first-time onboarding.
  - When any API key is presented (or when `CORTEX_API_KEY` is set or enforcement is enabled via active keys + `CORTEX_REQUIRE_API_KEY=on`), the daemon authenticates the key, enforces its role permissions and scope allowlist on both HTTP `/v1/*` and `/mcp`, and updates `last_used_at` + `request_count`.
  - HTTP routes: `GET /v1/keys`, `POST /v1/keys`, `PATCH /v1/keys/:id` (enable/disable/rename/update scopes), `DELETE /v1/keys/:id` (revoke/delete).
  - Supports the real-world institutional pattern cleanly: one `cortex_ro_` key for public apps/readers, one `cortex_rw_` key for automated submission/management pipelines, one `cortex_ad_` key for programmatic per-member/per-agent key minting & rotation.

### 3.4 Multi-Turn Agentic Research & Retrieval Quality (`packages/core`, `demos/cortex-chat`)

- **Core Retrieval Quality (`packages/core/src/engine.ts`)**:
  - `contentQualityMultiplier()` demotes garbled symbol soup (CID PDF garbage, letter ratio `< 0.30`) in all scopes and demotes boilerplate stubs (`---`, bare images, metadata-only headers) in large corpora (`>= 500` active evidence).
  - Diverse cross-encoder rerank pool (`RERANK_MAX_CANDIDATES = 40`, max 2 chunks per source in pass 1) and large-corpus post-rerank source diversity so one transcript never crowds out 10 distinct articles.
- **Multi-Turn Function-Calling Researcher + Streaming Writer (`demos/cortex-chat`)**:
  - `client.ts` sends recent conversation `history` (last 10 completed messages) with every `POST /api/ask`.
  - `remote-server.ts` + `researcher.ts` implement a true two-stage pipeline when an OpenAI-compatible LLM endpoint is configured:
    - **Researcher** (tool-calling loop over `history` + question):
      - Tools: `knowledge_search(queries, entities)` (parallel `/v1/recall` with `rerank: true`), `entity_lookup(names)` (`/v1/graph/entity`), `read_document(source_uri, focus)` (`/v1/evidence/by-source`), `community_search(query)` (`/v1/graph/communities/search`), `done(summary)`.
      - Chat mode: up to 2 iterations, up to 10 diverse sources (max 2 chunks/doc).
      - Deep research mode: up to 6 iterations across multiple angles, up to 18 diverse sources (max 3 chunks/doc).
      - Streams every step live via SSE (`status`, `thinking`, `tool_call`).
    - **Streaming Writer**:
      - Synthesizes from the curated, deduplicated, filename-labeled Evidence Bank + Entity Graph Context + conversation history, streaming markdown tokens live over SSE (`stream: true`) with inline `[n]` citations.
      - Source chips display clean document filenames (e.g. `fortune.com (7).md`, `www.thenftmag.io.md`) rather than fragmented section titles.

## 4. Wave Delivery Structure

- **Wave 16 — Core Data Layer & Retrieval Foundation**: Uncapped `promoteAutoGraph`, `graphCore`, `graphNeighborhood`, `listDocuments`, `api_keys` store/verifier, `git_connections` + `github-sync.ts`, retrieval/chunker tests.
- **Wave 17 — Daemon HTTP/MCP, Scoped Auth & Agentic Research Chat**: Wire all new routes + MCP tools + scoped auth middleware + auto-sync scheduler + `git` in `Dockerfile.cortex`; multi-turn Researcher + Streaming Writer in `demos/cortex-chat`; SDK parity in `packages/sdk`.
- **Wave 18 — Minimal, Approachable `/ui` Redesign**: Official Cortex logo, calm monochrome OKLCh + single orange accent, Step 1 Documents & GitHub, Step 2 Lazy Core/Neighborhood Graph Explorer with real edges & Connected-only toggle, Step 3 API Keys & Agent Access with MCP snippets, clean Advanced/Governance drawer/tab.
- **Wave 19 — Documentation, OpenAPI & Skills Portal**: Zudoku docs, OpenAPI 3.1 spec, skills portal updates, deployment & chat READMEs.
- **Wave 20 — Full Verification & Live Coolify Deployment**: Full test suites + CI gates + Coolify deploy with cross-encoder reranking enabled + live end-to-end verification on a 1,614-document corpus.
