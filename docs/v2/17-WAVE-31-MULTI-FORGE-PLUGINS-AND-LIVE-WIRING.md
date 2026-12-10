# 17 — Wave 31: Multi-Forge Git (GitHub / GitLab / Gitea), Lean Connector Plugins & Live Wave 30 Wiring

**Status:** normative specification for Wave 31 (self-hosted open-source Cortex v2).
**Depends on:** [`02`](./02-RECORD-AND-DERIVATION-MODEL.md) (`WriteGateway`, tombstones, cascades),
[`10`](./10-PRODUCT-SHAPE-AND-KG-STACK.md) (`arch.env_budget` ≤ 24, anti-scope),
[`13`](./13-UX-AND-OPERATOR-WORKFLOW.md) (`/ui` Graph-first UX, `/v1/sources/*`),
[`14`](./14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md) (modular Tier A–D ladder),
[`16`](./16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md) (Wave 28 invariants I1–I11).

## 0. Strategic Direction — Pure Self-Hosted Open Source, Dynamic Footprint

MOCA is deprecating Cortex Cloud in December 2026. Cortex v2 is **100% open-source, self-hosted infrastructure** — zero hosted SaaS control plane, zero multi-tenant billing/cloud-hub overhead, zero telemetry.

Every capability in Cortex v2 MUST follow the **dynamic pay-for-what-you-use footprint invariant**:

- **Zero baseline bloat:** Installing Cortex v2 stays one single Bun/Node process + embedded SQLite (`Tier A`, zero API keys, zero mandatory external services, zero added required dependencies).
- **Additive capability growth:** System footprint grows *only* when an operator explicitly enables a tier (Tier B GPU rerank → Tier C embeddings → Tier D parallel LLM graph) or enables a specific connector plugin (GitHub/GitLab/Gitea, Paperless-ngx, web crawl, Notion, etc.). Disabling a connector leaves the core engine, schema, and existing signed evidence intact.
- **One door for every connector (`OB-02`):** Every forge sync and every connector plugin MUST write strictly through `WriteGateway` (`recordEvidence` / `recordEvidenceBatch` / `forgetBySourcePrefix`), carrying deterministic content hashes, Ed25519 provenance, scope isolation, and value-keyed deletion cascades.

---

## 1. Part A — Native Multi-Forge Git Integration (GitHub, GitLab & Gitea)

Cortex v1 shipped production-hardened GitHub, GitLab, and Gitea connectors (including self-hosted LAN forges, least-privilege tokens, wiki ingestion, and plain-language forge error diagnosis). Cortex v2 currently only implements GitHub-shaped cloning in `packages/feeders/src/github-sync.ts`, with four concrete gaps that break GitLab and Gitea:

| Gap in current v2 `github-sync.ts` | Why it breaks GitLab / Gitea | Wave 31 fix |
|---|---|---|
| `authArgs()` hardcodes `x-access-token:<pat>` | GitLab requires `oauth2:<pat>`; Gitea uses `Authorization: token <pat>` / `<pat>:` | Per-provider `GitForgeProvider` auth headers & clone auth headers |
| `isHttpsUrl()` skips auth on plain `http://` | Self-hosted LAN GitLab/Gitea instances over `http://` cannot authenticate | Honor `http://` scheme from connection URL / `baseUrl` with SSRF guard |
| `repoSlugFromUrl()` slices last 2 segments | GitLab nested subgroups (`org/sub/project`) collide or truncate | Preserve full namespace path (`org/sub/project`) + URL-encoded GitLab project ID |
| Hardcoded `github://` prefix & no REST verify/browse/wiki/abort | No credential verify, no repo browse, no wiki ingestion, no stuck-sync abort, raw opaque git stderr | Full provider abstraction (`github` \| `gitlab` \| `gitea`), tolerant `verify()`, wikis, abort/unlock, plain-language error translator |

### 1.1 Provider Abstraction (`packages/feeders/src/git-providers/`)

