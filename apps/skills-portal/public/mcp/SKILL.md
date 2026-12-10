---
name: mcp
version: "2.0.0"
description: Use this skill when connecting any MCP client to Cortex v2 — the canonical eight-tool server over stdio or stateless Streamable HTTP (protocol 2026-07-28), the daemon's convenience /mcp endpoint, exact input/output schemas, scoped X-API-Key headers, and verified configs for Pi, Hermes, OpenClaw, OpenCode and Claude Code.
category: core
status: active
license: Apache-2.0
---

# MCP — Cortex v2 as a Model Context Protocol Server

Agents meet Cortex over MCP in **three** places: the canonical eight-tool server (stdio or
Streamable HTTP), the hub's `/mcp` mount of that same server, and the daemon's legacy
`/mcp` bridge. They are not the same surface, and mixing them up is the most common
cold-start failure:

| Surface | How you reach it | Tools | Protocol |
|---|---|---|---|
| **Canonical** `@mocaos/cortex-mcp` | `cortex-mcp --transport stdio --db <path>` (or `--transport http --port <port>`) | the **8** tools below, alphabetical | `2026-07-28` primary; `2025-11-25` / `2025-06-18` handshake fallback |
| **Hub** `@mocaos/cortex-hub` | `POST https://<hub>/mcp` with `X-API-Key` | the same **8** tools | same `2026-07-28` contract |
| **Daemon convenience** `cortex serve` | `POST http://127.0.0.1:8787/mcp` | **12** tools, legacy names | legacy JSON-RPC `initialize` → `tools/list` → `tools/call`, text content only |

The canonical server embeds the engine: it opens the SQLite database itself, so there is no
HTTP hop, no `CORTEX_URL` and no API key. The daemon endpoint is the zero-install bridge in
front of the same database when you already run `cortex serve`.

## What you probably got wrong

1. **The package is `@mocaos/cortex-mcp`; the binary is `cortex-mcp`.** There is no
   `@cortex/mcp-server`.
2. **The canonical server is not a bridge to a URL.** It reads `--db <path>` (or `CORTEX_DB`,
   default `./cortex.db`) and `--scope <scopeId>` (or `CORTEX_SCOPE`, default `scope:private`);
   flags win over environment. It does **not** read `CORTEX_URL` or `CORTEX_API_KEY`. Point it
   at the same database file the daemon uses, or use the hub `/mcp` for a shared remote
   instance.
3. **MCP `2026-07-28` is stateless.** No `initialize` handshake, no `Mcp-Session-Id`.
   Clients may probe with `server/discover`, and list/read responses carry `ttlMs` and
   `cacheScope`. `subscriptions/listen` streams change notifications. Older clients get the
   `2025-11-25` / `2025-06-18` handshake instead of an error.
4. **Eight tools, in this exact alphabetical order** (the order is part of the prompt-cache
   contract): `cortex_assert`, `cortex_forget`, `cortex_graph`, `cortex_recall`,
   `cortex_record`, `cortex_scopes`, `cortex_watch`, `cortex_work`. There is no
   `cortex_health`, `cortex_graph_build`, `cortex_entity_lookup`, `cortex_community_search`,
   `cortex_enrich` or `approveBelief` on the canonical surface — those live on the daemon
   endpoint or behind curator-only REST routes.
5. **Every tool declares `outputSchema` and returns `structuredContent`.** Clients with typed
   tool results validate; text content is still returned for clients that only render text.
   Do not regex prose to read a result.
6. **`cortex_recall` can abstain.** `status: "nothing_known"` is a correct answer. Do not loop
   the same query hoping for a different result.
7. **Scope ids are validated:** `sc_[A-Za-z0-9]{8,32}` or `scope[:A-Za-z0-9_:-]{1,64}`.
   Omit `scope_id` to use the connection's bound default. Creating a scope without an explicit
   id yields `scope_<16 hex>`, which this validator rejects — pass `id` in a legal shape.
8. **`cortex_forget` takes one target, not a `target` object.** Set exactly one of
   `claim_key`, `evidence_id`, `belief_id` or `value`, plus a mandatory `reason`.

