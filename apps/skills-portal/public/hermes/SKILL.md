---
name: hermes
version: "2.0.0"
description: Use this skill to install and operate the Cortex native MemoryProvider for Hermes — one-command `cortex install hermes` that honours `$HERMES_HOME`, correct plugin path and all six files, the `hermes cortex status|verify|recall|sync` CLI with structured transport/circuit diagnostics, fail-closed pre-compress checkpoint, HTTP-only bounded ambient prefetch with single-flight queueing, a per-instance 30s→60s→120s circuit breaker, a 20 s Tier D recall timeout, read-only key latching and curated-scope hygiene, five brain tools, connectable sources, and the canonical eight-tool MCP server alongside it over stdio or remote Streamable HTTP.
category: harnesses
status: active
license: Apache-2.0
---

# Hermes — Native Memory Provider for Cortex

`packages/adapters/hermes` is a native Hermes `MemoryProvider`. It is not a skill that
shells out to `curl`; it plugs into the agent runtime, receives `initialize`, `prefetch`,
`sync_turn` and the compaction hooks, and registers five first-class tools.

Hermes has **three** Cortex tiers, and they compose:

| Tier | What it gives you | Where it lives |
|---|---|---|
| MemoryProvider plugin | ambient prefetch, automatic turn sync, durable pre-compression checkpoints, 5 tools | `$HERMES_HOME/plugins/cortex/` |
| Canonical MCP server | the other tools: `cortex_graph`, `cortex_scopes`, `cortex_work` (plus explicit recall/record/assert/forget) | `mcp_servers:` in `$HERMES_HOME/config.yaml` |
| Skill (this file) | the vocabulary and the escalation ladder | `$HERMES_HOME/skills/cortex/` or a fetch |

## What you probably got wrong

1. **The install path is `$HERMES_HOME/plugins/cortex/`, not
   `~/.hermes/plugins/memory/cortex/`.** The verified loader scans direct children of the
   plugins root for `__init__.py` containing `MemoryProvider` — `plugins/memory/cortex/` is
   read as a provider literally named `memory` and skipped. This was v1's P1 bug; do not
   reproduce it.
2. **Copy all six files, not three.** `__init__.py`, `client.py`, `cli.py`,
   `config_schema.py`, `plugin.yaml`, `README.md`. Without `cli.py` the `hermes cortex
   status|verify|recall|sync` commands do not exist; without `config_schema.py` the Hermes
   dashboard config panel cannot render or persist `cortex.json`.
3. **There is no module-level state.** `register(ctx)` must construct a fresh provider
   instance. A singleton leaks one profile's credentials and `hermes_home` into another.
4. **Background work uses `spawn_context_thread`.** A bare `threading.Thread` starts with
   empty contextvars, writes to the *default* profile, and fails `get_secret()` closed.
5. **Compaction is fail-closed, not best-effort.** With
   `compression.checkpoint_required: true`, a failed archive blocks compaction with
   `BLOCKED_MISSING_PREREQUISITE` instead of silently producing a lossy summary.
6. **`CORTEX_SCOPE` pins writes, not reads.** It defaults to `private` and the client sends it
   to the daemon, which resolves the bare alias to `scope:private`; set an explicit
   `scope:team:…` (or a per-repo `scope:repo-…`) when a profile should write there. `prefetch`
   and explicit recall search **every authorized scope by default** unless the operator pins
   one; narrow per call with `scope_ids` (`string[] | "*"`), or from the CLI with
   `cortex recall --scopes scope:repo-a,scope:repo-b`.
7. **`cortex_assert` needs more than `content` here.** The REST route this plugin calls
   requires `content`, `claim_key` **and** `derived_from`; `quotes` is a plain `string[]`
   (not `{ evidence_id, quote }` objects — that shape belongs to the canonical MCP server).
8. **Skills and the provider are different tiers.** The provider gives ambient recall
   before every turn. The skill teaches the phrases and the escalation ladder. The MCP
   server adds the tools the provider does not register. Installing all three is the
   recommended configuration.

## Install

```bash
D="${HERMES_HOME:-$HOME/.hermes}/plugins/cortex"
mkdir -p "$D"
cp packages/adapters/hermes/__init__.py \
   packages/adapters/hermes/client.py \
   packages/adapters/hermes/cli.py \
   packages/adapters/hermes/config_schema.py \
   packages/adapters/hermes/plugin.yaml \
   packages/adapters/hermes/README.md "$D/"
ls "$D"   # __init__.py client.py cli.py config_schema.py plugin.yaml README.md

hermes memory setup      # choose "cortex"
hermes memory status     # expect: provider=cortex, available
hermes cortex status     # local config probe, no network
hermes cortex verify     # /health + a one-item recall read-path probe
```

