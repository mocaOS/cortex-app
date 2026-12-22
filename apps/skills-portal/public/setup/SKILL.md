---
name: setup
version: "2.1.5"
description: Install and operate Cortex v2.1.5 locally — npx init, health/verify and incremental audit, scoped recall, Linux systemd and macOS launchd services, harness wiring, sources, the four-rung ladder with three tier lights and optional Vision, Vision triage, durable jobs, backup/restore, hub mode and troubleshooting.
category: core
status: active
license: Apache-2.0
---

# Setup — Install and Operate Cortex

```bash
npx @mocaos/cortex init
```

One command, no Docker, no Neo4j, no API key. Local SQLite (WAL, FTS5) with signed evidence, beliefs, tombstones, audit log and deterministic embedder; nothing leaves the machine. Bun and Node 22+ are both first-class (`bun:sqlite`/`node:sqlite`, no native addon). v1's Compose stack (Neo4j, FastAPI, Next.js, 9 GB containers) is **not** v2.

## Operations & Setup Quick-Decision Table

| Need to… | Run / read |
|---|---|
| Fresh install | `npx @mocaos/cortex init [--dir ~/.cortex]` (idempotent, offline; `cortex.db`, `identity.json`, `scope:private`) |
| Existing daemon | `cortex health --json`; `<dataDir>/daemon.json`; CLI auto-proxies a matching daemon |
| Service install | `cortex service install` (Linux systemd / macOS LaunchAgent); `cortex service status`; `/health` via `cortex health` |
| Hot backup/restore | `cortex backup --dir <d> --out <b>`; `cortex restore --from <b> --target <d>` (fail-closed; `--force` non-empty) |
| Audit verify | `cortex verify` (full); `cortex verify --incremental` / `--since-seq N` (checkpointed, caveat) |
| Jobs after restart | `GET /v1/jobs` / `cortex jobs list|get <id>` (daemon required; lost work `interrupted`) |
| Vision backfill/repair | `cortex vision [--dry-run|--retry-failed|--retry-image-id <id>]`; `POST /v1/vision`; `GET /v1/vision/status` |
| Conflicts | `GET /v1/conflicts?limit=&offset=&claimKey=&query=` or `cortex_conflicts` (`totalGroups`/`hasMore`) |
| Bounded graph | `GET /v1/graph?mode=why|neighborhood|entity|contested|stats|audit|full&limit=` (default 50, max 200) |
| Tier upgrade | Shared `CORTEX_LLM_*`; B = `CORTEX_RERANK_MODEL` (instant), C = `POST /v1/reembed`, D = `POST /v1/enrich` |
| Wire a harness | `cortex install <claude-code|opencode|openclaw|pi|hermes|all> [--dry-run]` |

## Install, verify, scopes

```bash
npx @mocaos/cortex init --dir ~/.cortex    # default ~/.cortex
cortex health                              # status/version/scope/counts (+ --json = full /health)
cortex verify                              # offline Ed25519 audit-chain check
cortex ingest-file README.md --scope scope:private
cortex record "Decision: annual-first pricing page ships 2026-12-15." \
  --source-uri "meeting://2026-12-08/pricing" --source-class human_document
cortex recall "pricing page decision" --k 3
```

`record` takes text positionally (no `--from`). `init` creates `cortex.db` (+`-wal`/`-shm`), `identity.json` (0600 Ed25519 principal), `scope:private`; `--scope` is the later-command default (`init` always creates `scope:private`). `cortex approve` adds a separate `curator.json`. No `status`/`doctor`/`migrate`/`reindex`/`bench`/`models`; use `health`, `verify`, `export-md`, idempotent `init`, `backup`/`restore`, `jobs`, `diagnose`; `cortex --help` is authority. `nothing_known` after `record` = scope/db mismatch.

**Verify:** `cortex verify` walks the full hash chain. `cortex verify --incremental` checks from the last persisted `verify_checkpoints` checkpoint to head and persists a new one on success (`--since-seq N` implies incremental); missing/mismatched row fails closed `checkpoint_hash_mismatch`. Honest caveat `coverage.fullVerificationRequiredForHistoricalTamper: true`: incremental never claims historical rows were re-scanned; full `cortex verify` is still required for historical tamper (full reports `false`).

### Scopes — read-wide, write-narrow

Each repo/project/team can be its own scope (`scope:repo-auth`, `scope:team-platform`) with separate policy, tombstones, audit chain and key grants.

```bash
cortex recall "q"                                   # every scope (unpinned)
cortex recall "q" --scope scope:repo-pricing        # one concrete scope
cortex recall "q" --scopes scope:repo-pricing,scope:repo-billing
cortex recall "q" --all-scopes                      # every scope (or --scope "*")
```

