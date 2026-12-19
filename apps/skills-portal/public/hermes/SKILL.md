---
name: hermes
version: "2.1.3"
description: Install and operate Cortex for Hermes Agent v1.0.7 — the native five-tool MemoryProvider, the cortex install self-service path, the hermes cortex CLI, multi-scope recall with citations, fail-closed checkpoints, and pairing with the canonical MCP server.
category: harnesses
status: active
license: Apache-2.0
---

# Hermes — Native Memory Provider for Cortex

`packages/adapters/hermes` is a native Hermes `MemoryProvider`: it plugs into the runtime
(`initialize`, `prefetch`, `sync_turn`, compression hooks), registers five first-class tools,
and talks to a Cortex daemon. Install it, verify with `hermes cortex verify`, and read
evidence-first answers with citations.

| You are about to… | Do this first |
|---|---|
| Call a tool | Inspect the live tool list. Native tools are `cortex_*`; MCP tools are `mcp__cortex__cortex_*` (double underscore). Bare `cortex_scopes` does not exist — it is `mcp__cortex__cortex_scopes`. Never guess names. |
| Query graph, scopes or work orders | `mcp__cortex__cortex_graph`, `mcp__cortex__cortex_scopes`, `mcp__cortex__cortex_work`: canonical MCP has all three; daemon `/mcp` (23 tools) also has `cortex_graph` but lacks `cortex_scopes` and `cortex_work`. |
| Check an existing provider | `hermes cortex status` (offline), then `hermes cortex verify` (`/health` + recall probe). |
| Sidecar exists but plugin missing | Copy all six files into `$HERMES_HOME/plugins/cortex/`, then `hermes memory setup` (or `hermes config set memory.provider cortex`). |
| Edit Hermes config | **Never** use `write_file`/`patch` on `$HERMES_HOME/config.yaml` — Hermes blocks it as security-sensitive. Use `hermes config set <key> <val>`, `manage_connections`, or ask the operator to edit the YAML. |
| Run read-only | Set `read_only: true` in `cortex.json` and `compression.checkpoint_required: false` in `config.yaml`. |
| Daemon down / HTTP 401 / 403 / 429 | `hermes cortex status --json` and `hermes cortex verify`; inspect `circuit_state`, `retry_after_s`, `last_error_code`. |
| Recall returns `nothing_known` | Report the abstention and `abstention_reason`; never loop identical queries. |

## What you probably got wrong

1. **Plugin path** is `$HERMES_HOME/plugins/cortex/`, never `plugins/memory/cortex/`.
2. **Copy all six files** — missing `cli.py` kills `hermes cortex`; missing `config_schema.py`
   kills the dashboard config panel.
3. **No module-level state** — `register(ctx)` builds a fresh provider per profile.
4. **Background threads** use `spawn_context_thread`, not bare `threading.Thread`.
5. **Compaction is fail-closed** when `checkpoint_required: true`; a missing `evidence_id` is
   not durable.
6. **`CORTEX_SCOPE` / sidecar `scope` pins BOTH reads and writes** to that single scope. Leave both unset so OB-17 multi-scope recall spans every authorized scope while writes still default to `scope:private`.
7. **`cortex_assert` quotes are strings** (`string[]`), not `{ evidence_id, quote }` objects: raw REST `/v1/assert` strips object entries to `[]`; Hermes native `cortex_assert` rejects non-string items locally with `invalid_request`.
8. **Never guess MCP tool names** — Hermes prefixes them `mcp__cortex__cortex_*`.
9. **Never write `$HERMES_HOME/config.yaml`** with `write_file`/`patch`.
10. **Skills, provider and MCP are separate tiers**; install all three for full coverage.

## Three tiers, exact tool names

| Tier | What it gives you | Surface |
|---|---|---|
| Native MemoryProvider plugin | Ambient prefetch, automatic turn sync, fail-closed checkpoints, 5 tools | `$HERMES_HOME/plugins/cortex/` — tools are `cortex_recall`, `cortex_record`, `cortex_assert`, `cortex_forget`, `cortex_watch` |
| Canonical standalone MCP `@mocaos/cortex-mcp` | 8 tools incl. `cortex_graph`, `cortex_scopes`, `cortex_work` | `mcp_servers:` in `config.yaml` — surfaced by Hermes as **`mcp__cortex__cortex_scopes`**, `mcp__cortex__cortex_graph`, `mcp__cortex__cortex_work`, `mcp__cortex__cortex_record`, `mcp__cortex__cortex_forget`, … (double underscore) |
| Daemon `/mcp` bridge (`cortex serve`) | 23 tools (14 legacy/core + 9 operator/read; excludes `cortex_work` and `cortex_scopes`) | Same `mcp__<server>__<tool>` prefixing |