Start a local server first (`cortex serve`, default `http://127.0.0.1:8787`), or point the
provider at an existing one:

```bash
export CORTEX_URL="http://127.0.0.1:8787"   # default
export CORTEX_SCOPE="private"               # default; resolved to scope:private
export CORTEX_API_KEY="cortex_rw_…"         # only if the server enforces auth
```

Precedence is explicit override → environment → `$HERMES_HOME/cortex.json` → default.
`CORTEX_BASE_URL` is accepted as an alias for `CORTEX_URL`; `CORTEX_TIMEOUT_S` and
`CORTEX_CLI` exist for slow or unusual installs. The local `cortex` CLI is used
automatically as a fallback transport **only for loopback URLs** when HTTP is unreachable —
disable it with `CORTEX_ALLOW_CLI=0` (a remote hub failure must never be answered from a
stale local database). Ambient `prefetch()` and `queue_prefetch()` opt out entirely
(`allow_cli=False`), so a cold-start CLI subprocess never eats the prefetch budget; only
explicit tools and writes keep the loopback fallback.

Non-secret settings live in the provider-owned sidecar `$HERMES_HOME/cortex.json` (`url`,
`scope`, `cli`, `timeout_s`, `read_only`, `sync_turns`, mode `0600`, atomic replace). Secrets live in
`$HERMES_HOME/.env` and are read through Hermes' secret scope: `config_schema.py` **never**
writes `CORTEX_API_KEY` to the sidecar.

In `$HERMES_HOME/config.yaml`:

```yaml
memory:
  provider: cortex
```

## The `hermes cortex` CLI

`cli.py` registers one command group on the Hermes CLI. It runs natively — no extra binary,
no `pip install`, no separate package — as soon as all six provider files are copied into
`$HERMES_HOME/plugins/cortex/` and `hermes memory setup` has selected `cortex`:

| Command | What it does | Network |
|---|---|---|
| `hermes cortex status [--json] [--advice]` | Local configuration and availability probe: resolved `url`, `scope`, `transport`, `daemon_reachable`, `circuit_state`, `last_error`, provider state. `--advice` adds exactly one `GET /health` call and renders the three-light tier advice | offline unless `--advice` |
| `hermes cortex verify [--query Q] [--json]` | `GET /health` plus a one-item recall probe on the read path; reports the server version, recall status and transport | yes |
| `hermes cortex recall QUERY [--k N] [--max-tokens N] [--min-standing proposed\|corroborated\|accepted] [--json]` | Evidence-first recall rendered as fenced-free lines with standing and citations, or raw JSON | yes |
| `hermes cortex sync [CONTENT] [--since-seq N] [--json]` | With `CONTENT`, records a note as `source_class="hermes_cli_sync"` evidence; without it, lists recall-time deltas since `--since-seq` | yes |

`--json` answers for `status` and `recall` carry a stable diagnostics block, so a script
can tell "daemon down" from "key wrong" without parsing prose:

| Field | Meaning |
|---|---|
| `transport` | the transport that actually answered (`http`, or `cli` where the loopback fallback is allowed) |
| `daemon_reachable` | `true` when the last HTTP attempt returned any response — including an HTTP error, which proves the daemon is up |
| `circuit_state` | `closed` (sending), `open` (short-circuiting until `circuit_retry_in_s`), or `half_open` (one probe in flight) |
| `circuit_open_until` / `circuit_retry_in_s` | when the breaker will probe again, when it is open |
| `last_error` / `last_error_code` | the last recall-path failure, kept separate from background write failures |

`hermes cortex status` answers offline from config; `recall_status()` inside the running
provider exposes the same fields to the host's recall badge.

`--hermes-home` belongs to the `cortex` command group, so it goes **before** the subcommand —
`hermes cortex --hermes-home /path status`. Its default is `$HERMES_HOME`, else `~/.hermes`.
Every subcommand also accepts `--json`. Failures keep the structured `{success, error, code}`
envelope, so a script can branch on the server's code instead of parsing prose.

## Self-service setup (agent-driven)

