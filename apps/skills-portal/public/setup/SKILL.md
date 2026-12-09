---
name: setup
version: "2.0.0"
description: Use this skill to install Cortex v2 in one minute without Docker — npx @mocaos/cortex init, embedded SQLite and FTS5, the zero-key Tier A engine (CPU rerank, zero sockets), one shared CORTEX_LLM_* provider pair inherited by the four-rung ladder (GPU rerank → embeddings → full LLM graph), the three /ui capability lights, non-destructive /v1/reembed and /v1/enrich upgrades, curator approval, delta feeders, plus optional hub mode and backup/restore.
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
`/v1/enrich` + `/v1/enrich/status`, `/v1/reembed` + `/v1/reembed/status`,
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

## The modular ladder — four rungs, one provider pair

The shipped engine is **Tier A (Basic)**: zero keys, zero sockets, zero model files. Every rung
above it is an environment edit — never a migration, a re-upload or a re-index. The same SQLite
schema, five retrieval arms, `WriteGateway`, 40-test gate and `/v1/*` routes run at every rung; only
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
| `CORTEX_RERANK_MODEL` | `cpu` = built-in CPU reranker, `off`, or an HTTP model via `POST {base}/rerank` | `cpu` |
| `CORTEX_EMBEDDING_MODEL` (+ optional `CORTEX_EMBEDDING_DIM`) | dense / multimodal embeddings; the dimension is learned from the first embed unless pinned | unset — deterministic hash embedder |
| `CORTEX_INGEST_MODEL` | LLM graph, belief, alias and community enrichment | unset — no LLM graph |
| `CORTEX_INGEST_CONCURRENCY` | enrichment worker pool: `2..32`, default `2`; use `16`+ against a local vLLM/LiteLLM GPU server | `2` |

Per-role overrides (`CORTEX_EMBEDDING_BASE_URL`/`_API_KEY`, `CORTEX_RERANK_BASE_URL`/`_API_KEY`,
`CORTEX_INGEST_BASE_URL`/`_API_KEY`) exist for split endpoints. The retired `CORTEX_RERANK` boolean
and `CORTEX_BUILDER_*` names are accepted as documented aliases for one minor version and printed
under `deprecated_env` by `cortex models`.

### The four rungs

| Rung | You add | What it buys | How you get there |
|---|---|---|---|
| **A** Basic | nothing | FTS5 BM25 + zero-LLM Auto-KG + HippoRAG-2 PPR + built-in CPU cross-feature rerank; zero keys, zero sockets, works unplugged | shipped default |
| **B** Improved | `CORTEX_RERANK_MODEL=<model>` (endpoint from the shared pair) | dedicated GPU reranker over `/v1/rerank`; 15–250 ms on opted-in recall; no ingest latency or cost | set one variable — instant, in place |
| **C** Embeddings | `CORTEX_EMBEDDING_MODEL=<model>` (or a local `CORTEX_EMBEDDER` preset) | paraphrase, cross-lingual and multimodal recall via arm 2 | `POST /v1/reembed` |
| **D** Full Stack | `CORTEX_INGEST_MODEL=<model>` + `CORTEX_INGEST_CONCURRENCY` | parallel LLM graph and belief ingestion, entity descriptions/aliases and human-readable community summaries | `POST /v1/enrich`, or `CORTEX_AUTO_ENRICH=on` |

```bash
# Rung B — a GPU reranker on the shared provider; an existing Tier A database upgrades instantly
CORTEX_LLM_BASE_URL=http://127.0.0.1:4000/v1 CORTEX_LLM_API_KEY=... \
CORTEX_RERANK_MODEL=qwen3-reranker-2b \
  cortex serve

# Rung C — embeddings, then a non-destructive backfill beside the existing rows
CORTEX_LLM_BASE_URL=http://127.0.0.1:4000/v1 CORTEX_LLM_API_KEY=... \
CORTEX_EMBEDDING_MODEL=granite-embedding-97m-multilingual-r2 \
  cortex serve &
curl -X POST http://127.0.0.1:8787/v1/reembed \
  -H "X-API-Key: $CORTEX_API_KEY" -d '{"scope":"private"}'

# Rung D — background LLM graph enrichment, 32 chunks in flight
CORTEX_LLM_BASE_URL=http://127.0.0.1:4000/v1 CORTEX_LLM_API_KEY=... \
CORTEX_EMBEDDING_MODEL=granite-embedding-97m-multilingual-r2 \
CORTEX_INGEST_MODEL=deepseek-v4.1-flash CORTEX_INGEST_CONCURRENCY=32 \
  cortex serve &
curl -X POST http://127.0.0.1:8787/v1/enrich \
  -H "X-API-Key: $CORTEX_API_KEY" -d '{"scope":"private"}'
```

Rules:

- **A tier change never alters stored data.** No schema bump, no re-upload, no rewrite of evidence or
  tombstones; the 40-test gate passes at all four rungs.
- **Vectors carry their space.** Every stored vector is stamped with `embedder_id` and `dim`;
  changing embedders is a `POST /v1/reembed` backfill, never a client re-upload, and comparing old
  and new spaces is refused (`embedder_mismatch`).
- **Enrichment is background work.** It runs after the write commits, never blocks a write or a
  recall, is safe to kill, and resumes from its last checkpoint.
- **Downgrade is unsetting a variable.** Vectors stay under their `embedder_id`, LLM nodes/edges keep
  their claim sets, and the affected arm reports `skipped` with `embedding_unconfigured` or
  `ingest_unconfigured`, so a later re-upgrade is instant.
