---
name: setup
version: "2.0.0"
description: Use this skill to install Cortex in one minute without Docker — npx @mocaos/cortex init, embedded SQLite and FTS5, the zero-key Tier A engine (CPU rerank, zero sockets), self-service harness wiring through cortex install plus auto-detection, the cortex service install|status|uninstall systemd user unit with CORTEX_HOST/CORTEX_PORT and the single-writer offline-import rule, the complete connectable-sources catalogue (GitHub/GitLab/Gitea, thirteen zero-dependency built-in connectors, files, memory imports, MCP/SDK bridges, knowledge outputs, signed webhooks), one shared CORTEX_LLM_* provider pair inherited by the four-rung ladder (GPU rerank → embeddings → unified Tier D LLM graph with wire-level enrichment abort), the three /health capability lights, non-destructive /v1/reembed and /v1/enrich upgrades, curator approval, delta feeders, plus optional hub mode and export.
category: core
status: active
license: Apache-2.0
---

# Setup — Install Cortex

One command, no Docker, no Neo4j, no API key:

```bash
npx @mocaos/cortex init
```

You get a local SQLite database with FTS5, WAL, signed evidence, beliefs, tombstones, an
audit log, and a built-in deterministic embedder. Nothing leaves the machine.

## What you probably got wrong

1. **v1's Compose stack is not the v2 install.** No Neo4j, no FastAPI, no Next.js frontend,
   no 9 GB of containers, no mandatory LLM extraction bill.
2. **No API key is required locally.** Keys matter when you expose HTTP to another
   process or run a hub. A private local scope with a local identity key is the default.
3. **Embeddings are local by default.** `cortex-ngram-hash-v2@256` is deterministic,
   offline, and works for English and German in well under a millisecond. Optional
   HTTP/ONNX embedders are opt-in, not a prerequisite.
4. **Bun and Node 22+ are both first-class.** `bun:sqlite` on Bun, `node:sqlite` on
   Node 22+, chosen at runtime. No native npm addon is compiled.
5. **There are not as many subcommands as the old docs claim.** `cortex status`, `doctor`,
   `migrate`, `reindex`, `bench` and `models` do **not** exist. Use `cortex health`,
   `cortex verify`, `cortex export-md` and `cortex init` (idempotent) instead. `cortex backup`
   and `cortex restore` wrap hot `VACUUM INTO` snapshots, and `cortex jobs` and
   `cortex diagnose communities` inspect a running daemon. `cortex --help` is the authority.

## Install

```bash
# local instance (default data dir: ~/.cortex)
npx @mocaos/cortex init

# or choose the data directory explicitly
npx @mocaos/cortex init --dir ~/.cortex
```

`--scope` is the default scope for later commands (`scope:private` if unset); `init` itself
always creates `scope:private`.

`init` is idempotent and needs no network. It creates:

```
~/.cortex/
  cortex.db          SQLite (WAL) — evidence, beliefs, entities, audit, tombstones
  cortex.db-wal
  cortex.db-shm
  identity.json      Ed25519 principal identity for this machine (mode 0600)
```

and one scope, `scope:private`, owned by that identity. `cortex approve` later adds a
separate `<dir>/curator.json` keypair; it is deliberately not the same key as
`identity.json`.

## Verify

```bash
npx @mocaos/cortex health          # status, version, scope, evidence/belief counts (+ --json)
npx @mocaos/cortex verify          # offline Ed25519 audit-chain verification
```

`health` prints `status`, `version`, `scope`, scope count, evidence and belief counts; with
`--json` it prints the whole `/health` body, including `capabilities` and the
evidence-engineering telemetry counters described below. `verify` walks the hash chain and
reports entries checked, or the exact failures.

Smoke test:

```bash
npx @mocaos/cortex ingest-file README.md --scope scope:private
npx @mocaos/cortex record "Decision: annual-first pricing page ships 2026-12-15." \
  --source-uri "meeting://2026-12-08/pricing" --source-class human_document
npx @mocaos/cortex recall "pricing page decision" --k 3
```

`record` takes the text as a positional argument (there is no `--from` flag); `ingest-file`
is the command that reads a file, parses HTML/CSV/DOCX/PPTX/EPUB/PDF/JSON/YAML and records
signed evidence per structural block.

If recall returns `nothing_known` right after a record, you are reading a different scope
or a different database. Compare `cortex health` for both.

## Scopes — read-wide, write-narrow

Organize each repository or project as its own scope (`scope:repo-auth`, `scope:repo-billing`,
`scope:team-platform`) so each unit keeps its own acceptance policy, tombstone ledger, audit
chain and API-key grant. Reads span the whole brain by default; writes do not:

```bash
# reads default to every authorized scope — no --scope needed
cortex recall "pricing page decision"
cortex recall "pricing page decision" --scope scope:repo-pricing          # one repo
cortex recall "pricing page decision" --scopes scope:repo-pricing,scope:repo-billing   # subset
```

- `cortex_recall`, `/v1/recall`, `/v1/documents`, `/v1/graph/core` and `/v1/graph/entity`
  search every scope the caller's key can read when the scope is omitted or `"*"` — full
  Cortex, automatically clipped to the key's allowlist.
- Narrow with `scope_id: "scope:repo-a"` (one scope, byte-identical single-scope pipeline) or
  `scope_ids: ["scope:repo-a", "scope:repo-b"]` (a subset, one globally comparable ranking).
  An explicit scope outside the key's allowlist fails closed with `403 scope_forbidden`.
- `cortex_record`, `cortex_assert`, `cortex_forget`, approvals, watches and graph edges stay
  strictly single-scope; `"*"` or an array on a mutation is `400 invalid_request`.

## Run as a service

```bash
cortex serve                 # http://127.0.0.1:8787 — REST + /mcp + /ui
cortex serve --port 8788 --host 127.0.0.1 --dir ~/.cortex
```

Endpoints: `/health`, `/v1/recall`, `/v1/record`, `/v1/assert`, `/v1/forget`,
`/v1/graph` (plus `?mode=why|neighborhood|entity|contested|stats|audit|full&limit=&offset=`)
with `core`, `neighborhood`, `entity`, `communities/search`, `build`,
`/v1/graph/entity/:id/timeline` (`?datedOnly=true` keeps only explicitly dated events),
`/v1/enrich` + `/v1/enrich/status` + `/v1/enrich/abort`,
`/v1/reembed` + `/v1/reembed/status` + `/v1/reembed/abort`,
`/v1/ingest/batch`, `/v1/ingest/dir`, `/v1/evidence` (`?id=`), `/v1/evidence/:id`,
`/v1/evidence/by-source`, `/v1/documents`,
`/v1/sources/git` (+ `verify`, `browse`, `:id/sync`, `:id/abort`) with the
`/v1/sources/github` aliases, `/v1/connectors` and `/v1/sources/connectors`,
`/v1/pages` (+ `:slug`, `:slug/freshness`), `/v1/skills/compile`, `/v1/keys`, `/v1/work`,
`/v1/watch`, `/v1/webhooks` (+ `:id`, `:id/test`),
`/v1/conflicts` (+ `?limit=&offset=&claimKey=&query=` and `resolve`),
`/v1/audit/deletion-certificate/:tombstoneId` (+ `verify`), `/v1/prune`, `/v1/scopes`,
`/v1/verify`, `/mcp` (JSON-RPC bridge, protocol `2026-07-28`),
`/v1/curator/pending`, `/v1/approve`, `GET /v1/jobs` (+ `GET /v1/jobs/:id`),
`GET /v1/graph/communities/diagnose`, `GET /v1/warmup/status`, and the zero-build inspector
at `GET /ui`.

