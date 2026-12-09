---
name: mcp
version: "2.0.0"
description: Use this skill when connecting any MCP client to Cortex v2 — protocol 2026-07-28 over Streamable HTTP or stdio, the eight core tools, four graph-explorer tools and the background cortex_enrich job, scoped X-API-Key headers, and exact verified configs for Pi, Hermes, OpenClaw, OpenCode, and Claude Code.
category: core
status: active
license: Apache-2.0
---

# MCP — Cortex v2 as a Model Context Protocol Server

`@mocaos/cortex-mcp` exposes Cortex v2 to any MCP client. Two transports, one tool
surface, one credential contract.

- **stdio** — `npx @mocaos/cortex-mcp` (no install, no port)
- **Streamable HTTP** — `http://127.0.0.1:8787/mcp` from the local server, or your hub URL

Both read the same environment: `CORTEX_URL` (default `http://127.0.0.1:8787`),
`CORTEX_API_KEY` (optional locally), `CORTEX_SCOPE` (default `private`), and
`CORTEX_PRINCIPAL_KEY` for signed writes.

## What you probably got wrong

1. **MCP `2026-07-28` is stateless.** No `initialize` handshake, no `Mcp-Session-Id`.
   Clients may probe with `server/discover`, and servers advertise `ttlMs`/`cacheScope`
   on list responses and support `subscriptions/listen` for change streams. Cortex serves
   this via streamable HTTP, and falls back to `2025-11-25` and `2025-06-18` for older
   clients.
2. **The npm package is `@mocaos/cortex-mcp`.** There is no `@cortex/mcp-server`.
3. **The server is a bridge, not the database.** You still need a running Cortex
   instance; locally that is `cortex serve` after `npx @mocaos/cortex init`.
4. **Cortex tools are pinned to a scope and a key role per connection.** A server with
   `CORTEX_SCOPE=team_platform` cannot read your private scope, the model cannot widen it
   by passing a different scope id unless the key allows it, and a `cortex_ro_` key
   cannot call `cortex_record` or `cortex_graph_build`.
5. **`cortex_recall` can abstain.** `{"abstained": true, "reason": "nothing_known"}` is a
   correct answer. Do not loop the same query hoping for a different result.
6. **`rerank`, `media` and `decisionScreening` are optional.** A server with
   `CORTEX_RERANK_MODEL=off` ignores `rerank`, stores `media` with the record but leaves images
   out of recall until a VL embedder is configured, and only emits `decisionScreening` when a
   `/v1/decisions` gate is set. Absent means absent, not broken. Tier A reranks with the built-in
   CPU reranker by default; Tier B moves it to `/v1/rerank` with `CORTEX_RERANK_MODEL=<model>`.
7. **`approveBelief` is not on the MCP surface.** Agent tools can propose and corroborate;
   only an off-agent curator (`X-Curator-Token`, `cortex approve`, or the `/ui` queue) can
   promote an `org` belief to `accepted`. That is the governance invariant, not a missing tool.
8. **`cortex_enrich` is a background job, not a write.** It returns a job id immediately;
   poll `GET /v1/enrich/status` and never treat the tool result as the finished graph. With no
   ingest role resolved it fails `llm_ingestion_not_configured` instead of doing nothing.

## The tool surface

Eight core tools answer the memory questions; four graph-explorer tools back the `/ui`
Graph step and deep research, and `cortex_enrich` starts the Tier D background enrichment
job. Every tool has a minimum key role: read-only keys reach the `read` tools, `ingest` adds
record/build/enrich, `write` adds corrections.

| Tool | Input (required → optional) | Output | Min role |
|---|---|---|---|
| `cortex_recall` | `query` → `scope_ids[]`, `as_of`, `k`, `include_evidence`, `rerank` | Ranked beliefs + evidence, `standing`, `citations[]`, `why[]`, `abstained`, `reranked`, `rerankMs`, `instruction: false` | read |
| `cortex_record` | `content` → `scope_id`, `source_uri`, `source_class`, `valid_at`, `crypto_shred`, `media` | `evidence_id`, `sha256`, `recorded_by`, `integrity_level`, `media?`, `decisionScreening?` | ingest |
| `cortex_assert` | `operation`, `kind`, `claim_key`, `content`, `derived_from[]` → `quotes[]`, `entities[]`, `relations[]`, `valid_at`, `invalid_at`, `builder_model`, `builder_endpoint` | `belief_id`, `standing`, `integrity_level`, `rejected_reason?`, `decisionScreening?` | write |
| `cortex_forget` | `target`, `reason` → `scope_id` | `tombstone_seq`, `invalidated[]`, `survived[]` | write |
| `cortex_graph` | `seeds[]` → `depth`, `as_of`, `include_evidence` | Bipartite nodes/edges with per-edge `support`, `standing`, lineage | read |
| `cortex_work` | `operation` → `lease_ms`, `scope_id`, `payload` | `work_order_id`, `lease_expires_at`, claim/release result | write |
| `cortex_watch` | `scope_id` → `since_seq`, `filter` | Ordered change deltas (no content for forgotten items, only hashes) | write |
| `cortex_scopes` | `action` (`list` \| `get` \| `create`) → `scope_id`, `name`, `kind`, `policy` | Scope records with acceptance policy fields | read (list/get) |