- `cortex_recall`, `/v1/recall`, `/v1/documents`, `/v1/graph/core`, `/v1/graph/entity` default to every authorized scope, clipped to key allowlist; explicit out-of-allowlist → `403 scope_forbidden`.
- **`CORTEX_SCOPE` pins both CLI recall and default writes to one scope** unless `--all-scopes` or `--scope "*"` is passed on recall (concrete `--scope` wins).
- `--all-scopes` is mutually exclusive with `--scopes` and concrete `--scope` (`400 invalid_request`); both are read selectors.
- Writes (`record`/`assert`/`forget`, approvals, watches, edges) are strictly single-scope; `"*"`/array mutation → `400 invalid_request`.

## Run as a service

```bash
cortex serve                         # http://127.0.0.1:8787 — REST + /mcp + /ui
cortex serve --port 8788 --host 127.0.0.1 --dir ~/.cortex
```

`serve` honours `CORTEX_HOST`/`CORTEX_PORT` when flags omitted (flags win); occupied port fails `EADDRINUSE` naming host/port. `--warmup` warms caches asynchronously (`GET /v1/warmup/status`); `/health` stays non-blocking.

**HTTP surface:** `/health`, `/v1/recall`, `/v1/record`, `/v1/assert`, `/v1/forget`, `/v1/forget/by-source`, `/v1/graph` (`?mode=why|neighborhood|entity|contested|stats|audit|full&limit=&offset=`, `core`/`neighborhood`/`entity`/`communities/search`/`build`), `/v1/graph/entity/:id/timeline`, `GET /v1/graph/communities/diagnose`, `/v1/enrich`+`/status`+`/abort`, `/v1/reembed`+`/status`+`/abort`, `/v1/jobs`+`/:id`, `/v1/vision`+`/status`, `/v1/ingest/batch|dir`, `/v1/evidence` (`?id=`, `/:id`, `/by-source`), `/v1/documents`, `/v1/sources/git` (`verify`, `browse`, `:id/sync`, `:id/abort`; `/v1/sources/github` aliases), `/v1/connectors`+`/v1/sources/connectors`, `/v1/archive` (+ unarchive), `/v1/pages` (`:slug/freshness`), `/v1/skills/compile`, `/v1/webhooks` (`:id`, `:id/test`), `/v1/conflicts` (`resolve`), `/v1/audit/deletion-certificate/:tombstoneId`, `/v1/stats`, `/v1/verify`, `/v1/warmup/status`, `/v1/curator/pending`, `/v1/approve`, `/mcp`, `/ui`.

**`/mcp` exposes 23 tools:** 14 legacy/core + 9 operator/read (`cortex_sources`, `cortex_pages`, `cortex_compile_skill`, `cortex_scope_ontology`, `cortex_conflicts`, `cortex_entity_timeline`, `cortex_evidence`, `cortex_deletion_cert`, `cortex_prune`); canonical eight-tool `cortex-mcp` is separate (`/mcp/SKILL.md`).

**Jobs:** `GET /v1/jobs?kind=&status=&scopeId=&limit=&offset=` + `/v1/jobs/:id` merge durable ledger and live jobs, scope-clipped (out-of-scope `404`); after restart running jobs read `interrupted`; summary `busy`/`running`/`queued`/`interrupted`. `cortex jobs [list|get]` requires a daemon.

**Diagnostics:** `cortex diagnose communities` is an offline zero-LLM read-only check opening local SQLite (`--dir`/`--scope`), not a daemon probe; daemon route is `GET /v1/graph/communities/diagnose`.

Set `CORTEX_API_KEY` before non-loopback binds: `--host` outside loopback (`0.0.0.0`, `::`, LAN) without auth refuses to start; pass `--api-key`/scoped keys or `--insecure-bind`. Loopback keeps implicit-owner auth. `CORTEX_CURATOR_TOKEN` guards `/v1/curator/pending` + `/v1/approve` (never accepted as agent key); `/health` shows tier/labels/model ids only.

### Service lifecycle — Linux and macOS

```bash
cortex service install                # write unit/plist then load it
cortex service status                 # unit/plist presence, enabled/active, runtime validity, macOS env staleness
cortex service uninstall              # stop/disable and remove unit/plist
cortex service install --dry-run      # render only; secrets as [REDACTED]
```