**Jobs, diagnostics, warm-up and snapshots.** `GET /v1/jobs?kind=&status=&scopeId=&limit=&offset=`
(and `GET /v1/jobs/:id`, CLI `cortex jobs [list|get]`) merges the durable job ledger with
active in-memory `ingest`/`enrich`/`reembed`/`forget` jobs, clipped strictly to the caller's
scope allowlist. `GET /v1/graph/communities/diagnose` (`cortex diagnose communities`) is a
zero-LLM, read-only check of why a scope has no community summaries, with an actionable next
command. `cortex serve --warmup` (plus `--warmup-scopes` / `--warmup-max-scopes`) warms recall
caches asynchronously after listen while `/health` stays non-blocking and reports additive
`warmup` telemetry; full results are on `GET /v1/warmup/status`. `cortex backup` / `cortex restore`
wrap hot `VACUUM INTO` snapshots with checksum and audit verification, and
`CORTEX_RERANK_MODEL=onnx:hs-rerank-1` (or `onnx:ms-marco-minilm`) runs real local ONNX pair
scoring with honest degraded-fallback reporting when a model fails to load.

Two write paths, one difference worth knowing: `POST /v1/record` takes one payload you chunk
yourself and keeps your `sourceUri` verbatim, so external canonical URLs survive;
`POST /v1/ingest/batch` parses the files and assigns `upload://…` source URIs.

`/ui` is the **Graph Explorer & Human Curator Workbench**: one self-contained HTML
document from `@mocaos/cortex-inspector` with a graph/lineage view, live counters, a
pending + contested approval queue, and an offline audit badge. It is mounted before
`X-API-Key` auth so a browser can load it; writes still go through the curator token.
`CORTEX_CURATOR_TOKEN` protects `GET /v1/curator/pending` and `POST /v1/approve`, and that
token is never accepted on the agent `X-API-Key` routes.

Set `CORTEX_API_KEY` before binding to anything other than loopback. The daemon's `/mcp`
bridges 12 core tools plus 9 operator/read tools (sources, pages, compiled skills, ontology,
conflicts, entity timeline, evidence, deletion certificates, prune); the canonical eight-tool
server is separate — see `/mcp/SKILL.md`.

`serve` honours `CORTEX_HOST` and `CORTEX_PORT` (both already in `.env.example`) when
`--host` / `--port` are omitted; a flag wins. An occupied port fails with a clear
`EADDRINUSE` message naming the host and port.

### Keep it running — `cortex service`

```bash
cortex service install     # ~/.config/systemd/user/cortex.service, systemctl --user enable --now
cortex service status      # unit state + the GET /health snapshot
cortex service uninstall   # stop, disable, remove the unit
```

`install` writes a systemd **user** unit whose `ExecStart` uses an **absolute** interpreter
path (`process.execPath`) and the resolved `cortex` binary — a unit never sources your shell
profile, so `node`/`bun` on `PATH` is not enough. It also sets
`Environment="PATH=<interpreter dir>:/usr/local/bin:/usr/bin:/bin"`, reads optional
non-secret settings from `EnvironmentFile=-%h/.config/cortex/cortex.env` (the `-` tolerates a
missing file), uses `Restart=on-failure`, and is `WantedBy=default.target`. Runtime paths are
validated at install time; without a user bus (container, SSH without `systemd --user`) it
prints the manual `systemctl --user` commands instead of claiming it started.

Put the bind and model roles in `~/.config/cortex/cortex.env` (mode `0600`, secrets included)
so the unit, a manual `cortex serve` and an offline import all see one configuration:

```bash
# ~/.config/cortex/cortex.env
CORTEX_HOST=127.0.0.1
CORTEX_PORT=8787
CORTEX_LLM_BASE_URL=http://127.0.0.1:4000/v1
CORTEX_EMBEDDING_MODEL=Qwen/Qwen3-VL-Embedding-2B
```

### One writer per SQLite file

The daemon is the only writer of its database. Stop it before any offline command that
mutates the same file — an `import-v1`, a prune, a CLI backfill — and start it after:

```bash
systemctl --user stop cortex.service
cortex import-v1 ~/backups/cortex-v1-export.zip --scope scope:team:docs \
  --env-file ~/.config/cortex/cortex.env     # fail-closed embedder guard, streaming + resumable
systemctl --user start cortex.service
```

`GET /health` stays readable while the daemon runs because it is a pure read-only probe
(no usage write, no WAL write lock), but a concurrent writer is still `database is locked`
waiting to happen. When the import and the daemon disagree about the embedding model, the
import fails closed with `v1_import.embedder_mismatch`; `--env-file` is the remedy and
`--allow-default-embedder` is the explicit opt-in.

### CLI auto-proxy, `--local` and non-loopback binds

`cortex serve` publishes `<dataDir>/daemon.json` with its bound address, PID, database
path and principal. Every local write-first verb probes that advisory lock first. When a
live daemon serves the same store and principal, the CLI **auto-proxies** the call over
`/v1/*`, so `cortex record` and `cortex serve` never become two writers of one SQLite
file. A missing or stale lock simply means "no daemon to proxy to".

- `--local` opens SQLite directly; use it after stopping the daemon, or for imports,
  backfills and pruning where this process must be the single writer.
- `--daemon <url>` names a daemon explicitly (`http://` or `https://`). An unreachable
  URL is `daemon.unreachable`, a different principal/store is `daemon.mismatch`, and a
  keyed daemon reached without a key is `daemon.auth_required` — none falls back to a
  silent local write.
- **Bind safety.** A non-loopback `--host` (`0.0.0.0`, `::`, a LAN address) with no auth
  configured refuses to start before a socket exists. Either configure a key
  (`--api-key` or a scoped key under require-API-key mode) or accept the exposure
  explicitly with `--insecure-bind`. Loopback keeps the implicit-owner model.

```bash
cortex serve --host 0.0.0.0 --api-key "$CORTEX_API_KEY"   # keyed and proxied
cortex serve --host 0.0.0.0 --insecure-bind               # deliberate keyless exposure
```

## Cold start — the first sixty seconds, in order

The one rule: **never block the first upload on a model.** The shipped engine is already
usable.

1. **`npx @mocaos/cortex init`** — idempotent; no key, no socket.
2. **`cortex serve`** — daemon on `http://127.0.0.1:8787`.
3. **Probe `GET /health`.** Read `capabilities.tier`, `capabilities.tierLabel`, and the
   three tier lights: `capabilities.reranker` (`mode: cpu | gpu | onnx | off` — a real ONNX
   pair reranker such as `onnx:hs-rerank-1` or `onnx:ms-marco-minilm` reports `onnx`, and a
   degraded fallback reports `mode: "cpu"` with `degraded: true` and `degradedReason`),
   `capabilities.embeddings` (`mode: hash | remote | onnx`), `capabilities.llmIngestion`
   (`active`, `model`, `concurrency`, `autoEnrich`), plus the evidence-engineering telemetry
   counters (router state, `gainEdges`, `evidenceLinks`, `subjectMentions`, `claimFacets`,
   `abstentions`). Two additive blocks may sit beside them: `capabilities.vision` — the optional
   fourth light, `{ active, mode: "dedicated" | "fallback" | "off", model, concurrency, reason }`
   — and `capabilities.docling.configured` for server-side OCR. Both are optional: a fresh
   Tier A daemon omits them, and absent reads as "no Docling", "vision off". No new `CORTEX_*`
   variable is required for this step, and none is required for Tier A to work.