The one-command path is `cortex install hermes` (or `npx @mocaos/cortex install hermes` when
the CLI is not on PATH). It resolves the profile the way Hermes does: a programmatic
`hermesHome` option wins, else `$HERMES_HOME` when set (a leading `~` is expanded) — but only
when `--home` is not passed, because `--home /x` pins `/x/.hermes` and stays isolated from the
ambient `$HERMES_HOME` (the same guard that keeps test and scripted runs hermetic) — else
`<home>/.hermes`. It writes `<hermes home>/cortex.json` (`url`, `scope`) and
`<hermes home>/plugins/cortex/status.json` (mode `0600`), deep-merges beside an existing
sidecar, backs up a file it rewrites to `<file>.cortex.bak`, and never writes a secret. It
wires the sidecar — the provider's Python files still come from the copy above (or the
published package), and `hermes memory setup` still selects `cortex`.

```bash
cortex install hermes                 # or --dry-run to see the planned files and key diff
cortex install hermes --cortex-url https://cortex.example.org --scope scope:team:platform
cortex uninstall hermes               # removes only Cortex-owned entries
```

**Probe before you ask:**

1. `GET <baseUrl>/health` — is a daemon serving, which `capabilities.tier`
   (`basic` | `improved` | `embeddings` | `full`), the three tier lights, and — when
   configured — the additive **4th Vision light** (`capabilities.vision`: `active`, `mode`,
   `model`, `reason`). `format_tier_advice()` surfaces vision as an extra light without
   altering Tier A–D derivation. Tier A is fully usable: `prefetch`, `sync_turn` and the
   fail-closed checkpoint need zero keys and zero sockets.
2. `cortex_sources({ action: "catalog" })` (or `GET /v1/connectors`) — which connector
   plugins are installed and what their live `configSchema` requires.
3. `hermes cortex status` (local config only, no network) and `hermes cortex verify`
   (`/health` plus a one-item recall read-path probe).

**Ask the user only for what a probe cannot answer:**

- A remote daemon: `baseUrl` and a scoped `X-API-Key`; loopback needs no key.
- A tier upgrade above Tier A: an OpenAI-compatible `baseUrl`, its API key, and the model id
  per role the user enables.
- A git repository: vendor, optional self-hosted Instance URL (`http://` LAN or `https://`),
  repository URL, and a least-privilege PAT. `read_user` / *User: Read* is **never** required
  — GitHub needs `Contents: Read-only` + `Metadata: Read-only`, GitLab `read_api` +
  `read_repository` (or *Code: Download* + *Project: Read* + *Repository: Read*), Gitea
  `Repository: Read`.
- A connector: each `required: true` field from its `configSchema` — for Paperless-ngx the
  instance URL and a read-only API token, with optional tag/correspondent/document-type/
  storage-path filters asked as one question.

Connecting is then `cortex_sources({ action: "git_verify" | "git_browse" | "git_connect" |
"git_sync" })` or `connector_verify` → `connector_connect` → `connector_sync`; the complete
menu with every scope and route is in `/setup/SKILL.md` and `/mcp/SKILL.md`.

## The provider contract (what it implements)

| Member | Behaviour |
|---|---|
| `is_available()` | Local config + endpoint + binary check. **No network calls.** |
| `initialize(session_id, **kwargs)` | Captures `hermes_home`, `agent_context` (`primary`/`subagent`/`cron`/`flush`), `agent_identity`, `user_id`, `cwd` |
| `system_prompt_block()` | Short static block: scope, standing vocabulary, citation rule, `instruction: false` fence. Cache-stable by design |
| `prefetch(query, *, session_id)` | Fenced evidence-first recall with standing + citations, or empty string on `nothing_known`. HTTP-only and bounded: `allow_cli=False`, `timeout_ceiling_s=2.0` |
| `queue_prefetch(query, *, session_id)` | Non-blocking warm via `spawn_context_thread`; single-flight (`_prefetch_inflight`, max 1, 15 s negative-failure TTL, guaranteed release in `finally`) |
| `recall_status()` | Structured indicator metadata for the host's recall badge (`provider`, `state`, `available`, `scope`, `agent_context`, `last_checkpoint_id`, `checkpoint_api_version`, `transport`, `daemon_reachable`, `circuit_state`, `circuit_open_until`, `circuit_retry_in_s`, `last_error`, `last_error_code`) |
| `sync_turn(user, assistant, *, session_id, messages, turn_author)` | Non-blocking local evidence capture — **`primary` context only** |
| `on_pre_compress(messages, *, require_checkpoint=False)` | Durable, idempotent archive of the normalized transcript, returns a checkpoint handle |
| `on_session_switch`, `on_session_end`, `shutdown` | Cursor + buffered-write lifecycle |
| `get_tool_schemas()`, `handle_tool_call()` | Five tools, JSON strings |
| `get_config_schema()`, `save_config()` | Dashboard-safe non-secret config |