## The eight tools — exact contract

`Required in` is the JSON Schema `required` array. `Required out` is the `required` array of
the tool's `outputSchema`; the full schema adds `$defs` for the shared enums and item shapes.
Annotations are the MCP behavioural hints.

| Tool | Required in | Optional in | Required out | Annotations |
|---|---|---|---|---|
| `cortex_assert` | `operation`, `kind`, `content`, `derived_from` | `claim_key`, `quotes[]`, `entities[]`, `relations[]`, `valid_at`, `invalid_at`, `builder_model`, `builder_endpoint`, `scope_id`, `supersedes`, `standing`, `approved_by_human`, `idempotency_key` | `belief_id`, `standing`, `integrity_level`, `payload_hash`, `verifier`, `signature` | mutating · additive · non-idempotent |
| `cortex_forget` | `reason` | `evidence_id`, `belief_id`, `value`, `claim_key`, `scope_id`, `crypto_shred`, `dry_run`, `idempotency_key` | `tombstone_id`, `retracted_evidence_ids`, `retracted_belief_ids`, `surviving_independent_ids`, `audit_hash`, `signature` | mutating · destructive · idempotent |
| `cortex_graph` | `mode` | `scope_id`, `entity`, `belief_id`, `depth`, `kind`, `min_standing`, `as_of_valid`, `limit` | `mode`, `scope`, `truncated` | read-only · additive · idempotent |
| `cortex_recall` | `query` | `scope_id`, `k`, `max_tokens`, `kinds[]`, `entity`, `min_standing`, `include_history`, `as_of_valid`, `as_of_recorded`, `include_evidence`, `include_beliefs`, `watch_cursor`, `explain`, `rerank` | `status`, `items`, `stats`, `fenced_context`, `recall_id`, `k` | read-only · additive · idempotent |
| `cortex_record` | `source_class` (+ exactly one of `content` / `content_path`) | `content`, `content_path`, `title`, `source_uri`, `asserted_by`, `retrieved_at`, `valid_at`, `invalid_at`, `scope_id`, `integrity_level`, `crypto_shred`, `media_type`, `media`, `tags[]`, `metadata`, `idempotency_key` | `evidence_id`, `content_hash`, `signature`, `recorded_at`, `seq`, `inserted` | mutating · additive · idempotent |
| `cortex_scopes` | `action` | `id`, `name`, `kind`, `policy`, `principal` | `scopes` | mutating · additive · idempotent |
| `cortex_watch` | `action` | `scope_id`, `id`, `query`, `claim_key`, `entity`, `cursor`, `limit`, `subject`, `content`, `ttl_seconds`, `to_principal`, `belief_ids[]`, `note` | `watches`, `deltas`, `cursor` | mutating · additive · non-idempotent |
| `cortex_work` | `action` | `scope_id`, `id`, `kind`, `title`, `operation`, `cites[]`, `lease_seconds`, `status`, `result`, `limit`, `idempotency_key` | `work_orders` | mutating · additive · non-idempotent |

Enumerations (identical on every tool that uses them):

| Field | Values |
|---|---|
| `operation` | `add`, `corroborate`, `supersede`, `contest` |
| `kind` | `fact`, `entity`, `relation`, `procedure`, `summary`, `community` |
| `standing` (request) | `proposed`, `corroborated`, `accepted` |
| `source_class` | `human_document`, `human_message`, `agent_artifact`, `tool_result`, `web_page`, `repo_file`, `api_response`, `import_v1`, `operator_note` |
| `integrity_level` | `trusted_human`, `verified_internal`, `agent_derived`, `untrusted_external` |
| `cortex_graph.mode` | `entity`, `neighborhood`, `why`, `contested`, `stats`, `audit` |
| `cortex_scopes.action` | `list`, `get`, `create`, `set_policy`, `register_principal`, `whoami`, `pending_approvals`, `stats` |
| `cortex_watch.action` | `create`, `list`, `poll`, `cancel`, `create_intent`, `list_intents`, `create_handoff`, `list_handoffs` |
| `cortex_work.action` | `create`, `list`, `get`, `claim`, `release`, `submit` |
| `cortex_work.kind` | `compile`, `repair`, `rebuild_summary`, `verify`, `review`, `review_poison`, `handoff` |
| `cortex_work.status` (filter) | `open`, `claimed`, `submitted`, `accepted`, `rejected`, `expired` |

