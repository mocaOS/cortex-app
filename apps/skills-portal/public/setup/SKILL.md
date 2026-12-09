---
name: setup
version: "2.0.0"
description: Use this skill to install Cortex v2 in one minute without Docker — npx @mocaos/cortex init, embedded SQLite and FTS5, the zero-key Tier 0 engine, an optional env-driven Tier 1–4 model ladder (ONNX, builder worker, /v1/decisions, multimodal VL + /v1/rerank), the /ui inspector, curator approval, delta feeders, plus optional hub mode and backup/restore.
category: core
status: active
license: Apache-2.0
---

# Setup — Install Cortex v2

One command, no Docker, no Neo4j, no API key:

```bash
npx @mocaos/cortex init
```

You get a local SQLite database with FTS5, WAL, signed evidence, beliefs, tombstones, an
audit log, and a built-in multilingual CPU embedder. Nothing leaves the machine.

## What you probably got wrong

1. **v1's Compose stack is not the v2 install.** No Neo4j, no FastAPI, no Next.js frontend,
   no 9 GB of containers, no mandatory LLM extraction bill.
2. **No API key is required locally.** Keys matter when you expose HTTP to another
   process or run a hub. A private local scope with a local principal key is the default.
3. **Embeddings are local by default.** `cortex-ngram-hash-v2@256` is deterministic,
   offline, and works for English and German in well under a millisecond. Optional
   HTTP/ONNX embedders are opt-in, not a prerequisite.
4. **Bun and Node 22+ are both first-class.** `bun:sqlite` on Bun, `node:sqlite` on
   Node 22+, chosen at runtime. No native npm build addon is compiled.
5. **Upgrading is a file-level operation.** Back up the database directory, run
   `cortex doctor`, then upgrade. There is no image tag to pin.

## Install

```bash
# local instance (default: ./.cortex in the current directory)
npx @mocaos/cortex init

# choose the data directory and scope name
npx @mocaos/cortex init --dir ~/.cortex --scope private
```

`init` is idempotent. It creates:

```
.cortex/
  cortex.db          SQLite (WAL) — evidence, beliefs, entities, audit, tombstones
  cortex.db-wal
  cortex.db-shm
  principal.key      Ed25519 principal key for this machine (mode 0600)
  config.json        embedder id, scope defaults, server port
  runs/              run records for demos and evaluations
```

## Verify

```bash
npx @mocaos/cortex status
npx @mocaos/cortex doctor
```

`status` prints database path, scope count, evidence/belief counts, embedder id, and audit
chain head. `doctor` prints one pasteable block: versions, SQLite compile options (FTS5
present), embedder probe, WAL mode, last audit entry, and file permissions.

Smoke test:

```bash
cortex record --from README.md --scope private
cortex recall "what is this repository" --scope private --k 3
```

If recall returns `nothing_known` right after a record, you are reading a different scope
or a different database. Check `status` for both.

## Run as a service

```bash
cortex serve                 # http://127.0.0.1:8787 — REST + /mcp + /ui
cortex serve --port 8788 --host 127.0.0.1
```

Endpoints: `/health`, `/v1/recall`, `/v1/record`, `/v1/assert`, `/v1/forget`,
`/v1/graph` plus `core`, `neighborhood`, `entity`, `communities/search`, `build`,
`/v1/evidence/by-source`, `/v1/documents`, `/v1/sources/github`, `/v1/keys`,
`/v1/work`, `/v1/watch`, `/v1/scopes`, `/mcp` (streamable HTTP, MCP `2026-07-28`),
and the zero-build inspector at `GET /ui`.

`/ui` is the **Graph Explorer & Human Curator Workbench**: one self-contained HTML
document from `@mocaos/cortex-inspector` with a graph/lineage view, live counters, a
pending + contested approval queue, and an offline audit badge. It is mounted before
`X-API-Key` auth so a browser can load it; writes still go through the curator token.
`CORTEX_CURATOR_TOKEN` protects `GET /v1/curator/pending` and `POST /v1/approve`, and
that token is never accepted on the agent `X-API-Key` routes.