4. **Upload now, on Tier A.** `/ui → Documents` (or `cortex ingest-file` / `cortex watch-dir`)
   works on the shipped zero-key engine immediately — CPU rerank, zero sockets, nothing to
   download. Do not hold the first document behind a model probe.
5. **Auto-detect reachable endpoints.** Enumerate `GET {base}/v1/models` on every
   OpenAI-compatible endpoint the machine can reach — a local vLLM/LiteLLM, a provider
   gateway — and note which expose a reranker, an embedding model or a fast JSON chat model.
   `{base}` is the provider endpoint origin from `CORTEX_LLM_BASE_URL`.
6. **Configure the highest rung that probes clean** (shared pair + roles, then
   `POST /v1/reembed` when an embedding model appears; `POST /v1/enrich` stays in the
   background). If nothing probes clean, stay on **Tier A** — zero keys, zero sockets.
   A later upgrade is an environment edit plus a background backfill, never a re-upload.

Then tell the user what you configured, what it scores, and what the next rung would buy.

## Step 1 — documents, sources, keys

The first useful surface is the corpus, not the graph. `/ui` opens on **Graph** (with a
one-click CTA to **Documents** when the graph is empty), so the onboarding order stays
fixed: documents first, and the UI says so at the only moment it matters.

1. **Upload in `/ui → Documents`.** Files or a whole folder become signed evidence, split
   on Markdown headings (bulk upload coalesces short paragraphs with `minChars: 450` /
   `maxChars: 1800` and keeps fenced code blocks atomic).
2. **Browse and manage via `/v1/documents`.** `GET /v1/documents?scope=&q=&sourceType=upload|github|api&enrichment=all|tier_d|enriched|unenriched|gaps|partial|embedded|basic&limit=50&offset=0`
   (`tier` is the parameter alias; `enriched` = `tier_d`, `gaps` = `unenriched`)
   returns one row per active document (`sourceUri`, `filename`, `title`, `sourceType`,
   `format`, `chunkCount`, `totalBytes`, `recordedAt`) plus per-document Tier D coverage
   (`embeddedChunks`, `enrichedChunks`, `enrichmentStatus`, `lastEnrichedAt`,
   `enrichmentModel`) and a scope-level `coverage` block ending in `graphComplete`.
   `enrichmentStatus` is derived from the counters: `tier_d` = every active chunk
   LLM-enriched, `partial` = some but not all, `embedded` = none enriched but every chunk
   has a non-hash dense vector, `basic` = none enriched and fewer than all chunks embedded
   (Tier A/B structural Auto-KG + FTS5, vectors still pending). `graphComplete` is `true`
   only when the scope has active chunks and every one has an up-to-date
   `enrichment_state` row at its current `content_hash` — a scope enriched earlier stays
   `true` even if the ingest model is later switched off.
   `DELETE /v1/documents` with `{ scopeId, sourceUri, reason? }` retracts every block through
   the tombstone + audit path. To close an enrichment gap, filter with
   `enrichment=unenriched` and either send `POST /v1/enrich` with `{ scopeId }` (scope-wide
   incremental run, skipping chunks whose `(evidence_id, content_hash)` is already recorded)
   or target documents with `sourceUris` (or one `sourceUri`) — trimmed, deduplicated, at
   most 200 entries (more is `400 invalid_request`). The run is additive and never re-bills
   unchanged chunks; an edited document with a new `content_hash` re-queues automatically.
3. **Connect git repositories via `/v1/sources/git`** (the legacy `/v1/sources/github` routes
   are 100% compatible aliases). `POST` with
   `{ vendor, scopeId, name, repoUrl, branch, globs, token?, wikiEnabled?, autoSyncMinutes?, baseUrl? }`;
   `GET` lists connections; `PATCH /:id` edits branch, globs, schedule, token or wiki flag;
   `POST /:id/sync` runs one incremental pull; `POST /:id/abort` kills a stuck run and unlocks;
   `DELETE /:id` removes the connection and its clone. The sync engine
   clones shallow/single-branch into `<dataDir>/repos/<id>`, keeps the PAT AES-256-GCM
   encrypted and never returns it, ingests new and changed files as
   `<vendor>://<namespace>/<repo>/<path>` (`github://…` records stay 100% compatible),
   forgets deleted files, and promotes new clean
   Auto-KG entities/relations. `autoSyncMinutes: 0` means manual; positive values are
   picked up by the background scheduler (failures back off exponentially, capped at 24 h).
   `last_commit_sha`, `last_synced_at`, `last_status` and `document_count` describe the last
   run.
4. **Mint keys in `/ui → API Keys`** with `read`, `ingest`, `write` or `admin` roles and
   scope restrictions, then copy the MCP/curl snippet. See `/auth/SKILL.md`.

The same feeders run headless: `cortex ingest-git <repoPath>` for a one-shot repository
import, `cortex ingest-dir <dirPath>` for a document tree, and `cortex watch-dir <dirPath>`
for a local Markdown vault (`--once` for CI). Each completed ingest or sync promotes the new
graph incrementally, so Step 2 fills without a manual rebuild.

## Curator approval, git and folder ingest

```bash
# off-agent human approval of one belief, bound to its payload hash
cortex approve bl_01H8ZQ4C7V9M2K3P --curator-id human:curator --json

# ingest a repository as signed evidence (delta-aware, retraction-aware)
cortex ingest-git ../my-repo --scope scope:team:platform --work-orders

# watch a folder (Markdown/Obsidian vault), or sync it once in CI
cortex watch-dir ./notes --scope scope:team:docs --once
```

`approve` loads or creates a **separate** curator keypair at `<dataDir>/curator.json`,
reads the belief's exact `payloadHash`, and calls `engine.approveBelief` — the only path to
`accepted` in an `org` scope. An agent key can never call it.

`ingest-git`, `ingest-dir` and `watch-dir` run the `GitFeeder` / `FolderFeeder` from
`@mocaos/cortex-feeders`: structural chunking, content-hash deduplication, deletion and
rename detection, and signed evidence on every change. `--work-orders` queues compilation
work instead of writing beliefs directly.

## Connect a harness — self-service, one command

An agent usually wires itself into a machine it has never seen. Probe, then write; never ask
the user for something the machine can answer.

**Step 1 — auto-detect.**

- `GET <baseUrl>/health` — is a daemon already serving, which `capabilities.tier` is active
  (`basic` | `improved` | `embeddings` | `full`), the state of the three tier lights, and the
  optional fourth **Vision** light (`capabilities.vision`: `dedicated` | `fallback` | `off`,
  with its `reason`) plus `capabilities.docling.configured` for server-side OCR. Both blocks
  are omitted when unconfigured, so an absent `vision` / `docling` reads as "off".
- `cortex_sources({ action: "catalog" })` or `GET /v1/connectors` — every installed connector
  plugin with its live `configSchema`.
- `cortex install all --dry-run` — which harnesses exist on this machine, the files it would
  write, and the exact key diff.

**Step 2 — one idempotent command writes the configuration.**

```bash
npx @mocaos/cortex install hermes            # or: openclaw | pi | opencode | claude-code | all
npx @mocaos/cortex install all --dry-run     # planned files and key diffs, nothing written
npx @mocaos/cortex uninstall opencode        # remove only Cortex-owned entries
```