**Routing rule.** When asked to use Cortex MCP tools, or for scopes/graph/work orders, call
`mcp__cortex__*`. Use native `cortex_*` for everyday memory recall/record/assert/forget/watch.
Pointed at the same daemon/DB they share one signed SQLite store — nothing is mirrored.

## Install

**The path is `$HERMES_HOME/plugins/cortex/` — never `plugins/memory/cortex/`** (Hermes reads
that as a provider named `memory`). Copy **all six files**:

```bash
D="${HERMES_HOME:-$HOME/.hermes}/plugins/cortex"
mkdir -p "$D"
cp packages/adapters/hermes/{__init__.py,client.py,cli.py,config_schema.py,plugin.yaml,README.md} "$D/"
hermes memory setup                # choose "cortex"
hermes memory status               # expect provider=cortex, available
hermes cortex status               # offline config probe
hermes cortex verify               # /health + one-item recall probe
```

Without `cli.py`, `hermes cortex` does not exist; without `config_schema.py` the dashboard
config panel cannot render or persist `cortex.json`. Start a daemon first (`cortex serve`,
default `http://127.0.0.1:8787`) or point the provider at an existing one:

```bash
export CORTEX_URL="http://127.0.0.1:8787"   # default
# export CORTEX_SCOPE="scope:team:platform"  # optional: pins BOTH reads and writes; omit for OB-17 multi-scope recall
export CORTEX_API_KEY="cortex_rw_…"         # only if the server enforces auth
```

```bash
cortex install hermes --dry-run                       # preview planned files and key diff
cortex install hermes --cortex-url https://cortex.example.org --scope scope:team:platform
cortex uninstall hermes                               # removes only Cortex-owned entries
```

**One-command setup:** `cortex install hermes` (or `npx @mocaos/cortex install hermes`)
writes `$HERMES_HOME/cortex.json` with `url` **only** by default — omitting `scope` so OB-17
multi-scope recall stays unpinned across all authorized scopes. It writes `scope` only with
`--scope <id>` and preserves existing user keys; `--home /x` isolates from ambient
`$HERMES_HOME`. It also writes `$HERMES_HOME/plugins/cortex/status.json` (mode `0600`). It
does **not** copy the provider's Python files: copy all six above, and `hermes memory setup`
(or `hermes config set memory.provider cortex`) still activates `cortex`.

**Precedence:** explicit override → environment (`CORTEX_URL`, alias `CORTEX_BASE_URL`;
`CORTEX_SCOPE`, `CORTEX_API_KEY`, `CORTEX_TIMEOUT_S`, `CORTEX_CLI`) → `$HERMES_HOME/cortex.json`
(`url`, `scope`, `cli`, `timeout_s`, `read_only`, `sync_turns`; mode `0600`) → default
(`http://127.0.0.1:8787`, `scope:private`). Secrets live in `$HERMES_HOME/.env` and are read
through Hermes' fail-closed `agent.secret_scope.get_secret`. **`CORTEX_API_KEY` is never
written to `cortex.json`**, which strips `api_key`/`password`/`token`/`secret`/`authorization`/
`bearer` atomically at mode `0600`.

## The `hermes cortex` CLI

`cli.py` registers one command group natively — no extra binary or package. `--hermes-home <dir>`
is accepted **before or after** the subcommand (default `$HERMES_HOME`, else `~/.hermes`).