Set `CORTEX_API_KEY` before binding to anything other than loopback.

## Step 1 — documents, sources, keys

The first useful surface is the corpus, not the graph. `/ui` opens on **Documents**;
with zero documents the graph is correctly empty. The onboarding order is fixed:

1. **Upload in `/ui → Documents`.** Files or a whole folder become signed evidence,
   chunked on Markdown headings. Bulk upload coalesces short paragraphs with
   `minChars: 450` / `maxChars: 1800` and keeps fenced code blocks atomic.
2. **Browse and manage via `/v1/documents`.** `GET /v1/documents?scope=&q=&sourceType=upload|github|api&limit=50&offset=0`
   returns one row per active document (`sourceUri`, `filename`, `title`, `sourceType`,
   `format`, `chunkCount`, `totalBytes`, `recordedAt`). `DELETE /v1/documents` with
   `{ scopeId, sourceUri, reason? }` retracts every chunk through the tombstone + audit
   path.
3. **Connect GitHub repositories via `/v1/sources/github`.** `POST` with
   `{ scopeId, name, repoUrl, branch, globs, token?, autoSyncMinutes }`; `GET` lists
   connections; `PATCH /:id` edits branch, globs or schedule; `POST /:id/sync` runs one
   incremental pull; `DELETE /:id` removes the connection and its clone. The sync engine
   clones shallow/single-branch into `<dataDir>/repos/<id>`, keeps the PAT AES-256-GCM
   encrypted and never returns it, ingests new and changed files as
   `github://<owner>/<repo>/<path>`, forgets deleted files, and promotes new clean
   Auto-KG entities/relations. `autoSyncMinutes: 0` means manual; positive values are
   picked up by the background scheduler. `last_commit_sha`, `last_synced_at`,
   `last_status` and `document_count` describe the last run.
4. **Mint keys in `/ui → API Keys`** (Step 3) with `read`, `ingest`, `write` or `admin`
   roles and scope restrictions, then copy the MCP/curl snippet. See `/auth/SKILL.md`.

The same feeders run headless: `cortex ingest-git` for a one-shot repository import and
`cortex watch-dir` for a local Markdown vault. Each completed ingest or sync promotes the
new graph incrementally, so Step 2 fills without a manual rebuild.

## Curator approval, git and folder ingest

```bash
# off-agent human approval of one belief, bound to its payload hash
cortex approve blf_01H --curator-id human:curator --json

# ingest a repository as signed evidence (delta-aware, retraction-aware)
cortex ingest-git ../my-repo --scope team_platform --work-orders

# watch a folder (Markdown/Obsidian vault), or sync it once in CI
cortex watch-dir ./notes --scope team_docs --once
```

`approve` loads or creates a **separate** curator keypair at `<dataDir>/curator.json`,
reads the belief's exact `payloadHash`, and calls `engine.approveBelief` — the only path
to `accepted` in an `org` scope. An agent key can never call it.

`ingest-git` and `watch-dir` run the `GitFeeder` / `FolderFeeder` from
`@mocaos/cortex-feeders`: structural chunking, content-hash deduplication, deletion and
rename detection, and signed evidence on every change. `--work-orders` queues
compilation work instead of writing beliefs directly.

## Connect a harness

| Harness | Command |
|---|---|
| Pi | `pi install npm:@mocaos/cortex-pi` |
| Hermes | copy `packages/adapters/hermes/*` to `$HERMES_HOME/plugins/cortex/`, `hermes memory setup` |
| OpenClaw | `openclaw mcp add cortex --command npx --arg -y --arg @mocaos/cortex-mcp` |
| OpenCode | `opencode mcp add cortex --url http://127.0.0.1:8787/mcp` |
| Claude Code | `claude mcp add --transport http cortex http://127.0.0.1:8787/mcp` |