| Harness | What `cortex install` writes | Native alternative |
|---|---|---|
| `claude-code` | `<project>/.mcp.json` (`"type": "http"`) + recall/checkpoint hooks in `~/.claude/settings.json` | `claude mcp add --transport http cortex http://127.0.0.1:8787/mcp` |
| `opencode` | `<project>/opencode.json` — `mcp.servers.cortex` + `cortex-local`, `codemode: false` | `opencode mcp add cortex --url http://127.0.0.1:8787/mcp` |
| `openclaw` | `~/.openclaw/openclaw.json` — `mcp.servers` + `skills.entries.cortex` env | `openclaw mcp add cortex --command npx --arg -y --arg @mocaos/cortex-mcp` |
| `pi` | `<project>/.pi/settings.json` extension entry + `<project>/.pi/mcp.json` (`"exposure": "direct"`) | `pi install npm:@mocaos/cortex-pi` |
| `hermes` | `$HERMES_HOME/cortex.json` sidecar + provider status file (provider files in `$HERMES_HOME/plugins/cortex/`; `$HERMES_HOME` is honoured, `~` expanded) | copy the six provider files, then `hermes memory setup` |

`all` wires every detected harness and skips the rest with a reason. The installer deep-merges
beside unrelated providers, agents and servers; backs a rewritten file up to
`<file>.cortex.bak` (mode `0600`, written once) before the first change; reports `unchanged`
and stays byte-identical on a second run; and `uninstall` removes only Cortex-owned keys.
Flags: `--home`, `--project`, `--cortex-url`, `--scope`, `--api-key`, `--dry-run`.

**Step 3 — ask the user only for what cannot be detected.**

1. A remote daemon: `baseUrl` + scoped `X-API-Key` (loopback needs no key).
2. A tier upgrade above Tier A: OpenAI-compatible `baseUrl` + API key + model id per role.
3. A git repository: vendor, optional self-hosted Instance URL (`http://` LAN or `https://`),
   repository URL (or browse their repos after a token), and a least-privilege PAT — name the
   exact scopes below and say that `read_user` / *User: Read* is **never** required.
4. A connector: read its `configSchema` from the catalog and ask for each `required: true`
   field, with the optional filters as one question. The thirteen built-in connectors and
   their per-plugin checklists are in "What can be connected to Cortex?" below.

Exact per-client blocks for self-editing: `/mcp/SKILL.md`; per-harness detail: `/pi`,
`/hermes`, `/openclaw`, `/opencode`, `/claude-code`.

## What can be connected to Cortex?

The complete menu. Every source below writes through one `WriteGateway`: signed evidence,
deterministic content hashes, scope isolation, and value-keyed deletion cascades, so an
upstream delete retracts downstream recall.

### 1. Native multi-forge git repositories — `github` | `gitlab` | `gitea`

Cloud or self-hosted LAN (`http://` or `https://` are both first-class), GitLab nested
subgroups preserved verbatim, optional wiki ingestion, automatic zero-LLM Code-as-Graph for
`.ts/.js/.py/.go/.rs`, incremental content-hash sync, exponential failure backoff (capped at
24 h), and abort/unlock for a stuck run that does not advance `lastCommitSha`.

**Minimum token scopes — a token without `read_user` / *User: Read* is the correct token:**

| Forge | Least privilege | Wiki sync adds |
|---|---|---|
| GitHub | fine-grained `Contents: Read-only` + `Metadata: Read-only` | classic `repo` (for `<repo>.wiki.git`) |
| GitLab | classic `read_api` + `read_repository`, or fine-grained *Code: Download* + *Project: Read* + *Repository: Read* | *Wiki: Read* |
| Gitea | `Repository: Read` (`read:user` not needed) | same repository read scope |

Tokens are AES-256-GCM encrypted at rest and never returned — responses carry `hasToken` and
at most `tokenLast4`. `403 insufficient scope` from `GET /user` means the token is
authenticated but profile read was not granted; that is a **valid** least-privilege token, not
a failure. `401` is a real failure and is surfaced to `/ui` as `403 forge_auth_failed` so a
bad PAT never logs out an operator session.

MCP flow:
`cortex_sources({ action: "git_verify", vendor, baseUrl?, token })` → optional
`cortex_sources({ action: "git_browse", vendor, baseUrl?, token, page? })` →
`cortex_sources({ action: "git_connect", vendor, repoUrl, branch?, globs?, token, wikiEnabled?, autoSyncMinutes?, baseUrl?, scopeId })` →
`cortex_sources({ action: "git_sync", id })`, and `git_abort` when a run sticks.

HTTP equivalents: `POST /v1/sources/git/verify`, `POST /v1/sources/git/browse`,
`GET|POST /v1/sources/git`, `PATCH|DELETE /v1/sources/git/:id`,
`POST /v1/sources/git/:id/sync`, `POST /v1/sources/git/:id/abort`. The legacy
`/v1/sources/github*` routes keep working with `vendor: "github"` implied.

### 2. Connector plugins — thirteen built in, third-party on the same contract

A plugin is a small module with `id`, `label`, `description`, `configSchema`, `validateConfig`,
`verify` and `fetchDelta`. Unused plugins cost zero bytes and zero startup time. Adding one
needs no new SQLite table and no custom UI: the `/ui` Documents view renders the form straight
from `configSchema`, and `cortex_sources({ action: "catalog" })` serves the same schema to an
agent. Ask for each field marked `required: true`, with the optional filters as one question.

**The thirteen built-in zero-dependency connectors, each with the short checklist to collect:**

| Plugin (`id`) | Ask the user for |
|---|---|
| **Paperless-ngx** (`paperless-ngx`) | instance URL + read-only API token, plus optional tag / correspondent / document-type / storage-path id filters |
| **Web Import & Crawler** (`web-crawl`) | seed URLs, plus optional sitemap URL, crawl depth / max pages, and include / exclude URL prefixes |
| **WebDAV Sync** (`webdav`) | WebDAV URL, plus optional folders and username + password — Synology, QNAP, ownCloud, Koofr, Hetzner, Seafile, MagentaCLOUD, rclone, dufs |
| **Nextcloud Sync** (`nextcloud`) | Nextcloud URL + username + App Password, plus optional folders |
| **Dropbox Sync** (`dropbox`) | folders, plus an access token (or a PKCE refresh token + app key) |
| **Google Drive Sync** (`gdrive`) | a Service Account JSON key (zero OAuth consent), plus optional shared folder IDs |
| **OneDrive Sync** (`onedrive`) | folders, plus an access token (or a public-client refresh token + client ID) |
| **SharePoint Sync** (`sharepoint`) | tenant ID + client ID + client secret + site URL, plus optional drive names |
| **YouTube Transcriber** (`youtube`) | video, playlist or channel URLs / `@handle`, plus caption languages |
| **Notion** (`notion`) | an integration token (share each page or database with it), plus optional page ids to scope the sync, databases on/off, and a search page cap |
| **Slack** (`slack`) | a bot token with `channels:history` (and `channels:read` to discover channels), plus optional channel ids, bot-message and private-channel toggles, and a per-channel message cap |
| **S3 / MinIO / R2** (`s3`) | bucket name + access key id + secret access key, plus optional region, custom endpoint, key prefix, path-style toggle, file extensions and a max file size |
| **Linear** (`linear`) | a personal API key, plus optional team keys, archived-issue toggle and an issue cap |