- **Linux:** `~/.config/systemd/user/cortex.service` with absolute `process.execPath` (`ExecStart` ignores shell `PATH`), pinned `Environment="PATH=<interpreter dir>:/usr/local/bin:/usr/bin:/bin"`, `EnvironmentFile=-%h/.config/cortex/cortex.env` (`-` tolerates missing), `Restart=on-failure`, `WantedBy=default.target`; then `systemctl --user daemon-reload` + `systemctl --user enable --now`; no user bus prints manual commands.
- **macOS:** `~/Library/LaunchAgents/eco.cortex.<name>.plist` (mode `0600`; default label `eco.cortex.cortex`); env values loaded into `EnvironmentVariables` at install time (`[REDACTED]` on `--dry-run`/`--json`); then `launchctl bootout` (best-effort) + `launchctl bootstrap gui/$(id -u) <plist>`. Re-run `cortex service install` after editing `cortex.env`; uninstall runs `launchctl bootout gui/$(id -u) <plist>` and removes the plist.
- `cortex service status` checks unit/plist state, enabled/active, runtime validity, macOS env staleness (env newer than plist). It does NOT call `/health` — use `cortex health`. Missing bus → `unknown` + warning.

### One writer per SQLite file

Stop the daemon before offline mutating commands (`import-v1`, prune, CLI backfill), then restart:

```bash
# Linux stop / macOS stop
systemctl --user stop cortex.service
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/eco.cortex.cortex.plist

cortex import-v1 ~/backups/cortex-v1-export.zip --scope scope:team:docs \
  --env-file ~/.config/cortex/cortex.env    # fail-closed embedder guard, streaming + resumable

# Linux start / macOS start
systemctl --user start cortex.service
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/eco.cortex.cortex.plist
```

`GET /health` reads while running (read-only, no WAL lock); concurrent writers risk `database is locked`. Embedder mismatch fails closed `v1_import.embedder_mismatch`; `--env-file` remedies, `--allow-default-embedder` opts in.

### CLI auto-proxy, `--local`, `--daemon`

`cortex serve` publishes `<dataDir>/daemon.json` (address, PID, db path, principal). Local write-first verbs probe it: a live daemon on the same store/principal **auto-proxies** over `/v1/*`, so CLI and daemon are never two writers. `--local` opens SQLite directly (daemon stopped, or imports/backfills/pruning). `--daemon <url>`: `daemon.unreachable`/`daemon.mismatch`/`daemon.auth_required`, never silent local fallback.

## Harness install — `cortex install <harness|all>`

```bash
npx @mocaos/cortex install hermes            # or: openclaw | pi | opencode | claude-code | all
npx @mocaos/cortex install all --dry-run     # planned files and key diffs, nothing written
npx @mocaos/cortex uninstall opencode        # remove only Cortex-owned entries
```

| Harness | What `cortex install` writes |
|---|---|
| `claude-code` | `<project>/.mcp.json` (`"type":"http"`) + recall/checkpoint hooks in `~/.claude/settings.json` |
| `opencode` | `<project>/opencode.json` — `mcp.servers.cortex` + `cortex-local`, `codemode:false` |
| `openclaw` | `~/.openclaw/openclaw.json` — `mcp.servers` + `skills.entries.cortex` env |
| `pi` | `<project>/.pi/settings.json` extension + `<project>/.pi/mcp.json` (`"exposure":"direct"`) |
| `hermes` | `$HERMES_HOME/cortex.json` (`url` only by default; `scope` only with `--scope <id>`) + `$HERMES_HOME/plugins/cortex/status.json` (0600) |

**Hermes:** writes only the sidecar (`url`; keeps OB-17 multi-scope recall unpinned, `scope` only on explicit `--scope <id>`, pre-existing user keys preserved) + `status.json`. The **six Python/YAML/MD provider files** are copied separately into `$HERMES_HOME/plugins/cortex/` and activated via `hermes memory setup`. `$HERMES_HOME` honoured (`~` expanded); `--home /x` isolates from ambient `$HERMES_HOME` (`/x/.hermes`).

**Rules:** deep-merge beside unrelated providers/agents/servers/hooks; `<file>.cortex.bak` (0600) written **only when rewriting an existing file**, never overwritten later; reruns report `unchanged`; `uninstall` removes only Cortex-owned keys. `all` skips undetected harnesses with a reason; explicit targets always install. Flags: `--home`, `--project`, `--cortex-url`, `--scope`, `--api-key`, `--dry-run`. Order: auto-detect (`GET /health`, catalog/`GET /v1/connectors`, `install all --dry-run`) → install → ask only undetectable values (remote baseUrl + key; tier endpoint/key/model; git vendor/repo + least-privilege PAT; connector `required:true` fields). Detail: `/mcp/SKILL.md`, `/pi`, `/hermes`, `/openclaw`, `/opencode`, `/claude-code`.

## Connectable sources catalogue

Every source writes through one `WriteGateway`: signed evidence, deterministic hashes, scope isolation, value-keyed deletion cascades.

### Git forges — `github` | `gitlab` | `gitea`

