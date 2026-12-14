# 13 — Operator UX, Uncapped Graph, Scoped Keys & Agentic Research

Status: Canonical implementation specification for Waves 16–20, extended after Wave 29 (graph-first layout and Tier D coverage; see §3.5).

## 1. Why this specification exists

Cortex v2 already proved the engine: SQLite/FTS5 + HippoRAG-2 PPR + Ed25519 provenance + value-keyed tombstones + MemoRepair cascade + MCP `2026-07-28`, converging above 92 on the 6-pillar benchmark. Yet hands-on evaluation against real 1,614-document production workloads and production integrations surfaced six operator-facing gaps where v2 felt worse than v1:

1. **Cluttered, multi-colored UI.** The `/ui` surface exposed too many raw internal diagnostics at once, used too many competing status colors, and omitted the official Cortex brand banner. Real operators want a calm, monochrome interface with a single restrained orange accent and progressive disclosure.
2. **Wrong onboarding order.** After installation, **Documents & Sources** (file upload, browsable uploaded document list, and GitHub repository auto-ingest) is Step 1 — not an empty graph canvas. Without ingested documents, the graph is empty.
3. **Artificially capped graph promotion + disconnected dots.** Showing `maxEntities` / `maxRelations` caps makes operators feel data is silently missing. Meanwhile, sending 50,000 raw nodes in one `/v1/graph` response stalls the browser and renders disconnected dots instead of a navigable graph. The graph must promote **all** clean entities/relations without arbitrary caps, while the explorer loads a **snappy core subgraph** (highest-degree connected entities *with real weighted edges*), defaults to **Connected only**, supports **instant entity search**, and **expands neighborhoods on click**.
4. **Missing Scoped API Key management.** Real institutional and community deployments mint multiple keys with explicit least-privilege roles: public read-only keys (`cortex_ro_*`), ingest/submission keys (`cortex_in_*`), agent read-write keys (`cortex_rw_*`), and admin keys (`cortex_ad_*`) that can rotate per-member or per-agent keys. API key creation and copyable MCP/CLI snippets must be first-class in `/ui` and HTTP/MCP.
5. **No first-class GitHub repository auto-ingest in the daemon/UI.** Connecting one or more GitHub repositories (with branch, glob filters, optional PAT, manual sync, and periodic auto-sync) is a primary workflow for engineering teams and documentation swarms.
6. **Weak chat / deep research synthesis.** A single-pass recall without conversation history fails follow-up pronouns ("tell me everything you know about him"), gets polluted by tiny caption/separator chunks and garbled PDF streams, and crowds out diverse documents with repeated chunks of one transcript. Real chat and deep research require conversation history, cross-encoder reranking, prose-quality filtering, source diversity, fast entity/community lookups, and a multi-step function-calling **Researcher + Streaming Writer** loop.

## 2. Design Principles (Non-Negotiable)