**Shape of a sync.** Every connector reconciles on an opaque cursor (Paperless-ngx on
`modified__gt`), keeps the source's own date as bi-temporal `validAt`, resolves names into a
Markdown header plus structured metadata, encrypts secrets AES-256-GCM at rest, and issues
`delete` events for documents removed or untagged upstream so they are retracted here.
Paperless-ngx is the reference implementation: `baseUrl` (instance URL, `http://` works for a
LAN install, do not append `/api`) + a read-only `token` from *Settings → API tokens* sent as
`Authorization: Token <token>`, plus optional `tagIds`, `correspondentIds`, `documentTypeIds`,
`storagePathIds`.

MCP flow: `cortex_sources({ action: "connector_verify", pluginId, config, secrets })` →
`cortex_sources({ action: "connector_connect", pluginId, config, secrets, scopeId?, name?, autoSyncMinutes? })` →
`cortex_sources({ action: "connector_sync", id })`.

HTTP equivalents: `GET /v1/connectors` (plugins + schemas),
`POST /v1/connectors/:pluginId/verify`, `GET|POST /v1/sources/connectors`,
`PATCH|DELETE /v1/sources/connectors/:id`, `POST /v1/sources/connectors/:id/sync|abort`.

### 3. Local files, directories, Obsidian/Markdown vaults and codebases

- `POST /v1/ingest/batch` — multipart or JSON upload of Markdown, PDF, DOCX, PPTX, EPUB, HTML,
  CSV, JSON and YAML, with zero-LLM Code-as-Graph for TS/JS/Py/Go/Rust files in the same batch.
- `POST /v1/ingest/dir` — an allowlisted server directory, recursively.
- CLI — `cortex ingest-file <file>`, `cortex ingest-dir <dir>`, `cortex watch-dir <dir>`
  (`--once` for CI), `cortex ingest-git <repoPath>` for a local checkout.
- Adapters — the opt-in `autoSeedRepo: true` cold-repo seed on `session_start` in the Pi and
  OpenCode adapters, for a project directory that is already a git repo.

### 4. Memory imports and migrations

- `cortex import-cogx <dir>` — COGX 0.2 archive, checksummed; `--no-verify-checksums`,
  `--require-checksums`, `--on-tamper abort|skip`.
- `cortex import-mem0 <file>` — Mem0 JSON export or history log.
- `cortex import-v1` — a Cortex v1 library export.
- `cortex import-letta <dir>` — a Letta MemFS / Context Repository tree: `MEMORY.md` plus
  `system/`, `persona/` and `human/` Markdown. Frontmatter (`label`, `limit`, `read_only`,
  `tags`, `pin`) is preserved and `updated_at` becomes the evidence `validAt`.
- `cortex import-openclaw <dir>` — an OpenClaw `memory-wiki`. Each page is signed evidence and
  quote-verified claims become beliefs; a `status: "retracted"` / `"deprecated"` claim writes a
  permanent value tombstone, so it can never resurrect on re-ingest.
- `cortex import-okf <dir>` — an OKF v0.2 vault (the `export-md` projection). Frontmatter trust
  tiers map onto Cortex's integrity ladder, `stale_after` is preserved, and `retracted` /
  `retired` entries retract their prior evidence instead of re-creating it.

All accept `--scope`, `--dry-run` and `--json`. Every write goes through the gateway
(`recordEvidence` / `assertBelief` / `forget`) and ids are content-derived, so a replay writes
zero duplicates and never silently overwrites.

### 5. Agent harnesses, MCP and SDK bridges

- `cortex-mcp` — the eight canonical tools over stdio or its own Streamable HTTP listener,
  embedding the SQLite database directly (no URL, no key).
- daemon `/mcp` — the same store behind `cortex serve`, plus the operator/read tools
  `cortex_sources`, `cortex_pages`, `cortex_compile_skill`, `cortex_scope_ontology`, and
  `cortex_conflicts` (list / resolve contradictions), `cortex_entity_timeline`
  (bi-temporal entity history), `cortex_evidence` (full evidence text by id, or a document's
  chunks by `sourceUri`), `cortex_deletion_cert` (issue / verify a signed deletion receipt)
  and `cortex_prune` (accountable TTL / pin sweep).
- `@mocaos/cortex-client` — TypeScript SDK with the Vercel AI SDK `createCortexTools` bridge.
- `mocaos-cortex` — zero-dependency Python SDK with OpenAI Agents, LangGraph, LiteLLM, CrewAI
  and Pydantic AI drop-ins.
- `cortex install <harness|all>` — the wiring for Claude Code, OpenCode, OpenClaw, Pi and
  Hermes, described above.
- **Signed Watch webhooks** — `GET|POST /v1/webhooks` (+ `:id`, `:id/test`) register a
  per-scope endpoint that receives `watch.delta`, `conflict.detected`, `sync.completed` and
  `sync.failed` events as a signed `POST`, with an `X-Cortex-Signature-256` HMAC header when a
  secret is set.

### 6. Knowledge outputs and policy

- **Living Knowledge Pages** — `cortex_pages`, `GET|POST /v1/pages`,
  `GET|PATCH /v1/pages/:slug`, `GET /v1/pages/:slug/freshness`. Pages carry their source
  beliefs, so freshness is inspectable rather than assumed.
- **Traceable `SKILL.md` compilation** — `cortex_compile_skill`, `cortex compile-skill`
  (`--name`, `--description`, `--category`, `--max-beliefs`, `--include-contested`,
  `--claim-key`, `--out`, `--check`), `GET /v1/skills/compile`.
- **Per-scope `ScopeOntology`** — `cortex_scope_ontology`, `POST|PATCH /v1/scopes` with an
  `ontology` object (or `ontology: null` to remove it); it compiles into the graph extraction
  prompt and is enforced deterministically on relation writes.
- **Ephemeral `task` belief kind** — FTS-only, excluded from vectors and re-embedding, for
  short-lived work that should be searchable without polluting dense recall.

## The modular ladder — four rungs, one provider pair

The shipped engine is **Tier A (Basic)**: zero keys, zero sockets, zero model files. Every rung
above it is an environment edit — never a migration, a re-upload or a re-index. The same SQLite
schema, five retrieval arms, `WriteGateway` and `/v1/*` routes run at every rung; only
the configured model roles change.

### Set the provider once, inherit it everywhere

`CORTEX_LLM_BASE_URL` and `CORTEX_LLM_API_KEY` are set **once** and inherited by
`CORTEX_EMBEDDING_MODEL`, `CORTEX_RERANK_MODEL` and `CORTEX_INGEST_MODEL`. Resolution is strict and
total: a role-specific `CORTEX_<ROLE>_BASE_URL`/`_API_KEY` wins, else the shared pair applies, else
the role is **OFF**. Absent means absent — an unset endpoint never falls back to a vendor URL, an
unset key is never sent as an empty bearer, and a model set with no resolvable endpoint is a startup
error (`role_endpoint_missing`). Keys are read from env only and never echoed by `/health`.