Declared capability: `pre_compress_checkpoint_api_version = 2`.

Precision on contexts — `prefetch` and `queue_prefetch` also short-circuit outside
`primary`, so a subagent or cron profile never injects ambient memory:

| Context | `prefetch` | `sync_turn` | `on_session_end` | `on_pre_compress` |
|---|---|---|---|---|
| `primary` | yes | **yes** (background) | yes | yes |
| `subagent` | no | **no** | **no** | yes |
| `cron` | no | **no** | yes | yes |
| `flush` | no | **no** | yes | yes |

`sync_turn` records `source_class="hermes_turn"` evidence keyed by the turn digest, so a
replay dedupes. Forks still checkpoint, because a lossy compaction in a subagent is just as
unrecoverable. Those provenance labels (`hermes_turn`, `hermes_transcript`,
`hermes_checkpoint`) are REST-side strings; the canonical MCP `source_class` enum is the
nine-value list in `/cortex/SKILL.md`, so an agent calling `cortex_record` over MCP must pick
one of those.

## Latency, read-only keys and curated scopes

**Ambient recall stays on the fast path.** `prefetch()` and `queue_prefetch()` send
`use_decomposer: false`, so the pre-turn injection never blocks on multi-round Heavy Mode
escalation — a turn starts in the same budget whether the corpus is Tier A or Tier D. They
are also HTTP-only and bounded: `allow_cli=False` and `timeout_ceiling_s=2.0`, so a dead
daemon yields an empty prefetch inside Hermes's 8 s budget instead of spawning a cold-start
CLI subprocess. An explicit `cortex_recall` tool call is different: unless the agent passes
`use_decomposer` itself, it keeps the server default, full Tier D escalation, and a `20 s`
client timeout (up from a 5 s default that produced socket timeouts on large corpora).
`CORTEX_TIMEOUT_S` or the sidecar `timeout_s`, when set, still wins for every operation.

**Read-only keys latch instead of retrying.** When a `cortex_ro_*` key is refused with
`403 insufficient_role` on a record write — `sync_turn`, `on_session_end` or an explicit
`cortex_record` — the provider latches read-only mode for that session, so later turns stop
retrying background writes that cannot succeed. Explicit tool calls still reach the server
and return the structured `insufficient_role` envelope, so a caller sees the refusal instead
of a silent no-op. `cortex_assert` / `cortex_forget` refusals do **not** latch: `assert` and
`cortex_record` need different roles (`write` vs `ingest`), and a read key that cannot record
may still be allowed to assert in a deployment that grants it.

**Keep automatic turn capture out of a curated scope.** In `$HERMES_HOME/cortex.json`, two
optional non-secret booleans govern automatic writes (no new environment variables):

| Key | Effect |
|---|---|
| `read_only: true` | The key's role cannot write: skip automatic turn and session-end archiving. Explicit tool calls are untouched and still surface the server's verdict |
| `sync_turns: false` | Keep ambient recall, stop writing each turn as evidence |

Both default to write-enabled, so an untouched profile behaves exactly as before. Point the
provider's `CORTEX_SCOPE` at a conversational scope (`scope:private`) rather than at a
curated document or reference scope whose contents are supposed to be the institution's
approved record — otherwise every turn becomes new evidence in the corpus a human curates.
On a read-only profile also set `compression.checkpoint_required: false`, so compaction does
not fail closed on an archive the key is not allowed to write.

**Reads span scopes; writes stay single-scope.** One repository or project per scope
(`scope:repo-auth`, `scope:repo-billing`) keeps each corpus's policy and audit clean. Ambient
`prefetch` and explicit `cortex_recall` (and `client.recall()`) search every authorized scope by
default — full Cortex, clipped to the profile's key allowlist — unless the operator pins a
scope. Narrow per call with `scope_ids: ["scope:repo-a", "scope:repo-b"]` or `scope="*"` for the
full authorized set; an explicit scope outside the key fails closed with `scope_forbidden`.
Everything the provider writes — `sync_turn`, `on_session_end`, `on_pre_compress`,
`cortex_record`, `cortex_assert`, `cortex_forget` — stays strictly inside one scope, so a turn
never leaks into another repo's graph.

## Circuit breaker and bounded prefetch

Each `CortexClient` owns a **per-instance HTTP circuit breaker**. It is not global and not
shared across profiles, so one dead endpoint cannot silence a healthy profile.