Cloud/self-hosted LAN, nested GitLab subgroups, optional wiki, zero-LLM Code-as-Graph (TS/JS/Py/Go/Rust), content-hash sync, backoff cap 24 h, abort/unlock; tokens AES-256-GCM at rest (`hasToken`, `tokenLast4`).

| Forge | Least privilege | Wiki adds |
|---|---|---|
| GitHub | fine-grained `Contents: Read-only` + `Metadata: Read-only` | classic `repo` (`<repo>.wiki.git`) |
| GitLab | `read_api` + `read_repository`, or fine-grained *Code: Download* + *Project: Read* + *Repository: Read* | *Wiki: Read* |
| Gitea | `Repository: Read` (`read:user` not needed) | same repo read scope |

`read_user` / *User: Read* is **never required**; `403 insufficient scope` at `GET /user` = valid least-privilege token; `401` → `403 forge_auth_failed`. `POST /v1/sources/git` fields `{vendor, scopeId, name, repoUrl, branch, globs, token?, wikiEnabled?, autoSyncMinutes?, baseUrl?}` (`0` manual; backoff 24 h); status `last_commit_sha`/`last_synced_at`/`last_status`/`document_count`. Shallow single-branch clone in `<dataDir>/repos/<id>`, ingests `<vendor>://<namespace>/<repo>/<path>`, forgets deleted files. MCP `cortex_sources({action:"git_verify|git_browse|git_connect|git_sync|git_abort"})`; HTTP `POST /v1/sources/git/verify|browse`, `GET|POST /v1/sources/git`, `PATCH|DELETE /v1/sources/git/:id`, `POST .../:id/sync|abort`; `/v1/sources/github*` aliases.

### Connector plugins — thirteen built in

Plugin exports `id`, `label`, `description`, `configSchema`, `validateConfig`, `verify`, `fetchDelta`; unused plugins cost zero. `cortex_sources({action:"catalog"})` / `GET /v1/connectors` serves live `configSchema`: ask each `required:true` field, optional filters as one question; `/ui` renders the same form. MCP `connector_verify|connector_connect|connector_sync`; HTTP `POST /v1/connectors/:pluginId/verify`, `GET|POST /v1/sources/connectors`, `PATCH|DELETE /v1/sources/connectors/:id`, `POST /v1/sources/connectors/:id/sync|abort`.

| Plugin (`id`) | Ask the user for |
|---|---|
| **Paperless-ngx** (`paperless-ngx`) | URL (no `/api`) + read-only token; optional tag/correspondent/doc-type/storage-path IDs |
| **Web Crawler** (`web-crawl`) | seed URLs; optional sitemap/depth/prefix filters |
| **WebDAV** (`webdav`) | URL; optional folders + user/password (Synology/QNAP/ownCloud/Koofr/Hetzner/Seafile/MagentaCLOUD/rclone/dufs) |
| **Nextcloud** (`nextcloud`) | URL + username + App Password; optional folders |
| **Dropbox** (`dropbox`) | folders; access token or PKCE refresh token + app key |
| **Google Drive** (`gdrive`) | Service Account JSON key; optional shared folder IDs |
| **OneDrive** (`onedrive`) | folders; access token or public-client refresh token + client ID |
| **SharePoint** (`sharepoint`) | tenant + client id + secret + site URL; optional drives |
| **YouTube** (`youtube`) | video/playlist/channel URLs or `@handle`; caption languages |
| **Notion** (`notion`) | integration token; optional page IDs/databases/search cap |
| **Slack** (`slack`) | bot token `channels:history` (+`channels:read`); optional channels/caps |
| **S3 / MinIO / R2** (`s3`) | bucket + access key + secret key; optional region/endpoint/prefix/path-style/max size |
| **Linear** (`linear`) | API key; optional team keys/archive toggle/cap |

Cursors are opaque (Paperless-ngx `modified__gt`); source dates become `validAt`, secrets AES-256-GCM, upstream removals issue `delete`. Paperless-ngx reference: `baseUrl` + token (`Authorization: Token <token>`), optional `tagIds`, `correspondentIds`, `documentTypeIds`, `storagePathIds`.

### Local, memory, harnesses, outputs