### Quirks that cost a first attempt

- **`quotes` is an array of objects**: `[{ "evidence_id": "ev_…", "quote": "verbatim substring" }]`.
  A bare `string[]` is accepted only by the daemon endpoint and the Hermes provider.
- **`claim_key` is schema-optional but behaviourally load-bearing.** Omitted, the server
  derives `claim:<sha256(content)[0:16]>`, so the same subject asserted twice lands on two
  claims. Always send `<entity>#<attribute>`.
- **`derived_from` accepts ids or `{ id, edge_strength }`** with `edge_strength` `strict`
  (default) or `weak`; 1–64 entries, all live and in the same scope.
- **`cortex_record` needs exactly one of `content` / `content_path`.** Both or neither is
  `invalid_argument`.
- **`cortex_forget` takes exactly one target:** `claim_key`, `belief_id`, `evidence_id` or
  `value`, plus a mandatory `reason`. `claim_key` retracts the whole topic group in one call
  and merges the accounting; zero or two targets is `invalid_argument`, and a `claim_key` with
  no matching belief is `not_found`.
- **`idempotency_key` is the replay switch** on `cortex_record`, `cortex_assert`,
  `cortex_forget` and `cortex_work`: the same key with identical arguments returns the prior
  result instead of appending a duplicate row. Reusing a key with different arguments is
  `invalid_argument`.
- **`cortex_watch` `create` needs `query`, `claim_key` or `entity`.** `poll` needs nothing
  beyond the scope and returns `{ deltas, cursor }`; `cortex_recall`'s `watch_cursor` argument
  is accepted but the handler recomputes deltas from the scope, so use `cortex_watch` for
  cursor-based polling.
- **`cortex_work` `claim` takes `lease_seconds`** (30–86400, default 900). A second claimant
  gets `claim_conflict`.
- **`standing` is a request, not a verdict.** `approved_by_human: true` from an agent is
  `authority_violation`.

## `outputSchema` and `structuredContent`

Every `tools/list` entry carries `inputSchema` **and** `outputSchema`, both JSON Schema
2020-12 with a shared `$defs` bundle: `ScopeKind`, `SourceClass`, `IntegrityLevel`,
`Standing`, `BeliefKind`, `EvidenceMedia`, `DecisionScreening`, `ScopeRef`, `Citation`,
`RecallItem`, `WatchDelta`, `RecallStats`.

- A `tools/call` result is `{ content: [{ type: "text", text }], structuredContent }`.
  `structuredContent` validates against the declared `outputSchema`; `additionalProperties:
  false` means a validator rejects unknown keys.
- `text` is `fenced_context` for `cortex_recall` (the fenced block, or `""` when
  `nothing_known`) and pretty-printed JSON for the other seven.
- Failures are `isError: true` with
  `{ "code": "…", "reason": "…", "retryable": false, "details": {} }`. `details.cortex_code`
  keeps the engine's original code. The 17 codes are documented in
  `/cortex/SKILL.md#failure-modes-and-their-meaning`.
- List and read responses carry `_meta: { ttlMs, cacheScope }`; `tools/list` is
  `ttlMs: 300000, cacheScope: "public"`, a tool call is `ttlMs: 0, cacheScope: "private"`.
  A typed client that rejects a fresh shape is usually caching an older `outputSchema`.

## Connect: canonical server, stdio

```bash
# embedded engine, same DB file as the daemon; scope defaults to scope:private
npx @mocaos/cortex-mcp --transport stdio --db "$HOME/.cortex/cortex.db" --scope scope:private
```

