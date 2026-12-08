---
name: setup
version: "2.0.0"
description: Use this skill to install Cortex v2 in one minute without Docker — npx @mocaos/cortex init, embedded SQLite and FTS5, multilingual CPU embeddings, zero API key, plus optional hub mode and backup/restore.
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
cortex serve                 # http://127.0.0.1:8787 — REST + /mcp
cortex serve --port 8788 --host 127.0.0.1
```

Endpoints: `/health`, `/v1/recall`, `/v1/record`, `/v1/assert`, `/v1/forget`,
`/v1/graph`, `/v1/work`, `/v1/watch`, `/v1/scopes`, and `/mcp` (streamable HTTP,
MCP `2026-07-28`). Set `CORTEX_API_KEY` before binding to anything other than loopback.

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

## Embeddings

Default: `cortex-ngram-hash-v2@256` — deterministic, 256 dimensions, char 3–5-gram plus
word-token feature hashing, L2-normalized. Zero downloads, zero network.

Optional, for better semantic recall:

```bash
# Local ONNX multilingual model (English + German), CPU
CORTEX_EMBEDDER=onnx CORTEX_EMBEDDER_MODEL=granite-embedding-97m-multilingual-r2 \
  npx @mocaos/cortex init --reembed

# HTTP OpenAI-compatible embedding server
CORTEX_EMBEDDER=http CORTEX_EMBEDDER_URL=http://127.0.0.1:11434/v1 \
  CORTEX_EMBEDDER_MODEL=nomic-embed-text npx @mocaos/cortex init --reembed
```

Rules:

- Every stored vector is stamped with `embedder_id` and `dim`. Changing embedders
  requires `--reembed`; cross-embedder comparison is refused.
- The vector dimension is fixed at first use. Changing it means a full re-embed.
- Binary quantization stores 32 bytes per 256-dim vector; float32 rescoring reads the
  original values from the same table.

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

Hub mode adds: API-key auth on every route, per-scope write budgets, replica sync
endpoints, and the compliance switch that disables plaintext replica export. TLS
termination is yours — put it behind Caddy, nginx, or your platform's ingress. Do not
expose plain HTTP to a network you do not control.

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