- **Files/dirs:** `POST /v1/ingest/batch` (Markdown, PDF, DOCX, PPTX, XLSX, EPUB, HTML, XML, CSV, JSON, YAML + Code-as-Graph TS/JS/Py/Go/Rust), `POST /v1/ingest/dir`; CLI `ingest-file`, `ingest-dir` (`<dir|zip>`, `--checkpoint`, `--reconcile`, `--ocr`), `watch-dir --once`, `ingest-git`; `autoSeedRepo:true` Pi/OpenCode.
- **Importers** (`--scope`, `--dry-run`, `--json`; replay-safe): `import-cogx` (checksummed; `--no-verify-checksums`, `--require-checksums`, `--on-tamper`), `import-mem0`, `import-v1` (`--env-file`, `--reset-phase`, `--force-reimport`), `import-letta`, `import-openclaw` (retractions tombstone), `import-okf` (OKF v0.2 trust tiers/`stale_after`/retractions).
- **Harnesses/SDKs/webhooks:** `cortex-mcp` (eight canonical tools, stdio/HTTP), daemon `/mcp` (23 tools), `@mocaos/cortex-client` (TS + Vercel AI `createCortexTools`), `mocaos-cortex` Python SDK (OpenAI Agents, LangGraph, LiteLLM, CrewAI, Pydantic AI), `cortex install`; signed `GET|POST /v1/webhooks` (+`:id`, `:id/test`) for `watch.delta`, `conflict.detected`, `sync.completed`, `sync.failed` (`X-Cortex-Signature-256`).
- **Outputs/policy:** pages (`cortex_pages`, `/v1/pages`, `:slug/freshness`); `compile-skill` (`cortex_compile_skill`, `/v1/skills/compile`, `--name --description --category --max-beliefs --include-contested --claim-key --out --check`); `ScopeOntology` (`cortex_scope_ontology`, `POST|PATCH /v1/scopes` `ontology`/`null`); `task` kind (FTS-only). Curator `cortex approve <beliefId> --curator-id human:curator` uses `<dataDir>/curator.json` + exact `payloadHash` (only path to `accepted` in `org`). Feeders (`GitFeeder`/`FolderFeeder`) chunk structurally, hash-dedupe, detect deletes/renames, sign evidence.

## The modular ladder — four rungs, three tier lights, optional Vision

Shipped **Tier A (Basic)**: zero keys, zero sockets, zero model files. Higher rungs are env edits — never migrations, re-uploads or re-indexes (same schema, five retrieval arms, `WriteGateway`, `/v1/*`). `/health` → `capabilities` is the source of truth.

`CORTEX_LLM_BASE_URL` + `CORTEX_LLM_API_KEY` set **once**, inherited by `CORTEX_EMBEDDING_MODEL`, `CORTEX_RERANK_MODEL`, `CORTEX_INGEST_MODEL`; strict: role-specific `CORTEX_<ROLE>_BASE_URL`/`_API_KEY` wins, else shared pair, else **OFF** (absent = off, no vendor fallback/empty bearer; model without endpoint = `role_endpoint_missing`; keys env-only, never echoed). Legacy `CORTEX_RERANK=on|off`, `CORTEX_BUILDER_*` accepted.

| Variable | Purpose | Default |
|---|---|---|
| `CORTEX_LLM_BASE_URL` / `CORTEX_LLM_API_KEY` | shared pair for every role | unset — all off |
| `CORTEX_RERANK_MODEL` | `cpu`, `off`, ONNX preset (`onnx:hs-rerank-1`/`onnx:ms-marco-minilm`), or HTTP `POST {base}/rerank` | `cpu` |
| `CORTEX_EMBEDDING_MODEL` (+ `_DIM`) | dense/multimodal embeddings; dim learned unless pinned | unset — hash embedder |
| `CORTEX_INGEST_MODEL` | LLM graph/belief/alias/community enrichment | unset — no graph |
| `CORTEX_INGEST_CONCURRENCY` | worker pool `1..64` (`16`+ local GPU) | `2` |
| `CORTEX_AUTO_ENRICH` | bounded `enrich` after writes commit | off |

### The four rungs

| Rung | You add | What it buys | How |
|---|---|---|---|
| **A** Basic | nothing | FTS5 BM25 + zero-LLM Auto-KG + HippoRAG-2 PPR + built-in CPU rerank; zero keys/sockets | shipped default |
| **B** Improved — GPU reranker | `CORTEX_RERANK_MODEL=<model>` (endpoint from shared pair) | GPU reranker via `/v1/rerank`; 15–250 ms on opted-in recall; no ingest cost | set var — instant, in place |
| **C** Embeddings — dense embeddings | `CORTEX_EMBEDDING_MODEL=<model>` | paraphrase, cross-lingual, multimodal recall via arm 2 | set var, then `POST /v1/reembed` |
| **D** Full Stack — LLM graph | `CORTEX_INGEST_MODEL=<model>` + `CORTEX_INGEST_CONCURRENCY` | parallel LLM graph/belief ingestion, aliases, community summaries | set vars, then `POST /v1/enrich` (or `CORTEX_AUTO_ENRICH=on`) |