`CORTEX_DB` and `CORTEX_SCOPE` supply the same values as `--db` and `--scope`; the flags win.
`--help` lists `--db`, `--transport`, `--port`, `--host`, `--scope`.

Any stdio MCP client:

```json
{
  "mcpServers": {
    "cortex": {
      "command": "npx",
      "args": ["-y", "@mocaos/cortex-mcp", "--transport", "stdio", "--db", "/home/you/.cortex/cortex.db"],
      "env": { "CORTEX_DB": "/home/you/.cortex/cortex.db" }
    }
  }
}
```

## Connect: canonical server, Streamable HTTP

```bash
npx @mocaos/cortex-mcp --transport http --host 127.0.0.1 --port 8788 \
  --db "$HOME/.cortex/cortex.db" --scope scope:private
# POST http://127.0.0.1:8788/  (the listener is path-agnostic; POST only)
```

`Mcp-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers are validated when present, so
a mismatch between header and body is rejected as `header_body_mismatch`. Use the hub's
`/mcp` when you need auth:

```json
{
  "mcpServers": {
    "cortex": {
      "type": "http",
      "url": "https://hub.example.org/mcp",
      "headers": { "X-API-Key": "${CORTEX_API_KEY}" }
    }
  }
}
```

## Resources, prompts and subscriptions

- **Resources**: `cortex://scopes`, `cortex://stats`, `cortex://audit/verify`, plus scope
  templates (`scope_graph`, `scope_communities`, `scope_contested`) and item reads for a
  belief, its evidence and its `why` lineage.
- **Prompts**: `cortex-brief`, `cortex-correction-review`, `cortex-work-order`,
  `cortex_research_brief`, `cortex_audit_contested`, `cortex_memory_hygiene`,
  `cortex_vibecode_app`.
- **Subscriptions**: `subscriptions/listen` streams tool-list, prompt-list and resource-list
  change notifications. Resource `subscribe` is advertised; Cortex knowledge deltas are still
  computed locally at call time — `cortex_watch({ action: "poll" })` or `cortex_recall`
  (`watch_deltas`), never pushed.

## The daemon's `/mcp` convenience endpoint

`cortex serve` mounts a legacy JSON-RPC MCP bridge at `POST http://127.0.0.1:8787/mcp`
(GET returns `{ transport, protocolVersion, endpoint, tools }`). It speaks
`initialize` → `tools/list` → `tools/call` with `content[].text` only — no `server/discover`,
no `outputSchema`, no `structuredContent`, no resources, prompts or subscriptions. It reports
`protocolVersion: "2026-07-28"` in `initialize`, but the transport is the handshake style, not
the stateless revision. Its twelve tools:

| Daemon tool | Argument spelling | Maps to canonical |
|---|---|---|
| `cortex_health` | — | `GET /health` |
| `cortex_record` | `content` **required**, `scope`, `source_class`, `source_uri`, `valid_at`, `idempotency_key`, `metadata` | `cortex_record` |
| `cortex_recall` | `query` **required**, `scope`, `k`, `max_tokens`, `min_standing`, `include_history`, `as_of`, `rerank` | `cortex_recall` |
| `cortex_assert` | `content`, `claim_key`, `derived_from` **all required**; `quotes` is `string[]` | `cortex_assert` |
| `cortex_forget` | `reason` **required**, `evidence_id`, `belief_id`, `value`, `scope`, `crypto_shred` | `cortex_forget` |
| `cortex_watch` | `scope`, `since_seq` | `cortex_watch` |
| `cortex_graph` | `scope`, `entity`, `belief_id`, `depth` | `cortex_graph` |
| `cortex_graph_build` | `scope`, `max_entities`, `max_relations`, `min_cooccurrence` | graph promotion (no canonical tool) |
| `cortex_graph_core` | `scope`, `limit`, `connected_only` | graph core subgraph |
| `cortex_entity_lookup` | `query` **required**, `scope`, `limit`, `neighbor_limit`, `evidence_limit` | entity search |
| `cortex_community_search` | `query`, `scope`, `limit` | community search |
| `cortex_enrich` | `scope`, `mode` (`full`/`communities`), `concurrency` | background `POST /v1/enrich` |