| Command | What it does |
|---|---|
| `hermes cortex status [--json] [--advice]` | Offline config/availability probe; `--advice` adds one `GET /health` and renders the 3 tier lights + optional 4th **Vision** light (`capabilities.vision`: `active`, `mode`, `model`, `reason`). |
| `hermes cortex verify [--query Q] [--json]` | `GET /health` + one-item recall read-path probe; reports server version, recall status, transport, tier lights (incl. Vision). |
| `hermes cortex recall QUERY [--k N] [--max-tokens N] [--min-standing proposed\|corroborated\|accepted] [--scope ID \| --scopes A,B \| --all-scopes] [--json]` | Evidence-first recall rendered with `scope=`, `source:`, `location:` (`EvidenceLocator`), clean citations, and `contested alternative:` lines; `--json` adds `scopes_queried`, `scope_facets`, `abstention_reason`. |
| `hermes cortex sync [CONTENT \| --since-seq N] [--json]` | With `CONTENT`, records a note (`source_class="hermes_cli_sync"`); without, lists deltas since `--since-seq`. |

**`status --json` fields:**

| Field | Meaning |
|---|---|
| `url`, `scope`, `scope_pinned` | Sanitized endpoint and resolved scope; `scope_pinned` says whether one scope was pinned. |
| `read_only`, `sync_turns` | Sidecar booleans governing automatic writes. |
| `configured_transport`, `transport` | Configured path and the transport that answered (`"none"` before probe). |
| `daemon_reachable`, `reachability_probed` | `null` / `false` before a probe; `true` once any HTTP response arrives, including an error response. |
| `circuit_state`, `circuit_open_until`, `circuit_retry_in_s` | `closed`, `open` (until/retry seconds), or `half_open` (one probe in flight). |
| `last_error`, `last_error_code` | Last recall-path failure, separate from background write failures. |

`recall_status()` in the running provider exposes the same diagnostics to the host recall
badge. Failures keep the structured `{success, error, code}` envelope so scripts branch on
`code`, not prose.

## Provider lifecycle, scopes, durability

| Member | Behaviour |
|---|---|
| `is_available()` | Local config + endpoint + binary check; **no network**. |
| `initialize(...)` | Captures `hermes_home`, `agent_context` (`primary`/`subagent`/`cron`/`flush`), identity, cwd. `register(ctx)` builds a fresh instance (no module-level state). |
| `prefetch` / `queue_prefetch` | Ambient recall, fenced with standing + citations, `""` on `nothing_known`. HTTP-only (`allow_cli=False`), `use_decomposer=False`, 2 s ceiling, single-flight (`_prefetch_inflight`, 15 s negative-failure TTL, release in `finally`). |
| `sync_turn` / `on_session_end` / `on_pre_compress` | Automatic writes record `integrity="agent_derived"` with namespaced idempotency keys (checkpoint and session-end never collide). Background work uses `spawn_context_thread`. |
| `on_pre_compress(messages, *, require_checkpoint=False)` | Fail-closed API v2 checkpoint. |
| `get_tool_schemas()` / `handle_tool_call()` | Five tools, JSON strings. |
| `get_config_schema()` / `save_config()` | Non-secret config only. |

Context matrix: `prefetch` and `sync_turn` run in **`primary` only**; `on_session_end` runs in
`primary`, `cron`, `flush`; `on_pre_compress` runs in all four. Sources: `hermes_turn`,
`hermes_transcript`, `hermes_checkpoint`.

**Fail-closed checkpoint.** With `compression.checkpoint_required: true`, `on_pre_compress`
uses a target-scoped ledger (`url` + `scope` + key hash), runs erasure filtering
(`_erasable_rows`) before archiving so forgotten values never resurrect on compaction, and
raises `BLOCKED_MISSING_PREREQUISITE` if the write fails **or `evidence_id` is missing** —
never claiming a `pending-id` is durable. In best-effort mode a failure returns `""`.

**Scope rules.** Unpinned recall/prefetch searches **all authorized scopes**; narrow with
`scope_id`, `scope_ids`, or `"*"`. Every write tool accepts an optional concrete `scope` and
rejects `"*"` or `scope_ids` locally (`invalid_request`, 0 HTTP calls). Setting `CORTEX_SCOPE`
(or sidecar `scope`) pins **both reads and writes** to that single scope; leave both unset so
OB-17 multi-scope recall spans every authorized scope while writes still default to
`scope:private`. An unpinned by-id `cortex_forget` omits `scope` so the server resolves the
owning scope. Keep automatic writes out of curated scopes (`scope:private`): `read_only: true`
skips automatic archiving; `sync_turns: false` keeps ambient recall but stops per-turn writes.