```bash
CORTEX_LLM_BASE_URL=http://127.0.0.1:4000/v1 CORTEX_LLM_API_KEY=...
CORTEX_RERANK_MODEL=Qwen/Qwen3-VL-Reranker-2B        # rung B: instant in place
CORTEX_EMBEDDING_MODEL=Qwen/Qwen3-VL-Embedding-2B   # rung C: then POST /v1/reembed
CORTEX_INGEST_MODEL=<llm> CORTEX_INGEST_CONCURRENCY=32  # rung D: then POST /v1/enrich
```

Rules: tier changes never alter stored data; vectors carry `embedder_id`+`dim` (`embedder_mismatch` across spaces); enrichment is background, kill-safe, checkpoint-resumed; downgrade = unset var (arm `skipped` + `embedding_unconfigured`/`ingest_unconfigured`, re-upgrade instant); models fail open (reranker outage keeps fused order; ONNX degraded reports `mode:"cpu"`, `degraded:true`, `degradedReason`). `POST /v1/enrich`: ≤`12` chunks (`14,000` chars)/call, `4,096` tokens, batch bisection, `retireAutoScaffolding:true`, `skipped_low_signal` at 0 calls/0 tokens (`graphComplete` can reach 100%); aborts preserve progress; `profile` deprecated no-op.

**Bounded `CORTEX_AUTO_ENRICH`:** ≤ `MAX_AUTO_FOLLOW_UP_PASSES = 2`, coalesced per scope, constraint-intersected (`sourceUris`, `maxChunks`); halts with `pass_cap`, `no_progress`, `budget_exhausted`, `constraint_intersection_empty`, `no_eligible_source`; scoped expansion cap `200` URIs. `POST /v1/enrich` takes `sourceUri` or `sourceUris` (deduped max `200`; more `400 invalid_request`); scope-wide incremental skips `(evidence_id, content_hash)` in `enrichment_state`. `GET /v1/documents?enrichment=all|tier_d|enriched|unenriched|gaps|partial|embedded|basic`; `DELETE /v1/documents` retracts via tombstones/audit.

### Three tier lights and optional Vision

`/ui` shows **three tier lights** from `GET /health` → `capabilities`:

| Light | Field | Reads |
|---|---|---|
| **Rerank** | `capabilities.reranker` | `active`, `mode: cpu|gpu|onnx|off`, `model`, optional `degraded`/`degradedReason` |
| **Embeddings** | `capabilities.embeddings` | `active`, `mode: hash|remote|onnx`, `model`, `concurrency` |
| **LLM Graph** | `capabilities.llmIngestion` | `active`, `model`, `concurrency`, `autoEnrich` |

Optional fourth **Vision** ← `capabilities.vision`: `{active, mode:"dedicated"|"fallback"|"off", model, concurrency, reason}` (`dedicated` = `CORTEX_VISION_MODEL` + optional `CORTEX_VISION_BASE_URL`/`_API_KEY`; `fallback` = `CORTEX_INGEST_MODEL`; `off` = no captions); reason `vision_unconfigured`/`vision_unavailable`/`vision_probe_failed` when inactive; dry run never probes, real run probes once and latches. `capabilities.docling.configured` (`DOCLING_SERVICE_URL`) is a plain block; `CORTEX_EMBEDDING_MULTIMODAL` embeds images, not captions.

**Absent vs off:** static `cortex serve` omits `capabilities.vision`/`docling` when unconfigured; derived `/health` emits `vision:{active:false, mode:"off", reason:"vision_unconfigured"}` and `docling:{configured:false}` — absent OR `active:false` both read off. A light reflects a probe/artifact, never a route/model name; `/health` reports tier, labels, model ids only; additive counters read 0 on missing tables.

| Action | Start | Poll | Abort | Requires |
|---|---|---|---|---|
| Embeddings | `POST /v1/reembed` `{scope, concurrency?, batchSize?, force?}` | `GET /v1/reembed/status?jobId=`/`?scope=` | `POST /v1/reembed/abort` | embedding role |
| Graph | `POST /v1/enrich` `{scope, mode?:"full"\|"communities", concurrency?, chunksPerCall?, retireAutoScaffolding?, sourceUri?, sourceUris?}` | `GET /v1/enrich/status?jobId=`/`?scope=` | `POST /v1/enrich/abort` | `CORTEX_INGEST_MODEL` |
| Vision | `POST /v1/vision` `{scope, sourceUri?, retryFailed?, retryImageId?, maxImages?, concurrency?}` | `GET /v1/vision/status?jobId=`/scope | `POST /v1/vision/abort` | vision role |

`reembed` writes beside existing rows, flipping active `embedder_id` only on completion. `graphComplete` is honest (`activeEvidence > 0 && enriched + skipped >= activeEvidence`), `done + skipped + errors == total`; `202` never implies completion; `chunksPerCall` 1–24 (default 12). Non-blocking, idempotent, resumable (second start re-attaches); `enrich` names `llm_ingestion_not_configured` without ingest model.