Two consequences a cold-start agent must internalise: the daemon surface uses a bare
`scope` argument (resolved `private` → `scope:private`), and its `cortex_assert` demands
`claim_key` + `derived_from` even though the canonical schema marks `claim_key` optional.
Pick one surface per client and stay on it.

## Credential contract

| Variable / header | Used by | Notes |
|---|---|---|
| `CORTEX_DB` | canonical stdio/HTTP, CLI | SQLite path; `--db` wins |
| `CORTEX_SCOPE` | canonical server, Hermes provider, CLI | default scope; canonical server default `scope:private`, `--scope` wins |
| `--scope` | canonical server | default scope binding (`scope:private`) |
| `CORTEX_URL` | Hermes provider, SDK, CLI | daemon base URL, default `http://127.0.0.1:8787` |
| `CORTEX_API_KEY` | hub `/mcp`, daemon `/mcp`, REST | optional on a loopback daemon |
| `X-API-Key` / `Authorization: Bearer` | hub, daemon | scoped key, sent in a header, never a tool argument |

Daemon roles are `read` < `ingest` < `write` < `admin`; the hub uses
`reader` < `writer` < `curator` < `admin`. Minimum role per daemon tool: read for
`cortex_health`, `cortex_recall`, `cortex_graph*`, `cortex_entity_lookup`,
`cortex_community_search`; ingest for `cortex_record`, `cortex_graph_build`, `cortex_enrich`;
write for `cortex_assert`, `cortex_forget`, `cortex_watch`. A read-only key calling
`cortex_record` on the daemon gets `403 insufficient_role`; a key whose scope allowlist
excludes the target scope gets `403 scope_forbidden` — neither is a silent no-op. The hub
canonical `/mcp` requires `reader` for `cortex_recall` and `writer` for every other tool.

## Pi

`~/.pi/agent/mcp.json` (user) or `.pi/mcp.json` (project):

```json
{
  "mcpServers": {
    "cortex": {
      "url": "http://127.0.0.1:8787/mcp",
      "exposure": "direct",
      "description": "Cortex v2 institutional memory (daemon /mcp)"
    },
    "cortex-local": {
      "command": "npx",
      "args": ["-y", "@mocaos/cortex-mcp", "--transport", "stdio", "--db", "/home/you/.cortex/cortex.db"],
      "exposure": "direct",
      "description": "Cortex v2 canonical 8-tool server (embedded DB)"
    }
  }
}
```

Or install the native extension: `pi install npm:@mocaos/cortex-pi`. `"exposure": "direct"` is
mandatory for Cortex — Pi's default `codemode` exposure hides the tools behind an activation
step. See `/pi/SKILL.md`.

## Hermes

`$HERMES_HOME/config.yaml` — note the key is `mcp_servers:` (Hermes v0.19+); the toolset
appears as `mcp-cortex`:

```yaml
mcp_servers:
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

The native MemoryProvider (ambient prefetch, fail-closed checkpoints, five brain tools) is a
separate tier and pairs with this block; point both at the same database and scope. See
`/hermes/SKILL.md`.

## OpenClaw

```bash
openclaw mcp add cortex --command npx --arg -y --arg @mocaos/cortex-mcp \
  --arg --transport --arg stdio --arg --db --arg "$HOME/.cortex/cortex.db"
openclaw mcp set cortex-hub '{"url":"https://hub.example.org/mcp","transport":"streamable-http","headers":{"X-API-Key":"${CORTEX_API_KEY}"}}'
openclaw mcp doctor cortex --probe
```

Stored under `mcp.servers.<name>`; per-server `toolFilter`, timeouts and `auth: "oauth"` are
supported. See `/openclaw/SKILL.md`.

## OpenCode (V2 config)

`opencode.json`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "cortex": {
        "type": "remote",
        "url": "http://127.0.0.1:8787/mcp",
        "oauth": false,
        "headers": { "X-API-Key": "{env:CORTEX_API_KEY}" },
        "codemode": false
      },
      "cortex-local": {
        "type": "local",
        "command": ["npx", "-y", "@mocaos/cortex-mcp", "--transport", "stdio", "--db", "{env:CORTEX_DB}"],
        "environment": { "CORTEX_DB": "{env:CORTEX_DB}" },
        "codemode": false
      }
    }
  }
}
```