Full configs: `/mcp/SKILL.md`. Per-harness detail: `/pi`, `/hermes`, `/openclaw`,
`/opencode`, `/claude-code`.

## The optional model ladder (Tier 0 → Tier 4)

The shipped engine is **Tier 0**: zero keys, zero network, zero model files. Better models
are opt-in **roles**, configured only through `CORTEX_*` environment variables, and every
role is stamped per record as provenance. A model **proposes**; the `WriteGateway`
**decides** — no role can set `standing`, raise `integrityLevel`, or approve.

| Tier | You add | What it buys | Config |
|---|---|---|---|
| **0** | nothing (default) | full recall, five arms, abstention, correction, tombstones, audit | deterministic `cortex-ngram-hash-v2@256` |
| **1** | local ONNX multilingual embedder (CPU) | paraphrase recall in EN + DE; ~31.6 MB (Mozilla en-de q8) or ~98 MB (granite-97m q8), no socket | `CORTEX_EMBEDDER`, `CORTEX_EMBEDDING_ONNX_PRESET=granite-97m\|mozilla-en-de` |
| **2** | agent-as-compiler: a harness agent or `cortex worker` | summaries, communities, entity merge, graph extraction, poison audit | `CORTEX_BUILDER_BASE_URL`, `CORTEX_BUILDER_MODEL`, `CORTEX_BUILDER_API_KEY` |
| **3** | typed decision guardrail | write-time injection quarantine and implicit cross-`claimKey` contradiction detection; **0 output tokens** | `CORTEX_DECISION_BASE_URL`, `CORTEX_DECISION_MODEL`, `CORTEX_DECISION_API_KEY` |
| **4** | VL embedder (2048-d) + `/v1/rerank` + media evidence | screenshots, diagrams and PDF page renders as first-class signed evidence | `CORTEX_EMBEDDING_MULTIMODAL=1`, `CORTEX_RERANK=on` + `CORTEX_RERANK_BASE_URL` / `_MODEL` / `_API_KEY` |

```bash
# Tier 1 — local ONNX multilingual embedder, no network
CORTEX_EMBEDDING_ONNX_PRESET=granite-97m npx @mocaos/cortex init --reembed

# Tier 1 — remote OpenAI-shaped embedder
CORTEX_EMBEDDING_BASE_URL=http://127.0.0.1:11434/v1 \
CORTEX_EMBEDDING_MODEL=granite-embedding-97m-multilingual-r2 \
CORTEX_EMBEDDING_DIM=384 \
  npx @mocaos/cortex init --reembed

# Tier 2 — drain work orders headlessly against any OpenAI-compatible endpoint
CORTEX_BUILDER_BASE_URL=http://127.0.0.1:4000/v1 \
CORTEX_BUILDER_MODEL=deepseek-v4.1-flash \
  cortex worker --scope team_platform --concurrency 2 --max-tokens 50000

# Tier 3 + 4 — guardrail and opt-in rerank
CORTEX_DECISION_BASE_URL=http://127.0.0.1:4000/v1 CORTEX_DECISION_MODEL=cortex-decide-1 \
CORTEX_RERANK=on CORTEX_RERANK_BASE_URL=http://127.0.0.1:4000/v1 CORTEX_RERANK_MODEL=qwen3-vl-reranker-2b \
  cortex serve
```

Rules:

- **Unset means absent, not "default endpoint".** No fallback URL, no vendor default; Tier 0
  opens no socket and `stats.models.egress.hosts` is `[]`.
- Every stored vector is stamped with `embedder_id` and `dim`, including the quantisation
  (`…@384:q8`). Changing embedders requires `--reembed`; cross-embedder comparison is
  refused (`embedder_mismatch`).
- The decision gate and rerank **fail open**: an outage leaves the write and the fused
  recall order exactly as they were, and reports `stats.models.decision.errors` /
  `stats.reranked = false`. A model never wedges a write or a query.