**Timeouts & resilience.** Explicit `cortex_recall` defaults to 20 s (full Tier D escalation);
`health` 5 s; half-open probe 1.5 s. Per-instance circuit breaker backoff `30s → 60s → 120s`;
a prefetch timeout cools down per-query without tripping the shared breaker. HTTP responses
prove reachability: 401 → `unauthorized`, 403 → `forbidden` (`insufficient_role` on `record`
latches read-only for the session), 429 → `rate_limited` (respects `Retry-After` cooldown,
`retry_after_s`), 5xx → `server_error`; all keep `daemon_reachable=true` and breaker closed.
Loopback CLI fallback uses a strict `ipaddress` loopback check — never remote hosts unless
`CORTEX_ALLOW_CLI=1`.

## Five native tools & error codes

- `cortex_recall` — `query`, `k`, `max_tokens`, `min_standing`, optional `scope_id`/`scope_ids` (`scope` accepted as alias), `use_decomposer` (omit for Tier D).
- `cortex_record` — `content` required; optional `source_class`, `source_uri`, `scope`, `integrity_level`. Returns `evidence_id`, `content_hash`, `signature`, `seq`, `recorded_at`, `integrity`.
- `cortex_assert` — `content`, `claim_key`, `derived_from: string[]` **all required**; `quotes: string[]` are bare strings, **not objects**. Raw REST `/v1/assert` silently strips object entries to `[]`; Hermes native `cortex_assert` rejects non-string items locally with `invalid_request` (0 HTTP calls); canonical MCP rejects bare strings. Optional `kind`, `operation`.
- `cortex_forget` — `evidence_id` / `belief_id` / `value` + required `reason`. `dry_run: true` fails closed with `unsupported_action` here — use canonical MCP `cortex_forget` for `dry_run`.
- `cortex_watch` — deltas since `since_seq`.

All tool failures return a JSON string, never an exception into the host:

```json
{ "success": false, "error": "quote does not appear verbatim in cited evidence", "code": "quote_not_found" }
```

| Code | Meaning / fix |
|---|---|
| `tombstone_blocked` | Value was forgotten in this scope; do not retry. |
| `quote_not_found` | Quote not verbatim in cited evidence (canonical MCP: `citations_unresolved`); re-read and quote exactly. |
| `belief.empty_claim_key` | `claim_key` missing; pass `<entity>#<attribute>`. |
| `belief.missing_derivation` | `derived_from` missing; record evidence, then cite it. |
| `scope_forbidden` | Key's allowlist excludes the scope; use an allowed scope. |
| `insufficient_role` | Read-only key on a write route; mint `ingest`/`write`. |
| `rate_limited` | Back off per `retry_after_s` / `Retry-After`. |
| `invalid_request` | Rejected locally (e.g. `scope: "*"` or `scope_ids` on a write, non-string `quotes` in `cortex_assert`). |
| `unsupported_action` | `cortex_forget` given `dry_run: true` → use canonical MCP `cortex_forget` for dry runs. |
| `unauthorized` / `invalid_api_key` | Missing/wrong `CORTEX_API_KEY` in `$HERMES_HOME/.env`. |

## Pairing with the canonical MCP server

**Guardrail first:** never `write_file`/`patch` `$HERMES_HOME/config.yaml`. Use
`hermes config set <key> <val>`, and note `hermes mcp add` is interactive (no `--header` /
`--yes`). Non-interactive operators (or the operator directly) write `mcp_servers:` YAML:

```yaml
memory:
  provider: cortex
compression:
  checkpoint_required: true
mcp_servers:
  cortex:
    command: npx
    args: ["-y", "@mocaos/cortex-mcp", "--transport", "stdio", "--db", "/home/you/.cortex/cortex.db"]
    timeout: 60
    env: { CORTEX_DB: "/home/you/.cortex/cortex.db" }
```