`{env:NAME}` is the only substitution syntax — `$NAME` is literal. `codemode` defaults to
true; set it false if Cortex's tools must appear directly. See `/opencode/SKILL.md`.

## Claude Code

`.mcp.json` at the repo root (committed, one-time approval):

```json
{
  "mcpServers": {
    "cortex": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "X-API-Key": "${CORTEX_API_KEY}" },
      "timeout": 600000
    },
    "cortex-local": {
      "command": "npx",
      "args": ["-y", "@mocaos/cortex-mcp", "--transport", "stdio", "--db", "${CORTEX_DB}"]
    }
  }
}
```

A `url` entry **must** carry `"type": "http"`; without it Claude Code reads the entry as stdio
and silently skips it. See `/claude-code/SKILL.md`.

## Other MCP clients

Any client that speaks stdio works with the same block:

```json
{
  "mcpServers": {
    "cortex": {
      "command": "npx",
      "args": ["-y", "@mocaos/cortex-mcp", "--transport", "stdio", "--db", "/home/you/.cortex/cortex.db"]
    }
  }
}
```

VS Code uses `"servers"` instead of `"mcpServers"`.

## Prompt pattern that works

Once connected, phrase work as institutional operations rather than chat:

- "Record this incident summary in `scope:team:platform` with the Grafana link as source."
- "What do we know about the annual-first pricing decision, and who corroborated it?"
- "Assert that the migration is complete with `claim_key: migration#status`, citing the two
  evidence ids you just recorded and quoting each verbatim."
- "Forget the old retry-policy belief and tell me which derived summaries were rebuilt."
- "Show the `why` lineage for `bl_01H…` — I want the evidence, not the summary."
- "Poll the pricing watch from cursor `w:128` and tell me what changed."

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `ECONNREFUSED 127.0.0.1:8787` | Daemon not running | `npx @mocaos/cortex serve`, or use the canonical stdio server with `--db` |
| Canonical server answers `scope_unknown` | `--scope` names a scope the database does not have | `cortex_scopes({ action: "list" })`; omit `--scope` for `scope:private` |
| `401 unauthorized` on a hub URL | Missing or expired key | Re-issue a scoped key, see `/auth/SKILL.md` |
| `403 insufficient_role` on a write tool | Daemon key is `read`-only | Mint an `ingest`/`write` key for that pipeline |
| `403 scope_forbidden` | Key's scope allowlist excludes the scope | Use an allowed scope or mint a wider key |
| `invalid_argument` on `cortex_assert` | `quotes` sent as strings, or `derived_from` empty | Send `[{ evidence_id, quote }]` and ≥1 live parent |
| `invalid_argument` on `cortex_forget` | Zero or two targets | Pass exactly one of `claim_key` / `evidence_id` / `belief_id` / `value` |
| `not_found` on `cortex_forget` with `claim_key` | No active belief carries that key in the scope | Recall the claim first, or forget by belief id / value |
| Canonical and daemon recall disagree | They point at different databases | Give both the same `--db` / data dir |
| Typed client rejects a result | Client caches an older `outputSchema` | Restart the client to refresh `ttlMs` metadata |
| `cortex_graph_core` returns nothing | Nothing promoted into the graph | Daemon `cortex_graph_build`, or finish an ingest/GitHub sync |
| `cortex_enrich` says `llm_ingestion_not_configured` | No ingest role resolved | Set `CORTEX_INGEST_MODEL` and the shared `CORTEX_LLM_*` pair |
| Tools missing in Claude Code | `url` entry without `"type": "http"` | Add the type field |
| Tools missing in OpenCode | `codemode` left at default true | Set `codemode: false` |
| Recall always abstains | Writing and reading different scopes | Align the bound scope on both connections |