- **Monochrome OKLCh + Cortex brand palette (`#E88E38` / `#FAC56D`).** Backgrounds, surfaces, borders, text, and muted indicators stay strictly neutral grayscale (chroma `0`), matching Cortex's calm aesthetic. Primary `#E88E38` highlights primary actions and active state, paired with secondary `#FAC56D` for hover highlights, active graph strokes/labels, and secondary emphasis. Red is reserved strictly for destructive actions and hard errors.
- **Official Cortex branding.** Display the official Cortex banner (`cortex_banner_white.png`, bundled locally as a `data:image/png;base64` asset under `img-src 'self' data:` — zero external CDN dependency) in the top-left header of `/ui` and `demos/cortex-chat`.
- **Progressive disclosure.** Show only what operators need at each step:
  - **Step 1 — Documents** (the only correct first move): Upload files/folders, browse/search/delete ingested documents, and connect/sync GitHub repositories. It is reachable from the graph-first landing view through a prominent empty-state call to action, never hidden behind a menu.
  - **Step 2 — Graph** (the landing view once the corpus exists): full-screen connected core graph with real weighted edges, "Connected only" toggle (ON by default), node-count selector (`50 / 100 / 200 / 350`), instant entity search, click-to-inspect, double-click-to-expand neighborhood, and a right-hand inspector showing connections, provenance and source documents. Compact top-line stats in the topbar: `Documents · Entities · Relations`, with a `More` popover carrying `Evidence`, `Beliefs`, `Connected entities`, `Communities` and the Tier D readiness line.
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
  - `GET /v1/documents?scope=&q=&sourceType=&enrichment=&limit=50&offset=0`: aggregates active `evidence` grouped by `source_uri` to return real documents (`sourceUri`, `filename`, `title`, `sourceType` (`upload` | `github` | `api`), `format`, `chunkCount`, `totalBytes`, `recordedAt`) plus per-document Tier D coverage (`embeddedChunks`, `enrichedChunks`, `enrichmentStatus` (`tier_d` | `partial` | `embedded` | `basic`), `lastEnrichedAt`, `enrichmentModel`).
  - `enrichment` filters the page (`all`, `tier_d`/`enriched`, `unenriched`/`gaps`, `partial`, `embedded`, `basic`; `tier` is the parameter alias), so "Needs Tier D" is a query, not a client-side scan.
  - The response also carries a scope-wide `coverage` block — `totalDocuments`, `tierDDocuments`, `partialDocuments`, `embeddedDocuments`, `basicDocuments`, `unenrichedDocuments`, `totalChunks`, `embeddedChunks`, `enrichedChunks`, `unenrichedChunks` and `graphComplete`. It always describes the **whole scope**, never the requested page or filter, so an operator cannot mistake a filtered view for corpus-wide coverage.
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
  - **`/ui` Sign-In gate (`packages/cli/src/ui-auth.ts`, `apps/inspector/src/login.ts`)**: whenever enforcement is on, an anonymous `GET|HEAD /ui` (`/ui/`, `/ui/index.html`) answers `200` with the minimal Sign-In document — same `inspectorContentSecurityPolicy` (`default-src 'self'` + nonce), `nosniff`, `x-frame-options: DENY`, `cache-control: no-store`, and zero workspace DOM. `POST /ui/login` accepts JSON `{ password }` / `{ apiKey }` or `application/x-www-form-urlencoded` (body capped at 8 KiB → `413`) and returns `{ success, mode, role, scopes }` (or `303 → /ui` for form posts) plus `cortex_ui_session=<payload>.<hmac>` (`HttpOnly; SameSite=Lax; Path=/; Max-Age=604800`, `Secure` over TLS): a stateless 7-day HMAC-SHA256 session signed from the legacy key + signing identity (zero new `CORTEX_*` env vars). Scoped-key sessions carry the key id and die with its revocation; legacy sessions carry a `keyHash` fingerprint, so rotating `CORTEX_API_KEY` invalidates every old cookie and a keyless/open daemon can never be entered with a pre-lock cookie (an open daemon answers `mode: "open"` and mints no cookie at all). Ten consecutive failed logins per client address per 5 minutes answer `429` with `Retry-After` (keyed on the socket peer; `x-real-ip`/`x-forwarded-for` only trusted from a loopback/RFC1918 peer, blocked entries never evicted); a successful login resets the streak. `POST /ui/logout` clears the cookie (mirroring `Secure`).
  - **Cookie CSRF & curator lock**: cookie-authenticated `POST|PUT|PATCH|DELETE` requests must carry a matching `Origin` (or no `Origin` at all) and a `Sec-Fetch-Site` of `same-origin`/`none` — `same-site` and `cross-site` are `403 csrf_forbidden`; header-presented keys are unaffected, and `POST /ui/login` / `POST /ui/logout` carry the same veto (login CSRF, forced cross-site logout). `GET /v1/curator/pending` now requires a valid `X-Curator-Token`, API key or `/ui` session once the daemon enforces auth, and a scope-restricted key only ever sees (and counts) the beliefs inside its allowlist. `GET /health` reports `session: { authenticated, role }` for cookie clients and `apiKeyRequired` mirrors the enforcement predicate (failing closed on any database error other than a missing `api_keys` table).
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

### 3.5 Graph-first layout & Tier D coverage (`apps/inspector`, `packages/cli`)

The current `/ui` changes the *shape* of the inspector: the graph is the product, so it gets
the viewport, and coverage becomes a number an operator can close rather than a state they
have to infer.

- **Graph-first navigation.** `Graph` is the default tab and the landing view; `Documents`,
  `API Keys` and `Advanced` are ordered after it. This is a layout decision, not a claim that
  an empty graph is a starting point — with zero documents the graph view shows a prominent
  empty-state call to action (`Upload documents →`) that switches to the Documents tab. The
  onboarding order stays *Documents first*, and the UI says so at the only moment it matters.
- **Full-screen graph viewport.** In the graph view the shell takes `calc(100dvh − topbar)`
  and page scrolling is suppressed (`html.is-graph-view` / `body.is-graph-view`), so the
  canvas is the page. HUD controls (search, connected-only, node count, reload/rebuild, zoom,
  tier pill) float over the canvas; the entity inspector is a right-hand panel that only
  occupies space when something is selected.
- **Compact topbar stats.** Three counters stay visible — `Documents · Entities · Relations` —
  and everything else moves into a `More ▾` popover (`Evidence`, `Beliefs`,
  `Connected entities`, `Communities`, plus a **Graph readiness (Tier D)** line). The popover
  is a real `aria-expanded` disclosure with `role="dialog"`, so the "simple stats" do not cost
  screen readers anything.