### Vision backfill and failure triage

```bash
cortex vision                          # caption pending images
cortex vision --dry-run                # plan only: no probe, no model call, no write
cortex vision --retry-failed           # include retryable failed images
cortex vision --retry-image-id <id>    # retry exactly one failed image, even permanent
cortex vision --scope <id> --source <uri> --max-images <n> --concurrency <n>
cortex vision status --daemon http://127.0.0.1:8787 --job <id>   # or: cortex vision abort --daemon ... --job <id>
```

`POST /v1/vision` → `202` + `jobId` (or `alreadyRunning:true`); `409 vision_busy` if another vision job runs for the scope (single-image `retryImageId` never folds into another target). `GET /v1/vision/status` is durable after restart (ledger `kind:"enrich"`, `phase:"vision"`), returning progress, `visionCoverage`, `failedImages` (bounded 20), verdict. `imagesFailedRetryable` (transient/unknown; `--retry-failed`) vs `imagesFailedPermanent` (`vision.invalid_image`, missing blob; only `--retry-image-id`). `visionSettled` = no pending and no retryable failure remains (permanents may remain); strict `visionComplete` = every image captioned or `skipped_low_signal`, separate from `graphComplete`. JPEG rejected as `vision.invalid_image` gets one automatic **JPEG rescue** re-encode to PNG (fail-closed if unsupported/oversized); text-only model latches `vision_unavailable`. `abort` stops; `vision status` reads diagnostics.

### Durable jobs, paginated conflicts, bounded graph

- **Jobs:** `GET /v1/jobs?kind=ingest|enrich|reembed|forget&status=&scopeId=&limit=&offset=` (default 20, max 200) + `GET /v1/jobs/:id` merge ledger + live jobs, scope-clipped (out-of-scope `404`); lost work after restart is `interrupted`; `cortex jobs` needs a daemon.
- **Conflicts:** `GET /v1/conflicts?scope=&limit=&offset=&claimKey=&query=` returns contradictions + provenance (`totalGroups`/`hasMore`); REST omitted `limit` = all max `500`; MCP `cortex_conflicts` default `50` max `200`; resolve via `POST /v1/conflicts/resolve` (`accept_winner`|`retract_both`) or `cortex conflicts resolve`.
- **Graph:** `GET /v1/graph?mode=why|neighborhood|entity|contested|stats|audit|full&limit=&offset=` (7 modes; default 50, cap 200; neighborhood depth 1 max 4, max 400 edges; allowlist-checked). Bare `GET /v1/graph` without `mode`/`limit` = **unbounded legacy** read; `mode=why` needs `belief_id`; omitted mode derives `why`/`neighborhood` from `belief_id`/`entity`, else `full`.

### Progressive onboarding & verified ladder

Never block first upload on a model: `init` → `serve` → probe `GET /health` + `GET {base}/v1/models` → **upload immediately on Tier A** (`/ui → Documents`, `ingest-file`, `watch-dir`) → configure highest rung that probes clean (shared pair + roles; `POST /v1/reembed` if embeddings appear; background `POST /v1/enrich`). Offline → stay Tier A. Upgrades = env edits + background backfill, never re-upload.

Verified ladder (1,776 docs, 280 queries, 7 suites, 0 forbidden hits, 0 provider errors; `--scale standard --cache-off --rerank-prefix`, `Qwen/Qwen3-VL-Reranker-2B`, `Qwen/Qwen3-VL-Embedding-2B`, `jcartu/WARMIND-1017-DUO-FLARE-gb202`): 5-core composite **A 72.71 → B 75.37 (+2.66) → C 88.66 (+15.95) → D 93.29 (+20.58)**; all-suite 67.59 → 88.63. `--cache-off` disables disk L2; in-run L1 dedupe `2,277` hits (`7` in C, `2,270` in D). Full per-suite/hop tables: `/cortex/SKILL.md#tiers-verified-benchmarks--progressive-setup`. Optimize via `/health` + `/v1/reembed/status` + `/v1/enrich/status`: B zero ingest cost, C cross-lingual `0.493→0.938`, D +15.40 pp multi-hop (`82.62` vs `67.22`) and community summaries `0→58.3%`; stay A for zero keys/offline/sub-400 ms p95. No re-upload/tombstone loss. Receipts `evals/v1-comparison/`, `/v1-vs-v2`.

## Backup, restore, export, upgrade

```bash
cortex backup --dir ~/.cortex --out ~/backups/cortex-$(date +%F)   # hot VACUUM INTO
cortex restore --from ~/backups/cortex-$(date +%F) --target ~/.cortex-restored
cortex restore --from <backupDir> --target <restoreDir> --force    # non-empty target
```