Create a zero-dependency TypeScript provider module mirroring v1's proven protocol while preserving v2's security hygiene:

```text
packages/feeders/src/git-providers/
  base.ts       GitForgeVendor ("github" | "gitlab" | "gitea"), GitForgeProvider,
                GitRepoRef, VerifyResult, WikiPage, GitForgeError, explainGitError()
  github.ts     api.github.com (or GHE baseUrl/api/v3) · Bearer/x-access-token · repo.wiki.git
  gitlab.ts     gitlab.com (or self-hosted baseUrl/api/v4) · Bearer / oauth2: clone · /projects/:id/wikis
  gitea.ts      gitea.com (or self-hosted baseUrl/api/v1) · token <pat> / clone basic · /repos/:o/:n/wiki/pages
  index.ts      createGitForgeProvider(vendor, options) + detectVendorFromUrl(repoUrl)
```

Normative provider rules (carried forward from v1 production lessons):

1. **Least-privilege `verify()` tolerance (MUST):** All three providers verify via `GET /user`. Least-privilege tokens (GitLab fine-grained without *User: Read*, classic GitLab without `read_user`, Gitea without `read:user`) return **HTTP 403** (`insufficient_granular_scope` / `insufficient_scope` / `required scope`) — meaning the token *is* authenticated. `verify()` MUST treat `403` as `{ valid: true, login: null, message: "Token accepted (profile read not granted); repository access verified on connect." }`. **HTTP 401** MUST fail. Never require `read_user` / *User: Read*.
2. **Never leak 401 to browser session auth (MUST):** Upstream forge HTTP `401` responses forwarded to `/ui` MUST map to HTTP `403` (or structured `{ code: "forge_auth_failed" }`) so an invalid forge PAT never logs out an operator session.
3. **Plain-language error translation (`explainGitError`, MUST):** Translate forge error shapes into `{ title, fix, raw }` covering: GitLab `insufficient_granular_scope` / `insufficient_scope` (names exact minimum scopes: `read_api` + `read_repository`, or fine-grained *Code: Download + Project: Read + Repository: Read*), Gitea `required scope`, GitHub `Resource not accessible`, `401`/expired PAT, `404` on `/projects/` or `/repos/` (repo missing or hidden from token), `git clone` auth failure, and network/SSRF errors.
4. **Credential hygiene (MUST):** PATs are encrypted at rest in SQLite (`AES-256-GCM`, never returned in API responses — only `hasToken` + optional `tokenLast4`). Git subprocesses MUST use `execFile` / `execFileSync` argument arrays (zero shell interpolation), pass auth strictly via transient `-c http.extraHeader=...` (never embedded in `.git/config` or URLs), scrub `.git/FETCH_HEAD` after fetch, and scrub raw + base64 tokens from all error messages and logs.
5. **Subgroup & scheme fidelity (MUST):**
   - `sourceUri` scheme follows vendor: `github://<owner>/<repo>/<path>`, `gitlab://<namespace>/<repo>/<path>` (preserving arbitrary subgroup depth), `gitea://<owner>/<repo>/<path>`.
   - Wiki pages (optional `wikiEnabled: boolean`, default `false`): GitHub shallow-clones `<repo>.wiki.git` into `<prefix>wiki/<slug>.md`; GitLab & Gitea fetch via their Wikis REST API into `<prefix>wiki/<slug>.md`, using content SHA-256 for incremental skip & retraction.
   - `sourceClass`: `"github" | "gitlab" | "gitea"` (existing `github://` records remain 100% compatible).