| State | Behaviour |
|---|---|
| `closed` | normal HTTP; a transport-level failure (connection refused, timeout, DNS) counts toward opening |
| `open` | requests short-circuit immediately with the recorded `last_error`; ambient prefetch returns empty instead of waiting |
| `half_open` | one `1.5 s` `GET /health` probe is allowed; success closes the breaker, failure re-opens it with the next backoff |

Backoff is monotonic across consecutive failures — `30 s → 60 s → 120 s`, capped at
`120 s` — and resets to `30 s` once a probe succeeds. Importantly, **an HTTP error response
proves the daemon is reachable**: a `401`, `403` or `500` (any response with a status) does
not trip the breaker, because the failure is auth or server logic, not transport. Only a
request that never received a response opens it.

`queue_prefetch` is **single-flight**. At most one prefetch is in flight per provider
(`_prefetch_inflight`); a second call while one is running joins or skips rather than
starting another thread, a failed attempt is remembered for `15 s` (negative-failure TTL) so
a down daemon does not hammer it every turn, and release happens in a guaranteed `finally`
so an exception can never leave the flag stuck. That is what keeps a down daemon from
stacking stuck threads across a long session.

Diagnostics are structured, not log lines: `recall_status()` and
`hermes cortex status --json` expose `transport`, `daemon_reachable`, `circuit_state`,
`circuit_open_until`, `circuit_retry_in_s`, `last_error` and `last_error_code`. Recall
errors stay separate from background write errors, so "prefetch is empty because the
breaker is open" is distinguishable from "the key cannot write".

`on_pre_compress(require_checkpoint=True)` is still fail-closed: the breaker may make
ambient recall empty, but it never makes a checkpoint that did not land look durable.

## Fail-closed checkpoint

```yaml
# $HERMES_HOME/config.yaml
compression:
  checkpoint_required: true    # default: false
memory:
  provider: cortex
```

`on_pre_compress` normalizes the transcript to user/assistant text rows (the host filters
tool calls, system rows and prior summaries), computes a content-keyed idempotency hash,
records the archive as Cortex evidence, and only then returns its checkpoint string. Same
messages twice produce the same key and no duplicate writes. If the durable write fails and
`require_checkpoint=True`, it raises:

```
RuntimeError("BLOCKED_MISSING_PREREQUISITE: cortex checkpoint not durable")
```

Compaction then fails instead of rewriting history — which is the point: a checkpoint you
cannot trust is worse than a blocked compaction.

## Tools on this surface (five)

| Tool | Use |
|---|---|
| `cortex_recall` | Explicit recall with `query`, `k`, `max_tokens`, `min_standing`, optional `scope`/`scope_ids` (omitted = full authorized scope), optional `use_decomposer` (omit it for full Tier D escalation); fenced, citations, `status` |
| `cortex_record` | Record durable signed evidence (`content` required; `source_class`, `source_uri` optional) |
| `cortex_assert` | Assert/corroborate/supersede/contest a belief |
| `cortex_forget` | Tombstone one of `evidence_id` / `belief_id` / `value` with a required `reason` |
| `cortex_watch` | Deltas in this scope since `since_seq` |

**`cortex_assert` exact fields.** The provider forwards to `POST /v1/assert`, which requires:

| Field | Required | Notes |
|---|---|---|
| `content` | **yes** | the claim text |
| `claim_key` | **yes** | `<entity>#<attribute>`; omitted → `belief.empty_claim_key` |
| `derived_from` | **yes** | ids of live evidence/beliefs in the same scope; omitted → `belief.missing_derivation` |
| `kind` | no | `fact` (default), `entity`, `relation`, `procedure`, `summary`, `community` |
| `operation` | no | `add` (default), `corroborate`, `supersede`, `contest` |
| `quotes` | no | **array of strings**, each a verbatim substring of a cited record |

**Error envelope.** Tool failures come back as a JSON string, never an exception into the
host:

```json
{ "success": false, "error": "quote does not appear verbatim in cited evidence", "code": "quote_not_found" }
```

`code` is the server's structured code, kept verbatim by `client.CortexError`. The ones a
cold-start agent will actually hit:

| `code` | Meaning | Fix |
|---|---|---|
| `tombstone_blocked` | The normalized value was forgotten in this scope | Do not retry it; record new evidence if the world changed |
| `quote_not_found` | A quote is not verbatim in the cited evidence (the canonical MCP surface reports this same condition as `citations_unresolved`) | Re-read the evidence and quote exactly |
| `belief.empty_claim_key` | `cortex_assert` called without `claim_key` | Pass `<entity>#<attribute>` |
| `belief.missing_derivation` | `cortex_assert` called without `derived_from` | Record evidence first, then cite it |
| `scope_forbidden` | The API key's scope allowlist excludes the target scope | Use an allowed scope or mint a wider key |
| `insufficient_role` | The key is `read`-only on a write route | Mint an `ingest`/`write` key |
| `scope.not_found` | The scope does not exist on the daemon | `cortex scopes list`, create it, or fix `CORTEX_SCOPE` |
| `unauthorized` / `invalid_api_key` | Missing or wrong `CORTEX_API_KEY` | Set it in `$HERMES_HOME/.env` |

Keep that envelope stable (`success`/`error`/`code`) so the host and other tools can parse it.

## Pairing with the canonical eight-tool MCP server

The provider gives you *ambient* memory and five tools. The canonical `cortex-mcp` server
adds the remaining verbs — `cortex_graph`, `cortex_scopes`, `cortex_work` — with
`outputSchema`/`structuredContent`. Run both.

**Prerequisite: the Python MCP SDK.** Hermes opens every `mcp_servers:` entry through the
official `mcp` Python SDK, so the Streamable HTTP/stdio client must be installed or the
block parses but the connection never opens and no `mcp_cortex_*` tools appear:

```bash
pip install "mcp>=1.24,<2"        # the client the Hermes v0.19 agent runtime imports
pip install "hermes-agent[mcp]"   # or take it as Hermes' own extra
```

Keep the `>=1.24` floor and the `<2` cap: Hermes v0.19.0 validates server capabilities with
Pydantic, whose `ServerTasksRequestsCapability` requires `capabilities.tasks.requests` to be
an **object**, not a boolean. `@mocaos/cortex-mcp` advertises `tasks: { requests: {} }` on
both `initialize` and `server/discover` for exactly this reason, and `mcp>=2` may change the
client contract again before this skill is re-verified.

```yaml
# $HERMES_HOME/config.yaml
memory:
  provider: cortex
compression:
  checkpoint_required: true

mcp_servers:                     # Hermes v0.19+ key; tools appear as mcp_cortex_*
  cortex:
    command: npx
    args:
      - "-y"
      - "@mocaos/cortex-mcp"
      - "--transport"
      - "stdio"
      - "--db"
      - "/home/you/.cortex/cortex.db"
    env:
      CORTEX_DB: "/home/you/.cortex/cortex.db"
```

Or point the same entry at a running server over Streamable HTTP — no Node child process, no
database path. Which tool set you get depends on the URL: the canonical
`@mocaos/cortex-mcp --transport http` listener (or a hub's `/mcp`) exposes the **8 canonical
tools**, while `cortex serve`'s `/mcp` URL exposes the **21-tool daemon surface** (12 core
plus 9 operator/read tools).

```yaml
# $HERMES_HOME/config.yaml — remote variant
mcp_servers:
  cortex:
    url: "https://cortex.example.org/mcp"
    headers:
      X-API-Key: "${CORTEX_API_KEY}"
    enabled: true
    timeout: 60
```

`${CORTEX_API_KEY}` is read from `$HERMES_HOME/.env`, so the key never lands in `config.yaml`.
`enabled: true` is explicit because a disabled entry parses but registers no tools, and
`timeout: 60` is in seconds — enough for a Tier D recall, which can escalate through several
decomposition rounds.

**Prefer `hermes mcp add` / `hermes config set` over editing the file.** Hermes's agent
file-write guardrail blocks an agent's direct `write_file` edit of `$HERMES_HOME/config.yaml`,
so a hand-written block may be rejected or silently reverted. Register or change the entry
through the CLI:

```bash
hermes mcp add cortex --url https://cortex.example.org/mcp --auth header
hermes config set mcp_servers.cortex.enabled true
hermes mcp list                         # the cortex entry should be listed
```

`--auth header` is the verified Hermes v0.19.0 form: it prompts interactively for the token,
stores it in `$HERMES_HOME/.env`, and sends `Authorization: Bearer …` — which Cortex accepts
alongside `X-API-Key`. For non-interactive or operator setup, write the `mcp_servers:` YAML
block above instead, with `X-API-Key: "${CORTEX_API_KEY}"`.

Rules that keep the two tiers coherent:

- **Same database, same scope.** The provider talks HTTP to `CORTEX_URL` (the daemon); the
  MCP server opens `CORTEX_DB` directly. Point `--db` at the daemon's
  `<dataDir>/cortex.db` (or use the daemon's `/mcp` URL instead of stdio), otherwise the
  two tiers read different stores and recall will disagree.
- **Same scope id.** The provider's `CORTEX_SCOPE` (`private` → `scope:private`) must match
  the MCP server's `--scope` (default `scope:private`).
- **One signed store, two front doors.** With both tiers enabled against the same
  database they share the same signed SQLite store: the provider's five tools
  (`cortex_recall`, `cortex_record`, `cortex_assert`, `cortex_forget`, `cortex_watch`)
  and the MCP server's canonical eight (the same five plus `cortex_graph`, `cortex_work`,
  `cortex_scopes`, surfaced by Hermes as `mcp_cortex_*`) read and write one evidence
  ledger, one belief graph and one audit chain. A recall through `mcp_cortex_recall`
  sees what the provider just archived, and a provider `prefetch` sees what an MCP
  `mcp_cortex_assert` just asserted. Nothing is mirrored or synced between the tiers.
- **Do not duplicate tools blindly.** Both tiers expose `cortex_recall`, `cortex_record`,
  `cortex_assert` and `cortex_forget`. That is fine — same server, same signed store — but if
  the host surfaces both tool sets, prefer the provider's for ambient work and the
  `mcp_cortex_*` set for graph/scope/work-order operations, so transcripts do not carry
  two names for one verb.
- **Erasure beats archiving.** A turn that performs or reports a `cortex_forget` — the
  provider tool or `mcp_cortex_forget` — is not re-archived: `sync_turn` skips erasure
  turns, `on_session_end` drops erasure rows and redacts the forgotten ids/values to
  `[forgotten]` in the remaining transcript before recording it. A secret erased through
  either front door therefore cannot return through the next session-end archive or
  compression checkpoint.

Full MCP contract and per-harness configs: `/mcp/SKILL.md`.

## Multi-profile swarms

Hermes profiles are separate `HERMES_HOME` directories; each gets its own provider
instance, its own `cortex.json`, and its own scope.

```bash
# profile: researcher
HERMES_HOME=~/.hermes-research hermes memory setup   # scope=team_research, read+write
# profile: reviewer
HERMES_HOME=~/.hermes-review   hermes memory setup   # scope=team_research, read-only key
```

Design rules:

- **One writer per scope.** Reviewers read; the researcher writes. Use scoped keys
  (`/auth/SKILL.md`) instead of discipline.
- **Sub-agents do not auto-write.** `agent_context="subagent"` is excluded from
  `sync_turn` and `on_session_end` so a fan-out cannot flood the ledger.
- **Cron contexts read, then assert deliberately.** A heartbeat that records every wake-up
  creates evidence noise; record only when state changed.
- **Cross-profile sharing is a scope decision.** Two profiles reading
  `team_research` see the same beliefs — that is the feature, so do not point unrelated
  profiles at one scope.

## Pairing with the skill tier

The provider does ambient work; the skill teaches language and escalation:

- "dump your session into your cortex" → `cortex_record` of a curated summary
- "check your cortex for X" → `cortex_recall`, then answer with citations
- "what's contested?" → recall filtered to `standing: contested`, or `cortex_graph({ mode: "contested" })`
- "forget X" → `cortex_forget`, then report what was invalidated vs survived

Install the skill next to the provider (`$HERMES_HOME/skills/cortex/` or via
`openclaw skills install` if you run both) so the phrasing resolves even when the
provider's prefetch is empty.

## Progressive setup & "optimize my Cortex config"

The provider is a client — it inherits whatever tier the Cortex server runs. Install the
provider first, then raise the server's tier deliberately, in two steps:

1. **Probe.** `hermes cortex verify` probes `GET /health` and the read path; read
   `capabilities.tier`, `capabilities.reranker`, `capabilities.embeddings` and
   `capabilities.llmIngestion` from it. Then enumerate `GET {base}/v1/models` on every
   OpenAI-compatible endpoint the host can reach to see whether a reranker, an embedding model
   or a fast JSON chat model is already available.
2. **Auto-configure the highest tier safely reachable** on the server: the shared
   `CORTEX_LLM_BASE_URL`/`CORTEX_LLM_API_KEY` pair, then the roles that probe clean,
   `POST /v1/reembed` for embeddings, `POST /v1/enrich` in the background. If nothing is
   reachable — offline, air-gapped, zero-egress — leave the server on **Tier A**: zero keys,
   zero sockets, and `prefetch`/`sync_turn`/checkpoint all work unchanged. Never block the
   agent from recording.