- **Tier D coverage, per document and per scope.** The Documents tab renders a coverage
  banner from `GET /v1/documents` → `coverage` (percentage, progress bar, `graphComplete`),
  a `Tier` filter (`Needs Tier D`, `Tier D (LLM)`, `Partial Tier D`, `Tier C (Embedded)`,
  `Tier A/B (Basic)`) and a per-row status. `enrichmentStatus` is derived, never stored:
  `tier_d` = every active chunk LLM-enriched (`chunkCount > 0 && enrichedChunks >=
  chunkCount`), `partial` = at least one but not all (`enrichedChunks > 0 && enrichedChunks
  < chunkCount`), `embedded` = zero chunks LLM-enriched with every active chunk carrying a
  non-hash dense vector, `basic` = zero chunks LLM-enriched and fewer than all chunks
  embedded (Tier A/B structural Auto-KG + FTS5, including documents still awaiting vector
  backfill). `GET /v1/graph/core` → `stats` carries the same coverage as counters
  (`embeddedEvidence`, `enrichedEvidence`, `unenrichedEvidence`, `enrichedDocuments`,
  `unenrichedDocuments`, `graphComplete`), so the graph view can show a tier pill without a
  second documents round-trip.
- **One-click gap closing.** The *scope-level* buttons — `Close Tier D gaps` in the Documents
  banner, `Enrich gaps` in the graph HUD, and the same `Close Tier D gaps` action inside the
  `More ▾` popover — all send `POST /v1/enrich` with `{ scopeId }`. That is the scope-wide
  incremental run: every active chunk without an up-to-date `enrichment_state` row is queued,
  and already-enriched chunks are skipped automatically. The *per-document* `Enrich` row
  button in Documents sends `POST /v1/enrich` with `{ scopeId, sourceUri }`, so only that
  document's chunks are queued; the API also accepts `sourceUris` (trimmed,
  deduplicated, at most 200 — more than that is a `400 invalid_request`) for
  several documents in one job. Both shapes are the ordinary background job
  — idempotent, resumable, skipping any chunk whose `(evidence_id, content_hash)` pair is
  already recorded in `enrichment_state`. So unchanged chunks are never re-billed, while an
  edited document with a new `content_hash` re-queues automatically; swapping the ingest model
  does not by itself re-queue unchanged chunks. The job reports `activeEvidence` /
  `enrichedEvidence` / `unenrichedEvidence` / `graphComplete` on `GET /v1/enrich/status`.
- **What `graphComplete` means.** `graphComplete` is `true` when the scope has at least one
  active, non-expired chunk (`totalChunks > 0`) and every such chunk has an
  up-to-date `enrichment_state` row matching its `content_hash` (`enrichedChunks >=
  totalChunks`). A
  scope that was Tier D-enriched earlier still reports `graphComplete: true` after the ingest
  model is switched off — enrichment is stored, not re-derived — while a fresh Tier A–C scope
  with no enrichment reports `false`; a `202` never implies it.
- **Honest coverage on legacy data.** Coverage is computed from the additive tables, so a
  database that predates them still answers instead of throwing: a legacy DB opened by a
  current daemon returns a real `coverage` block with zero Tier D counts, and the Documents
  banner correctly shows `0%` with every document listed as a gap rather than inventing a
  number. Only an *older daemon* — one that omits `coverage` from `GET /v1/documents` or the
  enrichment counters from `GET /v1/graph/core` — makes `/ui` fall back to "Tier D status
  unknown — this daemon does not report enrichment coverage yet."

## 4. Wave Delivery Structure

- **Wave 16 — Core Data Layer & Retrieval Foundation**: Uncapped `promoteAutoGraph`, `graphCore`, `graphNeighborhood`, `listDocuments`, `api_keys` store/verifier, `git_connections` + `github-sync.ts`, retrieval/chunker tests.
- **Wave 17 — Daemon HTTP/MCP, Scoped Auth & Agentic Research Chat**: Wire all new routes + MCP tools + scoped auth middleware + auto-sync scheduler + `git` in `Dockerfile.cortex`; multi-turn Researcher + Streaming Writer in `demos/cortex-chat`; SDK parity in `packages/sdk`.
- **Wave 18 — Minimal, Approachable `/ui` Redesign**: Official Cortex logo, calm monochrome OKLCh + single orange accent, Step 1 Documents & GitHub, Step 2 Lazy Core/Neighborhood Graph Explorer with real edges & Connected-only toggle, Step 3 API Keys & Agent Access with MCP snippets, clean Advanced/Governance drawer/tab.
- **Wave 19 — Documentation, OpenAPI & Skills Portal**: Zudoku docs, OpenAPI 3.1 spec, skills portal updates, deployment & chat READMEs.
- **Wave 20 — Full Verification & Live Coolify Deployment**: Full test suites + CI gates + Coolify deploy with cross-encoder reranking enabled + live end-to-end verification on a 1,614-document corpus.
- **Post-Wave-29 — Graph-first `/ui` & Tier D coverage**: Graph as the landing view with a full-screen viewport and a prominent empty-state call to action into Documents, compact topbar stats (`Documents · Entities · Relations`) plus a `More` popover carrying Tier D readiness, per-document enrichment status and a scope-wide `coverage` block on `GET /v1/documents`, matching counters on `GET /v1/graph/core` and `GET /v1/enrich/status`, and one-click gap closing via `POST /v1/enrich` (scope-wide `{ scopeId }` from the banner/HUD/More buttons, `{ scopeId, sourceUri }` from a per-document row, `sourceUris` for a bounded set).