6. **Sync resilience & abort/unlock (MUST):**
   - Per-connection in-memory lock + `AbortController` / killable child process so `POST /v1/sources/git/:id/abort` cleanly terminates a stuck sync, marks `lastStatus: "error"` (`"Sync aborted"`), unlocks the connection immediately, and does NOT advance `lastCommitSha`.
   - Exponential backoff on scheduled sync failures (`autoSyncMinutes * 2^(failures - 1)`, capped at 24 h; resets to 0 on success).
   - Incremental content-hash delta + Wave 30H Code-as-Graph routing: tracked code files (`.ts`, `.py`, `.go`, `.rs`, etc. when matched by globs) pass through `extractCodeGraph` + `renderCodeGraphMarkdown`; prose/docs pass through `chunkMarkdown` with `verifyTiling`; deleted files retract cleanly via `forgetBySourcePrefix`.

### 1.2 Backwards-Compatible SQLite & HTTP Contract

- **Additive columns on `git_connections`** (via idempotent `ALTER TABLE` probe, zero schema break on existing DBs):
  - `vendor TEXT NOT NULL DEFAULT 'github'` (`github` | `gitlab` | `gitea`)
  - `base_url TEXT` (optional self-hosted forge origin, e.g. `https://git.example.org`)
  - `wiki_enabled INTEGER NOT NULL DEFAULT 0`
  - `consecutive_failures INTEGER NOT NULL DEFAULT 0`
  - `next_sync_due INTEGER`
  - `token_last4 TEXT`
- **HTTP routes (`packages/cli/src/server.ts` + `apps/docs/apis/openapi.yaml`):**
  - Canonical generalized endpoints:
    - `POST /v1/sources/git/verify` — test vendor + optional `baseUrl` + `token` (tolerant of least-privilege 403)
    - `POST /v1/sources/git/browse` — list accessible repos for vendor + `baseUrl` + `token`
    - `GET /v1/sources/git` — list all connections (filterable by `?scope=&vendor=`)
    - `POST /v1/sources/git` — create connection (auto-detects vendor from `repoUrl` if omitted, resolves `defaultBranch` if branch omitted)
    - `PATCH /v1/sources/git/:id` — update branch/globs/token/interval/wikiEnabled
    - `POST /v1/sources/git/:id/sync` — trigger sync
    - `POST /v1/sources/git/:id/abort` — abort in-flight sync & unlock
    - `DELETE /v1/sources/git/:id` — delete connection (optional `?purgeDocuments=true`)
  - **100% backwards-compatible aliases:** `/v1/sources/github`, `/v1/sources/github/:id`, `/v1/sources/github/:id/sync` continue to work identically (defaulting `vendor: "github"` on create).
- **Inspector `/ui` (`apps/inspector` — Documents view):**
  - Upgrade the **GitHub repositories** panel to **Git repositories (GitHub · GitLab · Gitea)**:
    - Provider selector (`GitHub` | `GitLab` | `Gitea`), optional **Instance URL** (auto-shown for GitLab/Gitea or custom GHE), inline **Required token scopes** hint per forge (explicitly noting least-privilege tokens without `read_user` work!), **Test token** button, optional **Browse repos** picker, **Include wiki** toggle, **Sync** / **Abort** / **Remove** buttons, and plain-language `explainGitError` notices with expandable raw detail.
- **Zero new `CORTEX_*` env vars** (`arch.env_budget` stays ≤ 24; SSRF/timeout reuse existing operational bounds).

### 1.3 Mandatory Multi-Forge E2E Test Suite (`evals/e2e/test/git-forges-e2e.test.ts`)