`cortex backup` (hot, daemon may run) writes a `cortex/backup@2` manifest + snapshot, verifying checksums, SQLite integrity, audit chain and counts (`schema`, `auditHeadHash`, `manifestDigest`, `counts`; `--verify`/`--json`). `restore` is fail-closed (`restore.checksum_failed`, `restore.audit_invalid`), verifying checksums + audit chain **before** touching the target, then publishes atomically, reopens and rebuilds from evidence; `--force` for non-empty target.

Fallback with no writer: `cp -a ~/.cortex ~/backups/cortex-$(date +%F)` (`cortex.db`, `-wal`/`-shm`, `identity.json`; `curator.json` separately for curator signatures). `cortex export-md <outDir>` writes an OKF v0.2 Markdown projection for archival — not a live replica. Without `identity.json` signatures fail. **Upgrade:** `cortex backup` (or stopped-writer copy) → `npx @mocaos/cortex@latest health` (applies schema idempotently) → `cortex verify` (or `verify --incremental` with caveat).

## Zero-Docker footprint & hub mode

| Item | Typical |
|---|---|
| Install size | under 60 MB (no native addons, no default model download) |
| Cold start / evidence write / write-to-readable | <300 ms / <5 ms / <10 ms |
| Recall p95 | <50 ms local SQLite store at 100k–1M rows on a laptop (single-query floor); measured 7-suite Tier A query p95 `387.5 ms` (`61.2 ms` p50) — see `/cortex/SKILL.md#tiers-verified-benchmarks--progressive-setup` |

Hub (`@mocaos/cortex-hub`) is the shared always-on instance:

```bash
CORTEX_HUB_ADMIN_KEY="$(openssl rand -hex 32)" \
  cortex-hub --db .cortex/hub.db --port 7420 --host 0.0.0.0
```

Flags win over `CORTEX_HUB_*` env. Hub identity is an Ed25519 keypair at `--identity` (0600). Hub adds scoped API-key auth (`POST /v1/admin/keys`, `/auth/SKILL.md`), roles `reader < writer < curator < admin`, per-key scope allowlists (`dept:*`; `403 scope_violation`), rate limits (`429 rate_limited`), OIDC/JWT (`CORTEX_HUB_JWT_ISSUER`), Prometheus metrics, `/ui`, eight-tool MCP at `POST /mcp`. Terminate TLS yourself; never expose plain HTTP. Replicas: `cortex sync --peer https://hub.example.org --scope scope:team:x` pulls set-union bundles, verifies per-author hash chains, applies monotonic tombstones, rejects hash-denylist entries; convergence is hash equality, not row counts.

## Troubleshooting

| Symptom | Cause → Fix |
|---|---|
| `FTS5 missing` | Node lacks FTS5 → Node 22+ official build or Bun |
| `database is locked` | Two writers / WAL copy → one writer; stop daemon before copying |
| Recall `nothing_known` | Scope/db mismatch → compare `cortex health`; align `--scope`/`--dir`/`--all-scopes` |
| `scope.not_found`/`scope_unknown` | Missing scope → `cortex scopes list`; `cortex scopes create <name> --kind team --id scope:team:x` |
| `embedder_mismatch` | Other embedder vectors → `POST /v1/reembed` for scope |
| `checkpoint_hash_mismatch` | Checkpoint missing/changed → run full `cortex verify` to audit history (then inspect/repair checkpoint state) |
| `401` after enabling auth | No/wrong key → issue scoped key (`/auth/SKILL.md`) |
| `403 scope_forbidden`/`scope_violation` | Key allowlist excludes scope → allowed scope or wider key |
| `EADDRINUSE` | Port occupied → `cortex serve --port 8788` or `CORTEX_PORT` |
| `daemon.unreachable`/`mismatch`/`auth_required` | `--daemon` failed → fix URL/principal/key; `--local` only when stopped |
| `service status` lacks `/health` | Never calls `/health` → `cortex health --json` |
| macOS ignores edited `cortex.env` | Env loaded into plist at install → re-run `cortex service install` |
| Vision `vision_unconfigured` | No vision/builder role → set `CORTEX_VISION_MODEL` (+endpoint/key) or `CORTEX_INGEST_MODEL` |
| Vision failures stuck/looping | Retryable vs permanent → `--retry-failed` vs `--retry-image-id <id>` |
| `409 vision_busy` | Different vision job → wait/abort or retry matching `retryImageId` |
| `llm_ingestion_not_configured` | `POST /v1/enrich` without ingest model → set `CORTEX_INGEST_MODEL` (+shared pair) |
| Git verify `forge_auth_failed` | Expired/revoked PAT (`401`) → re-issue minimal scopes |
| Git sync stuck/locked | Hanging clone → `POST /v1/sources/git/:id/abort` |