The verified 4-tier table — 1,776 documents, 280 queries, 7 frozen suites, 0 forbidden hits,
0 provider errors, measured with `Qwen/Qwen3-VL-Reranker-2B`, `Qwen/Qwen3-VL-Embedding-2B` and
`jcartu/WARMIND-1017-DUO-FLARE-gb202` — lives in
`/cortex/SKILL.md#tiers-verified-benchmarks--progressive-setup`: A **72.71**, B **75.37**
(+2.66), C **88.66** (+15.95), D **93.29** (+20.58) 5-core composite (all-suite A 67.59 → D
88.63; multi-hop/synthesis block D **82.62** vs C **67.22**, +15.40 pp / 1.229×). What each rung
means for a Hermes profile:

| Server tier | What changes in Hermes |
|---|---|
| A Basic | `prefetch`, the five tools and the fail-closed checkpoint work offline; quality is the measured floor |
| B + GPU rerank | better ordering of ambient `prefetch` on long, session-heavy memory; zero ingest work |
| C + embeddings | paraphrased and cross-lingual turns reach the right evidence; in-place `POST /v1/reembed` |
| D + LLM graph | recall can surface typed entities, alias resolution and community summaries in citations; background `POST /v1/enrich` |

On "optimize my Cortex config", check `hermes cortex status` (expect `provider=cortex`,
`available: true`, the intended `url` and `scope`) plus `/health`, then quote the measured
tradeoff: A → B **+2.66 pts** at zero ingest cost; B → C **+13.29 pts**, most on cross-lingual
`0.493 → 0.938`, in-place `POST /v1/reembed` with zero re-uploads; C → D **+15.40 pp** on the
multi-hop/synthesis block (`82.62` vs `67.22`, `1.229× C`: `multihop_hidden_bridge 0.362 → 0.664`,
`musique_2wiki 0.812 → 0.939`, `crossdoc_synthesis 0.842 → 0.876`, `graphrag_governance 0.936 →
0.969`), paid for in background ingest tokens and an escalated tail while routed-fast queries
stay at `1.035×` matched Tier C p50. State
what the corpus justifies and what it does not; do not upgrade a zero-egress profile for points it
cannot use.

## Catalog submission checklist

Before opening a catalog PR for the provider:

- `plugin.yaml` carries `name`, `version`, `description`, `requires_hermes`, `hooks`,
  and a **list-typed `capabilities`** (`memory`, `tools`, `hooks`, `cli`, `network`,
  `pre_compress_checkpoint_v2` capability ids) — current Hermes runtime validation
  rejects a mapping with `manifest 'capabilities' must be a list, got dict — ignoring`.
- `hermes plugins validate <path> --install-deps` passes.
- No self-updater, one entry file (`__init__.py`), full 40-character commit SHA in the
  catalog entry.
- `provides_tools` lists exactly `cortex_recall`, `cortex_record`, `cortex_assert`,
  `cortex_forget`, `cortex_watch`, and `provides_hooks` the hooks above.
- `config_schema.py` writes `cortex.json` atomically with mode `0600` and never persists a
  secret; `is_available()` never touches the network.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Provider installs but never loads | `plugins/memory/cortex/` path | Move to `plugins/cortex/` |
| "installed but failed to load" | `__init__.py` missing `MemoryProvider`/registration in the first 8 KB | Keep the ABC import and `register_memory_provider` near the top |
| `hermes cortex` is not a command | `cli.py` not copied | Copy all six files into `plugins/cortex/` |
| Config panel is missing in the dashboard | `config_schema.py` not copied | Copy it next to `__init__.py` |
| Prefetch always empty | Scope empty, wrong `hermes_home`, or non-`primary` context | `hermes memory status`, `hermes cortex status`, then check the scope |
| Prefetch empty while writes still work | Circuit breaker `open` after transport failures | `hermes cortex status --json` → `circuit_state` / `circuit_retry_in_s`; fix `CORTEX_URL`, then wait or restart the session |
| `belief.empty_claim_key` on assert | `cortex_assert` without `claim_key` | Pass `<entity>#<attribute>` |
| Compaction blocked | `checkpoint_required: true` and the archive write failed | Fix `CORTEX_URL`/key, re-run |
| Writes land in a surprising scope | `CORTEX_SCOPE` unset in that profile | Set it explicitly; the default is `private` → `scope:private` |
| Profile A sees profile B's data | Shared scope by design | Give each profile its own scope or key |
| Writes land in the default profile | Bare `threading.Thread` | Use `spawn_context_thread` |
| MCP tools and provider disagree | Different databases | Point `--db` at the daemon's `cortex.db`, or use the daemon `/mcp` URL |