Hermetic, zero-internet E2E suite spinning up:
1. Real local bare git repos (including a simulated GitLab subgroup path `acme/platform/core.git` and a GitHub `.wiki.git`) served over a local HTTP smart-git / mock forge server (`127.0.0.1:0`), AND mock REST endpoints for **GitHub**, **GitLab**, and **Gitea**.
2. Must prove for **ALL THREE FORGES** (`github`, `gitlab`, `gitea`):
   - Exact auth header & clone auth scheme (`Bearer`/`x-access-token` vs `Bearer`/`oauth2:` vs `token <pat>`),
   - Least-privilege token (`GET /user` → `403 insufficient_granular_scope` / `required scope`) passes `verify()` and connects/syncs cleanly,
   - Bad PAT (`401`) fails cleanly with plain-language diagnosis and never returns `401` to browser session callers,
   - Plain `http://` self-hosted LAN forge clones & authenticates cleanly,
   - Incremental sync: initial ingest → unchanged skip → file modify replaces chunks → file delete cascades via `forgetBySourcePrefix` (0 stale recall hits!),
   - Wiki ingestion (GitHub `.wiki.git`, GitLab `/wikis` API, Gitea `/wiki/pages` + base64 `/wiki/page/:title`),
   - Abort/unlock on an in-flight sync (`POST /v1/sources/git/:id/abort`) cleanly unlocks and allows immediate retry,
   - Token never appears in API responses, SQLite plaintext columns, `.git/config`, `.git/FETCH_HEAD`, or error messages!

---

## 2. Part B — Lean, Opt-In Connector Plugin System (Paperless-ngx First!)

Beyond native Git forges, operators need connectors for document/team systems (**Paperless-ngx**, web crawl, Notion, Slack, S3/WebDAV, RSS/CalDAV, etc.) **without turning Cortex core into a bloated monolith**.

### 2.1 Minimal Plugin Contract (`packages/connectors/` — `@mocaos/cortex-connectors`)

One tiny, dependency-free TypeScript interface (`ConnectorPlugin<TConfig>`):

```ts
export interface ConnectorDocument {
  externalId: string;           // stable upstream id (e.g. paperless doc id "42")
  sourceUri: string;            // e.g. "paperless://<host>/documents/42"
  title: string;
  content: string;              // Markdown or plain text (or raw bytes via LoaderRegistry)
  contentHash: string;          // sha256 for zero-cost skip on unchanged items
  validAt?: number;             // upstream created/document date
  metadata: Record<string, unknown>; // tags, correspondent, doc type, custom fields
}

export interface ConnectorSyncCursor {
  cursor?: string;              // opaque high-water mark (modified >= timestamp / page token)
  itemHashes: Record<string, string>; // externalId -> contentHash for delete detection
}

export interface ConnectorPlugin<TConfig = Record<string, unknown>> {
  readonly id: string;          // e.g. "paperless-ngx"
  readonly label: string;
  readonly description: string;
  readonly configSchema: ConnectorFieldSpec[]; // drives generic /ui config form!
  validateConfig(config: TConfig): void;
  verify(config: TConfig, secrets: Record<string, string>): Promise<{ ok: boolean; message: string }>;
  fetchDelta(
    config: TConfig,
    secrets: Record<string, string>,
    cursor: ConnectorSyncCursor,
    signal: AbortSignal,
  ): AsyncIterable<{ kind: "upsert"; doc: ConnectorDocument } | { kind: "delete"; externalId: string; sourceUri: string }>;
}
```

Design principles:
- **Zero-dependency core:** `ConnectorRegistry` lives in a small workspace package (`packages/connectors`); optional third-party connectors register dynamically via ESM import or local plugin path — unused connectors consume **0 bytes of RAM and 0 startup ms**.
- **Shared state & crypto:** One generic `connector_sources` SQLite table (`id`, `plugin_id`, `scope_id`, `name`, `config_json`, AES-256-GCM encrypted `secrets_*`, `cursor_json`, `auto_sync_minutes`, `last_synced_at`, `last_status`, `last_error`, `document_count`) — so adding any new connector requires **zero new SQLite tables and zero custom UI boilerplate** (the `/ui` Documents view renders a clean form directly from `plugin.configSchema`!).
- **Generic routes:** `GET /v1/connectors` (available plugins + schemas), `POST /v1/connectors/:pluginId/verify`, `GET|POST /v1/sources/connectors`, `PATCH|DELETE /v1/sources/connectors/:id`, `POST /v1/sources/connectors/:id/sync`, `POST /v1/sources/connectors/:id/abort`.

### 2.2 First Built-In Reference Connector: **Paperless-ngx** (`packages/connectors/src/paperless.ts`)