- **Models fail open.** A reranker outage keeps the fused order and records
  `stats.models.rerank.fallback`; a model may propose, and the `WriteGateway` still decides.
- Full contract: `docs/v2/14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`.

### Progressive setup & "optimize my Cortex config"

Install first, upgrade second — in two steps:

1. **Probe.** `GET /health` on a running instance (`capabilities.tier`, `.reranker`,
   `.embeddings`, `.llmIngestion`), then `GET {base}/v1/models` on every OpenAI-compatible
   endpoint the machine can reach — a local vLLM/LiteLLM, a provider gateway — to find a
   reranker, an embedding model or a fast JSON chat model that is already available.
2. **Auto-configure the highest tier safely reachable.** Set the shared pair plus the roles
   that probe clean, `POST /v1/reembed` when an embedding model appears, and leave
   `POST /v1/enrich` to the background. If nothing is reachable — offline, air-gapped, or
   zero-egress — stay on the shipped **Tier A** (zero keys, zero sockets) and let the user
   upload immediately. Never block the first document on a model download.

The verified ladder — 1,223 documents, 200 queries, 5 frozen suites, 0 forbidden hits, measured
with `Qwen/Qwen3-VL-Reranker-2B`, `Qwen/Qwen3-VL-Embedding-2B` and
`jcartu/WARMIND-1017-DUO-FLARE-gb202` — is scored in full in
`/cortex/SKILL.md#tiers-verified-benchmarks--progressive-setup` and in
`evals/tier-ladder/results/tier-comparison.md`: A **68.10**, B **72.81** (+4.71),
C **85.85** (+17.75), D **88.04** (+19.94) composite.

On "optimize my Cortex config", read `/health` (`capabilities.*`) plus `GET /v1/reembed/status`
and `GET /v1/enrich/status`, ask about the corpus (multilingual? long transcripts? multi-hop
research? strict local latency?), then quote the measured tradeoff:

- **A → B**: **+4.7 pts**, zero ingest cost, query p50 `24.9 → 659.8 ms`.
- **B → C**: **+13.0 pts**, most on cross-lingual `0.419 → 0.902`, via in-place
  `POST /v1/reembed` with zero re-uploads.
- **C → D**: **+6.5 pts** on multi-hop `musique_2wiki`, **+10 pts** alias resolution, **+3.4 pts**
  thematic governance, paid for in background ingest tokens and a higher query p50.
- **Stay at A** when zero keys, offline, or sub-100 ms p95 is the requirement.

Every move is a variable change and a background job; none of them re-uploads a document or
drops a tombstone.

### The three lights in `/ui`

`/ui` shows exactly three capability lights, read from `GET /health` → `capabilities`:

- **Rerank** ← `capabilities.reranker.active` (`mode: cpu | gpu | off`)
- **Embeddings** ← `capabilities.embeddings.active`
- **LLM Graph** ← `capabilities.llmIngestion.active` (with the configured concurrency, e.g. `32x`)

```json
{ "capabilities": {
    "tier": "full", "tierLabel": "Full Stack",
    "reranker": { "active": true, "mode": "cpu", "model": "cpu" },
    "embeddings": { "active": false, "mode": "hash", "model": null, "concurrency": 4 },
    "llmIngestion": { "active": true, "model": "deepseek-v4.1-flash",
                      "concurrency": 32, "autoEnrich": false } } }
```

A light reflects a successful probe or a completed artifact, never the existence of a route or a
model name being set: an unreachable endpoint reads degraded and the CPU reranker takes over rather
than showing a false green. `/health` reports tier, host labels and model ids only — never URLs or
keys — and recall/graph `stats.models` carries the per-role detail. The `capabilities` object is the
single source of truth: `reranker`, `embeddings` and `llmIngestion` are the three lights the
inspector normalises (doc 14 calls them `rerank`, `embeddings`, `llmGraph`).

### In-place upgrades: `/v1/reembed` and `/v1/enrich`

Both actions are non-blocking, idempotent and resumable: the `POST` returns a job id immediately,
`/ui` streams progress, and a second click re-attaches instead of starting a duplicate.

| Action | Start | Poll | Requires |
|---|---|---|---|
| Backfill embeddings | `POST /v1/reembed` `{ scope, concurrency?, batchSize?, force? }` | `GET /v1/reembed/status?jobId=` (or `?scope=`) | an embedding role |
| Enrich graph | `POST /v1/enrich` `{ scope, mode?: "full" \| "communities", concurrency? }` | `GET /v1/enrich/status?jobId=` (or `?scope=`) | `CORTEX_INGEST_MODEL` |

`reembed` walks stored evidence in bounded batches, writes vectors **beside** the existing rows, and
flips the scope's active `embedder_id` only when the batch completes. `enrich` runs extraction →
alias resolution → community summarisation in the background, tracking each `(evidence_id,
content_hash, model_id)` so a re-run, a document edit or a crash processes only new or changed
chunks. Progress is `{ status, progress: { phase, totalChunks, processedChunks, skippedChunks,
failedChunks, … }, counts: { entities, relations, communitySummaries } }`, and completion is honest:
`done + skipped + errors == total`, with errors carrying reason codes. `enrich` names the missing
variable (`llm_ingestion_not_configured`) when no ingest model is set.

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
| Writes slower than 5 ms with a decision model | The decision gate is inline and pre-commit | Expected (5–60 ms); set `screenWrites: false` or rely on `review_poison` |