- **Rerank is per-call opt-in** (`rerank: true` on the recall request) even when the
  provider is configured, which is what keeps Tier 3 recall inside the 50 ms envelope.
- `GET /health` reports the configured roles and tier with host labels only — never URLs or
  keys — and recall/graph `stats.models` carries the per-role detail. Full contract:
  `docs/v2/09-MODELS-AND-MULTIMODAL.md`.

## Zero-Docker footprint

| Item | Typical |
|---|---|
| Install size | under 60 MB (no native addons, no model download on default) |
| Cold start | under 300 ms |
| Evidence write | under 5 ms local commit |
| Recall p95 | under 50 ms at 100k–1M rows on a laptop |
| Write-to-readable | under 10 ms |

Numbers depend on hardware; measure with `cortex bench` before quoting them.

## Optional hub mode

A hub is the shared instance a team or swarm points at. Same engine, different bind and
auth posture:

```bash
CORTEX_HUB_MODE=1 \
CORTEX_API_KEY=... \
CORTEX_ALLOW_ORIGIN=https://app.example.com \
npx @mocaos/cortex serve --host 0.0.0.0 --port 8787
```

Hub mode adds: scoped API-key auth on every route (`/v1/keys`, see `/auth/SKILL.md`),
per-scope write budgets, replica sync endpoints, and the compliance switch that disables
plaintext replica export. TLS termination is yours — put it behind Caddy, nginx, or your
platform's ingress. Do not expose plain HTTP to a network you do not control.

Replicas: `cortex sync --from https://hub.example.com --scope team_x` pulls a
set-union bundle, verifies per-author hash chains, applies monotonic tombstones, and
rejects entries on the hash denylist. Convergence is verified by hash equality, not by
row counts.

## Backup and restore

```bash
cortex backup --out ~/backups/cortex-$(date +%F).db
cortex restore --from ~/backups/cortex-2026-12-08.db --yes
```

`backup` runs a WAL checkpoint and copies the database plus `config.json`; the Ed25519
key is separate and must be backed up separately if you want to verify signatures on a
restored copy. `restore` refuses to overwrite a live database without `--yes`.

Portable export (OKF v0.2 Markdown projection + JSON bundle):

```bash
cortex export --okf --out ./cortex-export
cortex import --okf ./cortex-export
```

The projection is lossless for evidence, beliefs, standing, clocks, and tombstones, and
readable in Obsidian. Use it for archival and review, not as a live replica.

## Upgrade

```bash
cortex backup --out ~/backups/pre-upgrade.db
npx @mocaos/cortex@latest doctor
npx @mocaos/cortex@latest migrate --check
npx @mocaos/cortex@latest migrate
```

`migrate --check` reports schema version, pending steps, and whether a re-embed is
required. There is no automatic destructive migration.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `FTS5 missing` in `doctor` | Node build without FTS5 | Use Node 22+ official build, or Bun |
| `database is locked` | Two writers, or an un-checkpointed WAL copy | One writer per database; use `cortex backup` |
| Recall always `nothing_known` | Reading a different scope/db | `cortex status`, align `--scope` and `--dir` |
| `embedder_mismatch` | Vectors from another embedder | `cortex init --reembed` |
| `401` after enabling hub mode | No key, or wrong scope | Issue a scoped key, see `/auth/SKILL.md` |
| Port already in use | Another local server | `cortex serve --port 8788` |
| Slow recall after bulk import | Stale FTS/vector stats | `cortex reindex` |
| Restored copy fails signature checks | Principal key not backed up | Restore `principal.key` alongside the db |
| `model_auth_failed` on a write | `CORTEX_*_API_KEY` missing or wrong for that role | Set the role's key; a 4xx is never retried |
| Writes slower than 5 ms with Tier 3 on | The decision gate is inline and pre-commit | Expected (5–60 ms); set `screenWrites: false` or rely on `review_poison` |