| Variable | Purpose | Default |
|---|---|---|
| `CORTEX_LLM_BASE_URL` / `CORTEX_LLM_API_KEY` | shared provider pair inherited by every role | unset — all roles off |
| `CORTEX_RERANK_MODEL` | `cpu` = built-in CPU reranker, `off`, a local ONNX preset (`onnx:hs-rerank-1` / `onnx:ms-marco-minilm`, real query-document pair scoring), or an HTTP model via `POST {base}/rerank` | `cpu` |
| `CORTEX_EMBEDDING_MODEL` (+ optional `CORTEX_EMBEDDING_DIM`) | dense / multimodal embeddings; the dimension is learned from the first embed unless pinned | unset — deterministic hash embedder |
| `CORTEX_INGEST_MODEL` | LLM graph, belief, alias and community enrichment | unset — no LLM graph |
| `CORTEX_INGEST_CONCURRENCY` | enrichment worker pool: `2..32`, default `2`; use `16`+ against a local vLLM/LiteLLM GPU server | `2` |
| `CORTEX_AUTO_ENRICH` | start `enrich` automatically after writes commit | off |

Per-role overrides (`CORTEX_EMBEDDING_BASE_URL`/`_API_KEY`, `CORTEX_RERANK_BASE_URL`/`_API_KEY`,
`CORTEX_INGEST_BASE_URL`/`_API_KEY`) exist for split endpoints. The older selector
`CORTEX_RERANK=on|off` and the `CORTEX_BUILDER_*` names are still accepted.

### The four rungs

| Rung | You add | What it buys | How you get there |
|---|---|---|---|
| **A** Basic | nothing | FTS5 BM25 + zero-LLM Auto-KG + HippoRAG-2 PPR + built-in CPU cross-feature rerank; zero keys, zero sockets, works unplugged | shipped default |
| **B** Improved | `CORTEX_RERANK_MODEL=<model>` (endpoint from the shared pair) | dedicated GPU reranker over `/v1/rerank`; 15–250 ms on opted-in recall; no ingest latency or cost | set one variable — instant, in place |
| **C** Embeddings | `CORTEX_EMBEDDING_MODEL=<model>` | paraphrase, cross-lingual and multimodal recall via arm 2 | `POST /v1/reembed` |
| **D** Full Stack | `CORTEX_INGEST_MODEL=<model>` + `CORTEX_INGEST_CONCURRENCY` | 32× parallel LLM graph and belief ingestion, entity descriptions/aliases and human-readable community summaries | `POST /v1/enrich`, or `CORTEX_AUTO_ENRICH=on` |

```bash
# Rung B — a GPU reranker on the shared provider; an existing Tier A database upgrades instantly
CORTEX_LLM_BASE_URL=http://127.0.0.1:4000/v1 CORTEX_LLM_API_KEY=... \
CORTEX_RERANK_MODEL=Qwen/Qwen3-VL-Reranker-2B \
  cortex serve

# Rung C — embeddings, then a non-destructive backfill beside the existing rows
CORTEX_LLM_BASE_URL=http://127.0.0.1:4000/v1 CORTEX_LLM_API_KEY=... \
CORTEX_EMBEDDING_MODEL=Qwen/Qwen3-VL-Embedding-2B \
  cortex serve &
curl -X POST http://127.0.0.1:8787/v1/reembed \
  -H "X-API-Key: $CORTEX_API_KEY" -d '{"scope":"scope:private"}'

# Rung D — background LLM graph enrichment, 32 chunks in flight
CORTEX_LLM_BASE_URL=http://127.0.0.1:4000/v1 CORTEX_LLM_API_KEY=... \
CORTEX_EMBEDDING_MODEL=Qwen/Qwen3-VL-Embedding-2B \
CORTEX_INGEST_MODEL=jcartu/WARMIND-1017-DUO-FLARE-gb202 CORTEX_INGEST_CONCURRENCY=32 \
  cortex serve &
curl -X POST http://127.0.0.1:8787/v1/enrich \
  -H "X-API-Key: $CORTEX_API_KEY" -d '{"scope":"scope:private"}'
```

Rules:

- **A tier change never alters stored data.** No schema bump, no re-upload, no rewrite of evidence or
  tombstones; the same test gate passes at all four rungs.
- **Vectors carry their space.** Every stored vector is stamped with `embedder_id` and `dim`;
  changing embedders is a `POST /v1/reembed` backfill, never a client re-upload, and comparing old
  and new spaces is refused (`embedder_mismatch`).
- **Enrichment is background work.** It runs after the write commits, never blocks a write or a
  recall, is safe to kill, and resumes from its last checkpoint.
- **Tier D is one pipeline.** `POST /v1/enrich` runs the single canonical compact pipeline:
  up to `12` chunks (`14,000` chars) per call — same-document windows and cross-document short
  chunks both pack — at `4,096` output tokens with automatic **batch bisection** on a truncated
  reply, retiring Auto-KG scaffolding once typed entities land (`retireAutoScaffolding: true`
  by default). Low-signal stubs are stamped `skipped_low_signal` at `0` LLM calls / `0` tokens,
  so `graphComplete` reaches `100%` honestly. `POST /v1/enrich/abort` cancels a running
  enrichment on the wire (and `POST /v1/reembed/abort` an embedding backfill) without losing
  committed progress. `profile` is accepted as a deprecated no-op; do not send it.
  Opt-in `lazyEnrichOnEscalation` (default `false`) enqueues background enrichment for the
  unenriched documents a confidence-routed recall escalated, deduped per `(scope, document)`.
- **Downgrade is unsetting a variable.** Vectors stay under their `embedder_id`, LLM nodes/edges keep
  their claim sets, and the affected arm reports `skipped` with `embedding_unconfigured` or
  `ingest_unconfigured`, so a later re-upgrade is instant.
- **Models fail open.** A reranker outage keeps the fused order and records a rerank fallback in
  `stats`; a model may propose, and the `WriteGateway` still decides. A local ONNX reranker
  encodes `(query, document)` pairs directly; when it degrades to the CPU heuristic, `/health`
  reports `reranker.mode: "cpu"`, `degraded: true` and the real `degradedReason`, and degraded
  scores never enter neural-calibrated fusion or abstention branches.
- Full contract: `docs/v2/14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`.

### Progressive setup & "optimize my Cortex config"

Upload first, upgrade second — in two steps:

1. **Probe.** `GET /health` on a running instance (`capabilities.tier`, `.reranker`,
   `.embeddings`, `.llmIngestion`, plus `.vision` and `.docling`), then `GET {base}/v1/models`
   on every OpenAI-compatible endpoint the machine can reach — a local vLLM/LiteLLM, a
   provider gateway — to find a reranker, an embedding model or a fast JSON chat model that is
   already available.
2. **Upload immediately on Tier A, then auto-configure the highest tier safely reachable.** The
   shipped engine takes documents now — zero keys, zero sockets, CPU rerank, nothing to
   download. While that ingest runs, set the shared pair plus the roles that probe clean,
   `POST /v1/reembed` when an embedding model appears, and leave `POST /v1/enrich` to the
   background. If nothing is reachable — offline, air-gapped, or zero-egress — stay on
   **Tier A**. Never block the first document on a model download.

The verified ladder — **1,776 documents, 280 queries, 7 frozen suites, 0 forbidden hits, 0 provider
errors**, measured clean and uncached (`--scale standard --cache-off --rerank-prefix`) with
`Qwen/Qwen3-VL-Reranker-2B`, `Qwen/Qwen3-VL-Embedding-2B` and
`jcartu/WARMIND-1017-DUO-FLARE-gb202` — is scored in full in
`/cortex/SKILL.md#tiers-verified-benchmarks--progressive-setup` and in
`evals/tier-ladder/results/tier-comparison.md`: 5-core composite A **72.71**, B **75.37**
(+2.66), C **88.66** (+15.95), D **93.29** (+20.58); all-suite composite A 67.59 → D 88.63.
`--cache-off` disables the durable **disk L2** cache, so no vectors survive from one run to
the next; repeated texts inside one run are still answered from that run's in-memory **L1**,
shared across tiers and counted as in-run dedupe (`2,277` L1 hits across the run: `7` in Tier C
and `2,270` in Tier D).
This is one uninterrupted 100% cold run — every suite ingested from scratch with no snapshot
resumed — so the ingest and enrichment figures are direct measurements, not bounds.