Zero extra npm dependencies (pure `fetch` against Paperless-ngx REST API `/api/`):
- **Auth:** `Authorization: Token <token>` (AES-256-GCM encrypted at rest; masked in responses).
- **Verify:** `GET /api/documents/?page_size=1` (works with read-only API tokens!).
- **Incremental delta sync:**
  - Queries `GET /api/documents/?modified__gt=<cursor>&ordering=modified&page_size=50` (with optional `tagIds` / `correspondentIds` / `documentTypeIds` / `storagePathIds` filters).
  - Resolves correspondent, document type, and tag names cleanly into structured metadata + contextual Markdown header (`# <title>\nCorrespondent: … · Type: … · Tags: … · Date: …\n\n<ocr_content>`).
  - Uses Paperless `created` / `created_date` as `validAt` (bi-temporal fidelity out of the box!).
  - Full-ID reconciliation sweep detects documents deleted or untagged in Paperless and retracts them cleanly via `engine.forgetBySourcePrefix()` (with value-keyed tombstones & audit trail!).
  - Supports abort/unlock + exponential failure backoff + hermetic mock-Paperless E2E tests!

---

## 3. Part C — Live Wiring of Wave 30 Primitives, Large-Graph Speed & Package Release

### 3.1 Wire Wave 30 Modules into Live Daemon / Enricher / CLI / Adapters

| Wave 30 module (already tested in `@mocaos/cortex-core`) | Wave 31 live wiring |
|---|---|
| `entity-resolution.ts` (3-way blocking + MinHash/LSH) | Wire into `GraphEnrichmentWorker` Phase 2 alias consolidation (auto-merge LSH ≥ 0.9 + identity matches before LLM adjudication, cutting Phase 2 LLM calls & duplicate hubs) |
| `ontology.ts` (`ScopeOntology` + write-time `edgeTypeMap`) | Attach optional `ontology` JSON to scope policy (`POST/PATCH /v1/scopes`), compile into `GRAPH_EXTRACT_SYSTEM_PROMPT`, enforce deterministically on LLM relation writes |
| `code-graph.ts` + `loader-registry.ts` | Wire into `GitFeeder`, multi-forge `syncGitConnection`, and `POST /v1/ingest/batch` for `.ts/.js/.py/.go/.rs` files |
| `importers.ts` (`importCogxDirectory`, `importMem0Export`) | Wire CLI commands `cortex import-cogx <dir>` and `cortex import-mem0 <file>` (`--dry-run`, `--scope`, `--json`) |
| `skill-compiler.ts` (`compileSkillFromGraph`) | Wire CLI `cortex compile-skill --scope ... --name ... --out SKILL.md` + `GET /v1/skills/compile` |
| `knowledge-pages.ts` (`createKnowledgePage`, `applyPageDelta`, `inspectPageFreshness`) | Wire HTTP endpoints `GET|POST /v1/pages`, `GET|PATCH /v1/pages/:slug`, `GET /v1/pages/:slug/freshness` + SDK methods |
| `git-layout.ts` (`detectGitRepoLayout`) | Wire detached cold-repo background auto-seed on `session_start` in `pi` & `opencode` adapters (opt-in `autoSeedRepo: true`) |

### 3.2 Large-Graph `/v1/graph/core` Speedup (`4.9 s` → `< 50 ms` on 500k+ Relations)

Observed live on `cortex-v2-compose` (1,615 docs / 68,863 chunks / 85,499 entities / 500,000 relations): cold `/v1/graph/core` took **4.9 s** because selecting top-degree entities scans all 500k `relations` rows (`GROUP BY from_entity_id UNION ALL to_entity_id`).

- Add an additive, self-maintaining `entity_degrees (scope_id, entity_id, degree)` cache table (populated lazily on first `graphCore` / updated in `promoteAutoGraphUncapped`, `upsertEnrichedRelation`, and `forget` / `scrubEvidenceProvenance`, with covering index `(scope_id, degree DESC, entity_id)`).
- Target: `/v1/graph/core` p50 **< 50 ms** on 100k entities / 500k relations (100× speedup!), verified with a synthetic 500k-relation benchmark test.