### Graph-explorer and enrichment tools

| Tool | Input (required → optional) | Output | Min role |
|---|---|---|---|
| `cortex_graph_core` | — → `scope`, `limit` (120, max 500), `connectedOnly` (true) | `nodes[]` (degree, docFreq), `edges[]` (weighted), scope `stats` | read |
| `cortex_entity_lookup` | `query` → `scope`, `limit`, `neighborLimit`, `evidenceLimit` | Indexed exact-then-substring matches with neighbours and diverse evidence passages | read |
| `cortex_community_search` | `query` → `scope`, `limit` | Communities with `id`, `label`, `size`, `cohesion`, `entityNames`, `evidenceIds` | read |
| `cortex_graph_build` | — → `scope`, `max_entities`, `max_relations`, `min_cooccurrence` | Promoted entity/relation counts, idempotent | ingest |
| `cortex_enrich` | — → `scope`, `mode` (`full` \| `communities`), `concurrency` | `jobId`, `scopeId`, `mode`, `concurrency`, `status`, `alreadyRunning?` | ingest |

`cortex_graph_core` is what the canvas loads first: the highest-degree connected
entities and every edge between them, so the first paint shows structure rather than
disconnected dots. Expand on click with `cortex_entity_lookup` (or the HTTP
`/v1/graph/neighborhood`) instead of asking for the whole graph. `cortex_graph_build`
promotes all clean Auto-KG entities and co-occurrence relations unless you pass explicit
caps; completed ingest and GitHub sync jobs call the same promotion incrementally.

`cortex_enrich` starts the parallel three-phase LLM enrichment (extraction → alias
resolution → community summaries) after writes have committed and returns the same body
as `POST /v1/enrich`: a job id, not the finished graph. It needs `CORTEX_INGEST_MODEL`
(endpoint inherited from the shared `CORTEX_LLM_*` pair), honours
`CORTEX_INGEST_CONCURRENCY` unless `concurrency` is passed, and is idempotent — a second
call while a job runs returns `alreadyRunning: true`. Poll
`GET /v1/enrich/status?jobId=` for `phase`, `processedChunks`, `skippedChunks`,
`failedChunks`, token counts and live `counts`.

Every tool declares an `outputSchema` and returns `structuredContent`, so clients with
typed tool results can validate instead of regexing prose. Text content is still returned
for clients that only render text.

## Optional model fields (rerank, media, decisions)

Three additive fields let a client use the Tier 3–4 stack without changing its tools:

```jsonc
// cortex_recall — rerank the fused head (on by default when a reranker resolves)
{ "query": "which auth flow did we approve?", "scope_ids": ["team_design"], "rerank": true }
// → structuredContent.stats.reranked = true, stats.rerankMs = 84
//   Pass rerank: false to opt out; a down remote reranker falls back to the CPU reranker.

// cortex_record — attach a screenshot, diagram or PDF page render as first-class Evidence
{ "content": "Whiteboard from the SSO review",
  "media": { "mimeType": "image/png", "dataBase64": "iVBOR…", "caption": "SAML vs OIDC" } }
// → media { mimeType, sha256, width?, height?, page? } on the evidence record;
//   the blob is hashed into contentSha256 and shredded with the record's key.

// cortex_record / cortex_assert — a Tier 3 decision gate may demote the record
// → decisionScreening { model, injectionProbability, quarantined: true }
```

`decisionScreening` is **demotion metadata, not a standing**. A quarantined record keeps
one of the six standings and its `integrityLevel` is lowered (equal-or-down), which blocks
promotion without inventing a seventh state. `quarantined: true` means: show the citation
chip as untrusted and route it through `/ui` curator review. `reranked`/`rerankMs` say what
the optional rerank cost, so a caller with a hard latency budget can pass `rerank: false`.

Curator-only reads live behind separate endpoints (`GET /v1/curator/pending`,
`POST /v1/approve`, and the `/ui` workbench), never behind an agent `cortex_*` tool.

## Credential contract

| Variable | Used by | Notes |
|---|---|---|
| `CORTEX_URL` | HTTP MCP, SDK, CLI | Default `http://127.0.0.1:8787` |
| `CORTEX_API_KEY` | HTTP MCP, hub mode | Omit for a local private instance |
| `CORTEX_SCOPE` | All | Write scope for this connection |
| `CORTEX_PRINCIPAL_KEY` | Signed writes | Path to an Ed25519 principal key file |
| `CORTEX_STATE_DIR` | CLI + adapters | Local state (watches, cursors), default `~/.cortex` |

### Scoped key on the wire

The HTTP transport carries the key in a header, never in a tool argument:

```json
{
  "mcpServers": {
    "cortex": {
      "type": "http",
      "url": "https://brain.example.org/mcp",
      "headers": { "X-API-Key": "${CORTEX_API_KEY}" }
    }
  }
}
```