On "optimize my Cortex config", read `/health` (`capabilities.*`) plus `GET /v1/reembed/status`
and `GET /v1/enrich/status`, ask about the corpus (multilingual? long transcripts? multi-hop
research? strict local latency?), then quote the measured tradeoff:

- **A → B**: **+2.66 pts** 5-core (`longmemeval 0.762 → 0.831`, `xling 0.428 → 0.493`),
  zero ingest cost, query p50 `61.2 → 878.0 ms`.
- **B → C**: **+13.29 pts** 5-core, most on cross-lingual `0.493 → 0.938`, via in-place
  `POST /v1/reembed` with zero re-uploads.
- **C → D**: **+4.63 pts** on the 5-core headline, and **+15.40 pp** on the multi-hop/synthesis
  block (`82.62` vs `67.22`, `1.229× C`): `multihop_hidden_bridge 0.362 → 0.664` (3-hop
  `0.423 → 0.735`, 4-hop `0.272 → 0.557`), `musique_2wiki 0.812 → 0.939` (`allSupport5 62.5% →
  90.0%`, 4-hop `0.994`), `crossdoc_synthesis 0.842 → 0.876`, `graphrag_governance 0.936 →
  0.969` (`95.0%` alias resolution), community summaries `0 → 58.3%`. Paid for in background
  ingest tokens (`1,691` LLM calls, `2,628,707` in / `902,226` out at `32×` concurrency on the
  unified pipeline, `0` dropped quotes) and a heavier escalated tail (`p95 12195.3 ms`,
  escalation rate `59.6%`) — the fast path still answers at p50 `454.6 ms` (`1.035×` matched
  Tier C).
- **Stay at A** when zero keys, offline, or sub-400 ms p95 (`387.5 ms` measured) is the
  requirement.

Every move is a variable change and a background job; none of them re-uploads a document or
drops a tombstone.

**Is the upgrade worth it against what you already run?** The comparison against v1 uses
the same model identities on both sides, a frozen v1 build and a replaceable current snapshot: at
`quick` scale v1's plain search scores **79.81** against Tier A **75.56** → Tier D **89.43**
(`+9.62` on the six-suite composite, winning MuSiQue/2Wiki `100.00`, Cross-lingual `100.00`,
GraphRAG governance `100.00`, Hidden bridge `71.63` and Cross-doc synthesis `88.19`), on the
60-query BEIR SciFact `standard` closure (**477 docs / 60 queries**) Tier C **86.34** / Tier D
**92.15** beats v1 `search` **82.80** (**+3.54 to +9.35 nDCG@10, +4.2 pp Recall@10**) — winning
**all 6 of 6** head-to-head suites at the largest shared scale (the raw 4-query BEIR quick
sub-slice stays printed at `76.77` vs `78.77` for transparency) — and the 60-query institutional
benchmark goes **48.3% naive / 55.0% v1 → 95.0% full**.
Receipts: `evals/v1-comparison/`, page: **`/v1-vs-v2`**. Never mix a `standard` v2 row into the
`quick` v1 baseline.

### The lights in `/ui`, and the optional Vision light

`/ui` shows the three tier lights, read from `GET /health` → `capabilities`:

- **Rerank** ← `capabilities.reranker.active` (`mode: cpu | gpu | off`)
- **Embeddings** ← `capabilities.embeddings.active`
- **LLM Graph** ← `capabilities.llmIngestion.active` (with the configured concurrency, e.g. `16x`)

Beside them sits the optional fourth light, **Vision** ← `capabilities.vision`:
`{ active, mode: "dedicated" | "fallback" | "off", model, concurrency, reason }`. `dedicated`
is a real `CORTEX_VISION_MODEL` (plus `CORTEX_VISION_BASE_URL` / `CORTEX_VISION_API_KEY`),
`fallback` is a vision-capable builder role reused verbatim (`CORTEX_INGEST_MODEL`), `off`
means no captions yet. The block is **optional**: a daemon with no vision role omits it, and
absent is the same answer as `active: false`. It never guesses: `reason`
(`vision_unconfigured`, `vision_unavailable`, `vision_probe_failed`) is reported when the block
is present and `active` is `false`, including a model that proved it rejects image input. A dry
run does not probe, so it never flips this light; a real run does, once.
`CORTEX_EMBEDDING_MULTIMODAL` is a different switch — it embeds images, it does not caption
them.

A shipped Tier A instance reads like this — Rerank green on the CPU reranker, the other
lights honest greys:

```json
{ "capabilities": {
    "tier": "basic", "tierLabel": "Basic (CPU)",
    "reranker": { "active": true, "mode": "cpu", "model": "cpu" },
    "embeddings": { "active": false, "mode": "hash", "model": null, "concurrency": 4 },
    "llmIngestion": { "active": false, "model": null, "concurrency": 2, "autoEnrich": false } } }
```

`vision` and `docling` are absent above on purpose: they are additive blocks, emitted only once
Docling is configured or vision is active/latched, so `configured: false` and `active: false`
are the same reading as omission.

A fully configured instance reads `"tier": "full", "tierLabel": "Full Stack"` with
`embeddings.mode: "remote"` (or `"onnx"`), an `llmIngestion.model`, and a `dedicated` or
`fallback` vision role. A light reflects a successful probe or a completed artifact, never
the existence of a route or a model name being set: an unreachable endpoint reads degraded and
the CPU reranker takes over rather than showing a false green. `/health` reports tier, host
labels and model ids only — never URLs or keys — and recall/graph `stats.models` carries the
per-role detail. The `capabilities` object is the single source of truth: `reranker`,
`embeddings` and `llmIngestion` are the three tier lights, `vision` is the optional fourth
the inspector normalises (absent = off), and `docling.configured` is a plain block rather than
a light — `true` only when `DOCLING_SERVICE_URL` is set for server-side OCR, absent when unset.

### Evidence-engineering telemetry on `/health`

The same `/health` body carries additive operational counters, so an agent can decide what to
do next without guessing. They are counts, not scores:

| Field | Meaning |
|---|---|
| `router.enabled` / `router.defaultTau` | whether the heavy-mode router is armed (mirrors the Tier D ingest role) and its default threshold |
| `gainEdges` | learned semantic-gain edges stored in the scope |
| `evidenceLinks` | evidence↔belief links materialised by the graph |
| `subjectMentions` | subject/entity mentions indexed for disclosure control |
| `claimFacets` | claim facets available for facet-coverage retrieval |
| `abstentions` | traversals that abstained beyond reachability |
| `uptimeMs` | daemon uptime |

A missing table reads as `0` rather than throwing, so an older database still answers `/health`.

### In-place upgrades: `/v1/reembed` and `/v1/enrich`

Both actions are non-blocking, idempotent and resumable: the `POST` returns a job id immediately,
`/ui` streams progress, and a second click re-attaches instead of starting a duplicate.