### 3.3 Extraction & Retrieval Polish + Self-Hosted Ecosystem Packaging

- **Ephemeral FTS-only `task` belief kind:** add `"task"` and `"instruction"` to `BeliefKind`; exclude `kind === "task"` from vector storage/reembed so short-lived tasks stay FTS-searchable without polluting dense recall.
- **Two-pass extraction & decision triage (Tier D):** optional detail-pass extraction for concrete values (versions, dates, prices, IDs) + `SystemOneDecisionsClient` consolidation triage & cosine ≥ 0.65 recall dedup.
- **Publish OSS packages:** dry-run & release checklist for npm (`@mocaos/cortex`, `@mocaos/cortex-client`, `@mocaos/cortex-mcp`, `@mocaos/cortex-core`) and PyPI (`mocaos-cortex`), plus thin zero-bloat Python drop-ins for **LiteLLM callbacks**, **CrewAI**, and **Pydantic AI** inside `packages/sdk-python/cortex_memory/integrations/`.

---

## 4. Parallel Execution Decomposition (Fresh Session)

Designed for up to 32 `local-agent` slots with **100% disjoint write scopes**:

| Slice | Exclusive write scope | Gate |
|---|---|---|
| **31A — Multi-Forge Providers & Sync** | `packages/feeders/src/git-providers/**`, `packages/feeders/src/github-sync.ts`, `packages/feeders/test/git-forges.test.ts` | Unit + mock GitHub/GitLab/Gitea + real bare repo tests |
| **31B — Connector Plugin Engine & Paperless-ngx** | `packages/connectors/**` (new workspace package) | Unit + mock Paperless-ngx incremental sync & retraction tests |
| **31C — Large-Graph `entity_degrees` & `task` Kind** | `packages/core/src/{graph-queries,enrichment-store,gateway,engine,types}.ts`, `packages/core/test/wave31-scale-task.test.ts` | 500k-relation `< 50 ms` bench + 41/41 conformance |
| **31D — Enricher Wiring (`entity-resolution` + `ontology`)** | `packages/worker/src/enricher.ts`, `packages/worker/test/wave31-enricher-wiring.test.ts` | Worker tests + alias/ontology enforcement proofs |
| **31E — Daemon HTTP, CLI & SDK Wiring** | `packages/cli/src/{server,commands}.ts`, `packages/sdk/src/**`, `packages/cli/test/wave31-*.test.ts` | Multi-forge `/v1/sources/git*`, `/v1/connectors*`, `/v1/pages*`, CLI `import-cogx`/`import-mem0`/`compile-skill` |
| **31F — Inspector `/ui` Multi-Forge & Connectors UX** | `apps/inspector/**` | GitHub/GitLab/Gitea form, least-privilege scope hints, plain-language errors, abort button, generic Connector cards (Paperless-ngx) |
| **31G — Full Multi-Forge & Paperless E2E Suite** | `evals/e2e/test/git-forges-e2e.test.ts`, `evals/e2e/test/connectors-e2e.test.ts` | Real daemon + real git repos + mock GitHub/GitLab/Gitea/Paperless HTTP servers |
| **31H — Python Integrations & Cold-Repo Auto-Seed** | `packages/sdk-python/**`, `packages/adapters/{pi,opencode}/**` | LiteLLM/CrewAI/Pydantic AI drop-ins + `autoSeedRepo` tests |
| **31I — OpenAPI 3.1, Docs, Skills & Release Check** | `apps/docs/**`, `apps/skills-portal/**`, `README.md`, `.cortex/checkpoint.md` | `validate-docs`, `build-manifest --check`, `zudoku build`, full 3-language gate |

Every slice undergoes independent `reviewer` (`local-agent`) audit before integration and final Coolify redeploy verification.