`Authorization: Bearer <key>` is equally accepted. Pick the lowest role the connection
needs: `cortex_ro_` for retrieval-only agents, `cortex_in_` for pipelines that record or
build the graph, `cortex_rw_` for correction loops, `cortex_ad_` only for the operator
console that mints keys. A read-only key calling `cortex_record` gets `403
insufficient_role`, not a silent no-op. stdio takes the same secret as `CORTEX_API_KEY`.

## Pi SDK

`~/.pi/agent/mcp.json` or `.pi/mcp.json`:

```json
{
  "mcpServers": {
    "cortex": {
      "url": "http://127.0.0.1:8787/mcp",
      "exposure": "direct",
      "description": "Institutional memory (Cortex v2)"
    }
  }
}
```

Or install the native extension instead: `pi install npm:@mocaos/cortex-pi`. Set
`"exposure": "direct"` when you want the Cortex tools declared on the provider tool list;
the default `codemode` exposure groups them behind Pi's code-mode extension. See
`/pi/SKILL.md`.

## Hermes

`~/.hermes/config.yaml`:

```yaml
mcp_servers:
  cortex:
    command: npx
    args: ["-y", "@mocaos/cortex-mcp"]
    env:
      CORTEX_URL: "http://127.0.0.1:8787"
      CORTEX_SCOPE: "private"
```

The toolset appears as `mcp-cortex`. Hermes also has a native memory provider; use both
only if you want ambient prefetch *and* explicit tools. See `/hermes/SKILL.md`.

## OpenClaw

```bash
openclaw mcp add cortex --command npx --arg -y --arg @mocaos/cortex-mcp \
  --env CORTEX_URL=http://127.0.0.1:8787 --env CORTEX_SCOPE=private
openclaw mcp set cortex-hub '{"url":"https://cortex.example.com/mcp","transport":"streamable-http","headers":{"X-API-Key":"${CORTEX_API_KEY}"}}'
openclaw mcp doctor cortex --probe
```

Stored under `mcp.servers.<name>`; per-server `toolFilter`, timeouts, and `auth: "oauth"`
are supported. See `/openclaw/SKILL.md`.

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
        "command": ["npx", "-y", "@mocaos/cortex-mcp"],
        "environment": {
          "CORTEX_URL": "{env:CORTEX_URL}",
          "CORTEX_SCOPE": "{env:CORTEX_SCOPE}"
        },
        "codemode": false
      }
    }
  }
}
```

`{env:NAME}` is the only substitution syntax — `$NAME` is literal. `codemode` defaults
to true; set it false if Cortex's tools must appear directly. See `/opencode/SKILL.md`.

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
      "args": ["-y", "@mocaos/cortex-mcp"],
      "env": { "CORTEX_URL": "${CORTEX_URL}", "CORTEX_SCOPE": "${CORTEX_SCOPE}" }
    }
  }
}
```

A `url` entry **must** carry `"type": "http"`; without it Claude Code reads the entry as
stdio and silently skips it. See `/claude-code/SKILL.md`.

## Other MCP clients

Any client that speaks stdio works with the same block:

```json
{
  "mcpServers": {
    "cortex": {
      "command": "npx",
      "args": ["-y", "@mocaos/cortex-mcp"],
      "env": { "CORTEX_URL": "http://127.0.0.1:8787", "CORTEX_SCOPE": "private" }
    }
  }
}
```

VS Code uses `"servers"` instead of `"mcpServers"`.

## Prompt pattern that works

Once connected, phrase work as institutional operations rather than chat:

- "Record this incident summary in the `team_platform` scope with the Grafana link as source."
- "What do we know about the annual-first pricing decision, and who corroborated it?"
- "Assert that the migration is complete, citing the two evidence ids you just recorded."
- "Forget the old retry-policy claim and tell me which derived summaries were rebuilt."
- "Show the lineage for `pricing.page.layout` — I want the evidence, not the summary."

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `ECONNREFUSED 127.0.0.1:8787` | Local server not running | `npx @mocaos/cortex serve` or use stdio |
| `401` on a hub URL | Missing/expired API key | Re-issue a scoped key, see `/auth/SKILL.md` |
| `403 insufficient_role` on a write tool | Connection uses a `cortex_ro_` key | Mint an `ingest`/`write` key for that pipeline |
| `cortex_graph_core` returns nothing | Nothing promoted into the graph | `cortex_graph_build`, or finish an ingest/GitHub sync |
| `cortex_enrich` returns `llm_ingestion_not_configured` | No ingest role resolved | Set `CORTEX_INGEST_MODEL` and the shared `CORTEX_LLM_*` pair |
| Tools missing in Claude Code | `url` entry without `"type": "http"` | Add the type field |
| Tools missing in OpenCode | `codemode` left at default true | Set `codemode: false` |
| `scope_not_found` | `CORTEX_SCOPE` names a scope that does not exist | `cortex_scopes({ action: "list" })` |
| Recall always abstains | Writing to a different scope than reading | Align `CORTEX_SCOPE` on both connections |
| Typed client rejects a result | Client caches an older `outputSchema` | Restart the client to refresh `ttlMs` metadata |