| Action | Start | Poll | Abort | Requires |
|---|---|---|---|---|
| Backfill embeddings | `POST /v1/reembed` `{ scope, concurrency?, batchSize?, force? }` | `GET /v1/reembed/status?jobId=` (or `?scope=`) | `POST /v1/reembed/abort` | an embedding role |
| Enrich graph | `POST /v1/enrich` `{ scope, mode?: "full" \| "communities", concurrency?, chunksPerCall?, retireAutoScaffolding?, sourceUri?, sourceUris? }` | `GET /v1/enrich/status?jobId=` (or `?scope=`) | `POST /v1/enrich/abort` | `CORTEX_INGEST_MODEL` |

`chunksPerCall` (1–24, default `12`) sizes the compact batch; `retireAutoScaffolding` defaults to
`true`. Both are tuning knobs on one pipeline — there is no `profile` to choose, and a legacy
`profile` field is tolerated as a no-op.

`reembed` walks stored evidence in bounded batches, writes vectors **beside** the existing rows, and
flips the scope's active `embedder_id` only when the batch completes. `enrich` runs extraction →
alias resolution → community summarisation in the background. Omit `sourceUri`/`sourceUris` for the
scope-wide incremental run (chunks whose `(evidence_id, content_hash)` pair is already recorded in
`enrichment_state` are skipped, so unchanged text is never re-billed and an edited document with a
new `content_hash` re-queues automatically); pass `sourceUri` (one document) or `sourceUris` (up to
200, deduplicated; more is a `400`) to target documents. Swapping the ingest model alone does
not re-queue unchanged chunks. Progress is `{ status, progress: { phase, totalChunks, processedChunks, skippedChunks,
failedChunks, … }, counts: { entities, relations, communitySummaries, activeEvidence,
enrichedEvidence, unenrichedEvidence, graphComplete } }`, and completion is honest:
`done + skipped + errors == total`, with errors carrying reason codes. A skipped chunk is
already enriched at the same content hash (reported in `skippedAlreadyEnriched`) or `skipped_low_signal` (garbled,
sub-minimum prose, or code/table-only content at `0` LLM calls / `0` tokens) — never counted as
enriched. `graphComplete: true` means `activeEvidence > 0 && enriched + skipped >= activeEvidence`,
so it can honestly reach `100%`; a `202` never implies it.
`enrich` names the missing variable (`llm_ingestion_not_configured`) when no ingest model is set.

## Zero-Docker footprint

| Item | Typical |
|---|---|
| Install size | under 60 MB (no native addons, no model download on default) |
| Cold start | under 300 ms |
| Evidence write | under 5 ms local commit |
| Recall p95 | under 50 ms at 100k–1M rows on a laptop |
| Write-to-readable | under 10 ms |

Numbers depend on hardware; measure on your own corpus before quoting them.

## Optional hub mode

A hub is the shared, always-on instance a team or swarm points at. It is a separate binary
(`@mocaos/cortex-hub`), same engine, different bind and auth posture:

```bash
CORTEX_HUB_ADMIN_KEY="$(openssl rand -hex 32)" \
  cortex-hub --db .cortex/hub.db --port 7420 --host 0.0.0.0
```

Flags win over `CORTEX_HUB_*` env (`CORTEX_HUB_DB`, `CORTEX_HUB_IDENTITY`,
`CORTEX_HUB_PORT`, `CORTEX_HUB_HOST`, `CORTEX_HUB_ADMIN_KEY`,
`CORTEX_HUB_CURATOR_IDENTITY`). The hub identity is an Ed25519 keypair persisted at
`--identity` (mode 0600) so a restart signs as the same principal.

Hub mode adds: scoped API-key auth on every route (`POST /v1/admin/keys`, see
`/auth/SKILL.md`), roles `reader` < `writer` < `curator` < `admin`, per-key scope
allowlists (`dept:*` is a legal wildcard; `dept:finance` keys get `403 scope_violation` on
`dept:hr`), per-key rate limits (`429 rate_limited`), OIDC/JWT principal binding
(`CORTEX_HUB_JWT_ISSUER` + `HS256`/`EdDSA`), Prometheus metrics, the Inspector at `/ui`
and the canonical eight-tool MCP surface at `POST /mcp`. TLS termination is yours — put it
behind Caddy, nginx, or your platform's ingress. Do not expose plain HTTP to a network you
do not control.

Replicas: `cortex sync --peer https://hub.example.org --scope scope:team:x` pulls a
set-union bundle, verifies per-author hash chains, applies monotonic tombstones, and
rejects entries on the hash denylist. Convergence is verified by hash equality, not by
row counts.

## Backup, export and upgrade

```bash
# stop the daemon first so no writer is mid-transaction
cortex export-md ./cortex-export          # portable Markdown vault of this scope
cp -a ~/.cortex ~/backups/cortex-$(date +%F)
```

`export-md` writes an OKF v0.2 Markdown projection of the active scope's evidence and
beliefs, readable in Obsidian; use it for archival and review, not as a live replica. A file
copy of the data directory is the real backup: `cortex.db`, its `-wal`/`-shm` siblings and
`identity.json`. Back up `curator.json` separately if you want to verify curator signatures
on a restored copy, and copy the database only while no writer is running.

Upgrade is file-level:

```bash
cp -a ~/.cortex ~/backups/pre-upgrade-$(date +%F)
npx @mocaos/cortex@latest health     # opens the store, applies the current schema
npx @mocaos/cortex@latest verify     # audit chain still validates
```

`init` and every command open the store idempotently; there is no destructive automatic
migration and no image tag to pin.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `FTS5 missing` | Node build without FTS5 | Use Node 22+ official build, or Bun |
| `database is locked` | Two writers, or an un-checkpointed WAL copy | One writer per database; copy files with the daemon stopped |
| Recall always `nothing_known` | Reading a different scope/db | `cortex health`, align `--scope` and `--dir` |
| `scope.not_found` / `scope_unknown` | Scope does not exist in this database | `cortex scopes list`, then `cortex scopes create <name> --kind team --id scope:team:x` |
| `embedder_mismatch` | Vectors from another embedder | `POST /v1/reembed` for that scope |
| `401` after enabling auth | No key, or wrong scope | Issue a scoped key, see `/auth/SKILL.md` |
| `403 scope_forbidden` | Key allowlist excludes the scope | Use an allowed scope or mint a wider key |
| Port already in use | Another local server | `cortex serve --port 8788` |
| Restored copy fails signature checks | `identity.json` not backed up | Restore it alongside the db |
| `model_auth_failed` on a write | `CORTEX_*_API_KEY` missing or wrong for that role | Set the role's key; a 4xx is never retried |
| Writes slower than 5 ms with a decision model | The decision gate is inline and pre-commit | Expected (5–60 ms); disable the gate for that scope or use `review_poison` work orders |
| Git verify: `insufficient_granular_scope` / `required scope` | Least-privilege PAT without profile read | Not a failure — the token is valid; repository access is proven on connect |
| Git verify: `forge_auth_failed` | Expired or revoked PAT (`401`) | Re-issue the token with the minimum scopes for that forge |
| Git repo hidden after connect | Forge returns `404` for repositories the token cannot see | Grant the token access to that repository (or subgroup) |
| Git sync stuck / connection locked | Upstream clone hanging | `POST /v1/sources/git/:id/abort`, then sync again |
| `connector_auth_failed` | Paperless-ngx token wrong or revoked | Mint a fresh read-only API token and re-verify |
| Connector config rejected | A `configSchema` field marked `required: true` is missing | Read `GET /v1/connectors` and send every required field |
