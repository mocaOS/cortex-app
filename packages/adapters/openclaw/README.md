# Cortex for OpenClaw — `@mocaos/cortex-openclaw`

OpenClaw has no native memory-provider plugin, so Cortex ships the OpenClaw-native
shape instead: **a skill + an MCP server in the `mcp.servers` registry + a cron
heartbeat**. This package generates every piece as data and as exact
copy-pasteable `openclaw` commands — no network, no filesystem writes.

- One skill that teaches the agent to record evidence before asserting.
- One MCP server (`cortex`) over Streamable HTTP, plus a local `cortex-local`
  stdio twin so the agent works offline.
- `skills.entries.cortex.env` with `CORTEX_*` variables.
- Two isolated automations: `cortex-memory-hygiene` (watch → record deltas) and
  `cortex-builder-worker` (claim one compile work order → submit operation-JSON).

## 1-minute setup

```bash
# 1. Skill (per-agent workspace; add --global for every local agent)
openclaw skills install ./apps/skills-portal/public/openclaw --as cortex

# 2. Remote hub (recommended) — saves under mcp.servers.cortex
openclaw mcp set cortex '{"transport":"streamable-http","url":"http://127.0.0.1:8787/mcp","headers":{"X-API-Key":"${CORTEX_API_KEY}"},"requestTimeoutMs":60000,"connectionTimeoutMs":15000}'

# 2b. Or local stdio — saves under mcp.servers.cortex
openclaw mcp add cortex --command npx --arg -y --arg @mocaos/cortex-mcp \
  --env CORTEX_URL=http://127.0.0.1:8787 \
  --env 'CORTEX_API_KEY=${CORTEX_API_KEY}' \
  --env CORTEX_SCOPE=private

# 3. Prove the saved server starts and lists tools
openclaw mcp doctor cortex --probe

# 4. Cron heartbeat (see below)
openclaw automations create '*/30 * * * *' '<hygiene prompt>' \
  --name cortex-memory-hygiene --session isolated --no-deliver --timeout-seconds 300
```

Generate the same strings instead of copying them:

```ts
import { buildOpenClawInstallCommands } from "@mocaos/cortex-openclaw";

const commands = buildOpenClawInstallCommands({
  baseUrl: "http://127.0.0.1:8787",
  scopeId: "private",
  readScopes: ["team_pricing"],
  agent: "ops",
  stateDir: "/home/you/.openclaw/state/cortex",
  memoryDir: "/home/you/.openclaw/workspace/memory",
});

for (const line of commands.sequence) console.log(line);
// commands.installSkill / .addStdio / .setHttp / .doctor / .automations
```

## `openclaw.json` patch

OpenClaw reads `~/.openclaw/openclaw.json`. Merge the generated patches rather
than overwriting it — `mergeOpenClawConfig` keeps providers, agents, channels,
other MCP servers and other skills intact, replaces arrays, and rejects
`__proto__`/`constructor`/`prototype`.

```ts
import {
  buildOpenClawMcpConfig,
  buildOpenClawSkillEnv,
  mergeOpenClawConfig,
  serializeOpenClawConfig,
} from "@mocaos/cortex-openclaw";

const patch = mergeOpenClawConfig(
  buildOpenClawMcpConfig({ transport: "both" }), // cortex + cortex-local
  buildOpenClawSkillEnv({
    scopeId: "private",
    readScopes: ["team_pricing"],
    stateDir: "/home/you/.openclaw/state/cortex",
    memoryDir: "/home/you/.openclaw/workspace/memory",
  }),
);

const merged = mergeOpenClawConfig(await Bun.file(path).text(), patch);
await Bun.write(path, JSON.stringify(merged, null, 2));
// or: serializeOpenClawConfig(existingText, patch)
```

`skills.entries.cortex.env` is injected into the **host** agent run only. A
sandboxed agent needs the same `CORTEX_*` variables in its sandbox environment.

## Two transports, one registry

| Shape | Config | When |
|---|---|---|
| Remote hub | `{ "transport": "streamable-http", "url": "…/mcp", "headers": { "X-API-Key": "${CORTEX_API_KEY}" } }` | Shared team/org memory |
| Local stdio | `{ "command": "npx", "args": ["-y", "@mocaos/cortex-mcp"], "env": { … } }` | No server, or offline |

A stdio entry deliberately omits `transport` — that is OpenClaw's default.
`${CORTEX_API_KEY}` stays a placeholder so the key is never written literally;
`openclaw mcp doctor cortex --probe` reports literal sensitive env/header values.

## Read-only agents

`readOnly: true` adds `toolFilter.exclude: ["cortex_forget"]`, and the install
commands include `openclaw mcp tools cortex --exclude cortex_forget`. Any
explicit filter is validated against the eight real tools (`cortex_assert`,
`cortex_forget`, `cortex_graph`, `cortex_recall`, `cortex_record`,
`cortex_scopes`, `cortex_watch`, `cortex_work`) so a typo fails loudly.

## The heartbeat that earns its keep

`buildOpenClawCronSchedule()` returns two `openclaw automations` definitions
(`session: "isolated"`, `delivery: "none"`). Both prompts are conditional:

- **`cortex-memory-hygiene`** (`*/30 * * * *`) calls `cortex_watch` from the
  saved cursor, records deltas as `agent_derived` evidence, and answers exactly
  `NO_REPLY` when nothing changed.
- **`cortex-builder-worker`** (`0 * * * *`) lists one open `compile` work order,
  claims it with a short lease, reads only its `cites`, and submits
  operation-JSON through `cortex_work`. No open work → `NO_REPLY`.

A heartbeat that records "woke up" every five minutes is noise; an
unconditional assertion from its own summary is worse.

## API

| Export | Returns |
|---|---|
| `buildOpenClawMcpEntry(options)` | one `mcp.servers` entry (`transport: "http" \| "stdio"`) |
| `buildOpenClawMcpConfig(options)` | `{ mcp: { servers } }` patch (default both) |
| `buildOpenClawSkillEnv(options)` | `{ skills: { entries: { cortex: { enabled, env } } } }` |
| `mergeOpenClawConfig(existing, patch)` | new config object; inputs untouched |
| `buildOpenClawCronSchedule(options)` | two validated `openclaw automations` jobs |
| `buildOpenClawInstallCommands(options)` | exact commands + ordered `sequence` |
| `serializeOpenClawConfig` / `serializeOpenClawMcpConfig` | deterministic JSON |
| `validateCron(expr)` / `shellQuote(value)` | validated cron / POSIX-safe argv |

Defaults: base URL `http://127.0.0.1:8787`, write scope `private`, request
timeout `60000 ms`, connection timeout `15000 ms`, cron timeout `300 s`.
`stateDir` and `memoryDir` must be absolute — OpenClaw does not expand `~` in
env values.

## Verify

```bash
bun test packages/adapters/openclaw/test
npx tsc --noEmit -p packages/adapters/openclaw/tsconfig.json
```

License: Apache-2.0.