Remote variant: `url: "https://cortex.example.org/mcp"`, `headers: { X-API-Key: "${CORTEX_API_KEY}" }`,
`enabled: true`, `timeout: 60` (`${CORTEX_API_KEY}` resolves from `$HERMES_HOME/.env`). The
stdio `--db` must match the daemon's `cortex.db` or the two tiers will disagree. Runtime needs
the Python MCP SDK: `pip install "mcp>=1.24,<2"` (or `hermes-agent[mcp]`). Pointing the same
entry at the daemon's `/mcp` URL yields the 23-tool daemon bridge, which includes `cortex_graph`
(7 modes); the canonical `@mocaos/cortex-mcp` server gives all 8 canonical tools including the
two the daemon bridge lacks (`cortex_scopes`, `cortex_work`). Tool naming exists only as
`mcp__cortex__<tool>`; inspect the live tool list before calling. Full contract:
`/mcp/SKILL.md`.

## Multi-profile swarms, progressive setup, catalog, troubleshooting

**Swarms.** One `HERMES_HOME` per profile, each with its own `cortex.json`, scope and key;
profiles sharing a scope see the same beliefs. Split read-only reviewer (`cortex_ro_*`) vs
writable researcher (`cortex_rw_*`); subagents do not auto-write; cron records only on state
change. Scoped keys: `/auth/SKILL.md`.

```bash
HERMES_HOME=~/.hermes-research hermes memory setup   # researcher: scope=scope:team:research, read+write
HERMES_HOME=~/.hermes-review   hermes memory setup   # reviewer:   scope=scope:team:research, read-only key
```

**Progressive setup.** The provider inherits the server's tier. Start on Tier A (zero keys,
zero sockets; prefetch, sync and checkpoint all work). Probe with `hermes cortex verify` (and
`GET /health` → `capabilities.tier`, `reranker`, `embeddings`, `llmIngestion`); then raise the
server tier deliberately twice: shared `CORTEX_LLM_BASE_URL`/`CORTEX_LLM_API_KEY` and clean
roles, `POST /v1/reembed` for embeddings, background `POST /v1/enrich`. Verified 5-core
composite: **A 72.71 → B 75.37 (+2.66) → C 88.66 (+15.95) → D 93.29 (+20.58)** — full table in
`/cortex/SKILL.md#tiers-verified-benchmarks--progressive-setup`.

| Server tier | Effect in Hermes |
|---|---|
| A Basic | Offline prefetch, five tools, checkpoints; measured floor. |
| B + rerank | Better ordering of ambient prefetch; zero ingest work. |
| C + embeddings | Paraphrased/cross-lingual recall; in-place reembed. |
| D + LLM graph | Typed entities, aliases, community summaries in citations. |

Connectable sources (git forges, connectors, files) and the probe-before-you-ask menu:
`/setup/SKILL.md`.

**Hermes v1.0.7 validation checklist.** `hermes plugins validate` must report zero warnings:
`capabilities: []` (a list, not a mapping) and `hooks:` in `plugin.yaml` — no `provides_hooks:`;
`ProviderConfigSchema` defined in `config_schema.py`; `CortexRecallStatus` exported; catalog
entry `plugin-catalog-entry.yaml` maps `repo`, `sha` (full 40-char), `tier`, `capabilities`
correctly. `hermes cortex status --advice` surfaces the 3 tier lights + optional Vision light.

| Symptom | Cause / fix |
|---|---|
| Provider never loads | Wrong path `plugins/memory/cortex/` → use `plugins/cortex/`. |
| `hermes cortex` unknown command | `cli.py` not copied → copy all six files. |
| Dashboard config panel missing | `config_schema.py` missing → copy it. |
| Edit to `config.yaml` rejected | Agent guardrail → `hermes config set` or ask operator. |
| Prefetch always empty | Empty scope, wrong `hermes_home`, non-`primary` context, or breaker `open`. Check `hermes cortex status --json`. |
| `nothing_known` repeatedly | Report abstention + `abstention_reason`; do not loop identical queries. |
| HTTP 401 / 403 / 429 | 401: fix key in `$HERMES_HOME/.env`; 403: key role/scope; 429: wait `retry_after_s`. |
| Compaction blocked | `checkpoint_required: true` and write failed or `evidence_id` missing → fix URL/key, re-run. |
| MCP tools missing | Python `mcp` SDK not installed, or wrong tool-name prefix (`mcp__cortex__*`, double underscore). |
| MCP / provider disagree | `--db` points at a different database → match the daemon's `cortex.db`. |
| Writes in surprising scope | `CORTEX_SCOPE` / sidecar `scope` unset → writes default to `scope:private`; set one to pin explicitly (also pins reads). |
