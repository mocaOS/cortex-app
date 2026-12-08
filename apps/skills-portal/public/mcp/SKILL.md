---
name: mcp
version: "2.0.0"
description: Use this skill when connecting any MCP client to Cortex v2 — protocol 2026-07-28 over Streamable HTTP or stdio, the eight-tool surface, and exact verified configs for Pi, Hermes, OpenClaw, OpenCode, and Claude Code.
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
4. **Cortex tools are pinned to a scope per connection.** A server with
   `CORTEX_SCOPE=team_platform` cannot read your private scope, and the model cannot
   widen it by passing a different scope id unless the key allows it.
5. **`cortex_recall` can abstain.** `{"abstained": true, "reason": "nothing_known"}` is a
   correct answer. Do not loop the same query hoping for a different result.

## The eight tools

| Tool | Input (required → optional) | Output |
|---|---|---|
| `cortex_recall` | `query` → `scope_ids[]`, `as_of`, `k`, `include_evidence` | Ranked beliefs + evidence, `standing`, `citations[]`, `why[]`, `abstained`, `instruction: false` |
| `cortex_record` | `content` → `scope_id`, `source_uri`, `source_class`, `valid_at`, `crypto_shred` | `evidence_id`, `sha256`, `recorded_by`, `integrity_level` |
| `cortex_assert` | `operation`, `kind`, `claim_key`, `content`, `derived_from[]` → `quotes[]`, `entities[]`, `relations[]`, `valid_at`, `invalid_at`, `builder_model`, `builder_endpoint` | `belief_id`, `standing`, `integrity_level`, `rejected_reason?` |
| `cortex_forget` | `target`, `reason` → `scope_id` | `tombstone_seq`, `invalidated[]`, `survived[]` |
| `cortex_graph` | `seeds[]` → `depth`, `as_of`, `include_evidence` | Bipartite nodes/edges with per-edge `support`, `standing`, lineage |
| `cortex_work` | `operation` → `lease_ms`, `scope_id`, `payload` | `work_order_id`, `lease_expires_at`, claim/release result |
| `cortex_watch` | `scope_id` → `since_seq`, `filter` | Ordered change deltas (no content for forgotten items, only hashes) |
| `cortex_scopes` | `action` (`list` \| `get` \| `create`) → `scope_id`, `name`, `kind`, `policy` | Scope records with acceptance policy fields |

Every tool declares an `outputSchema` and returns `structuredContent`, so clients with
typed tool results can validate instead of regexing prose. Text content is still returned
for clients that only render text.

## Credential contract

| Variable | Used by | Notes |
|---|---|---|
| `CORTEX_URL` | HTTP MCP, SDK, CLI | Default `http://127.0.0.1:8787` |
| `CORTEX_API_KEY` | HTTP MCP, hub mode | Omit for a local private instance |
| `CORTEX_SCOPE` | All | Write scope for this connection |
| `CORTEX_PRINCIPAL_KEY` | Signed writes | Path to an Ed25519 principal key file |
| `CORTEX_STATE_DIR` | CLI + adapters | Local state (watches, cursors), default `~/.cortex` |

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
`"exposure": "direct"` when you want the eight tools declared on the provider tool list;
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
| Tools missing in Claude Code | `url` entry without `"type": "http"` | Add the type field |
| Tools missing in OpenCode | `codemode` left at default true | Set `codemode: false` |
| `scope_not_found` | `CORTEX_SCOPE` names a scope that does not exist | `cortex_scopes({ action: "list" })` |
| Recall always abstains | Writing to a different scope than reading | Align `CORTEX_SCOPE` on both connections |
| Typed client rejects a result | Client caches an older `outputSchema` | Restart the client to refresh `ttlMs` metadata |
