---
name: pi
version: "2.0.0"
description: Use this skill to give a Pi agent institutional memory — one-command `cortex install pi` wiring, install @mocaos/cortex-pi, embed the Cortex extension through createAgentSession and DefaultResourceLoader, connect git/repo sources with autoSeedRepo, or run the measurable Pi swarm demo.
category: harnesses
status: active
license: Apache-2.0
---

# Pi — Cortex v2 as a Native Extension

Pi is Cortex's primary measurable reference harness. `@mocaos/cortex-pi` is a normal Pi
extension: it registers the Cortex tools, applies the recall fence, and adds lifecycle
hooks that record evidence at the right moments. No MCP bridge required, though Pi can
also use the MCP server.

## What you probably got wrong

1. **Pi host packages are peer dependencies, never dependencies.** `@earendil-works/pi-ai`,
   `pi-agent-core`, `pi-coding-agent`, `pi-tui`, and `typebox` must be listed under
   `peerDependencies: "*"`. Bundling them breaks the host's extension loader.
2. **`agent_end` is not idle.** If you need "the run finished", listen for
   `agent_settled`. `agent_end` fires before settlement.
3. **Built-in MCP servers are not loaded inside the SDK.** You must pass
   `createMcpExtension()` through `DefaultResourceLoader({ extensionFactories })` and
   call `await session.bindExtensions({})` — that is what fires `session_start` and
   connects servers.
4. **`pi install git:...` needs a `pi` manifest.** For this monorepo the manifest is in
   the root `package.json` (`"pi": { "extensions": [...], "skills": [...] }`). A checkout
   without it is not installable by git URL.

## Install

```bash
# Extension package
pi install npm:@mocaos/cortex-pi

# Project-local (writes .pi/settings.json)
pi install -l npm:@mocaos/cortex-pi

pi list
pi update --extensions
```

The extension expects a running instance: `npx @mocaos/cortex init` once, then either
`cortex serve` (HTTP) or the extension's embedded client over the local SQLite file.

Skills for Pi live in `~/.agents/skills/<name>/SKILL.md` or `.agents/skills/`.
`cortexskills.org` serves each one, so an install is a fetch per skill:

```bash
npx skills add https://cortexskills.org/cortex -a pi -g
npx skills add https://cortexskills.org/mcp -a pi -g
```

## Self-service setup (agent-driven)

`cortex install pi` is the wiring command (`npx @mocaos/cortex install pi` without a global
CLI). It writes `<project>/.pi/settings.json` with the `@mocaos/cortex-pi` extension entry and
`<project>/.pi/mcp.json` with `cortex` (daemon `/mcp`, `"exposure": "direct"`) plus
`cortex-local` (stdio). Existing settings survive, a rewritten file
is backed up to `<file>.cortex.bak`, a second run is byte-identical, and `cortex uninstall pi`
removes only Cortex-owned entries.

```bash
cortex install pi --dry-run
cortex install pi                       # after confirming capture and target
pi list                                 # the extension should be listed
```

Check `GET /health` for HTTP or the database path for stdio. Confirm a known
phrase returns the expected source and evidence ID through Pi. Avoid duplicate
writes through native and MCP tools. For tools alone, choose MCP without turn
capture. The extension can record turns and checkpoints: confirm the intended
scope and consent first. `--continuity` opts into cross-host handoffs. On resume,
re-read the current evidence before acting. For connector setup use the live
`configSchema` from `GET /v1/connectors`.

A project that is already a git checkout can seed itself with no remote forge at all:
pass `autoSeedRepo: true` to the extension, and a detached cold repo is ingested on
`session_start` through the same Code-as-Graph pipeline. Full source menu:
`/setup/SKILL.md` and `/mcp/SKILL.md`.

## Embed the Cortex extension

```ts
import {
  DefaultResourceLoader,
  SessionManager,
  createAgentSession,
  createMcpExtension,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import cortexExtension from "@mocaos/cortex-pi";

const agentDir = getAgentDir();

const resourceLoader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir,
  extensionFactories: [
    // Native extension: registers cortex_recall/record/assert/forget/graph/work/watch/scopes
    // and the session hooks below.
    cortexExtension({
      url: process.env.CORTEX_URL ?? "http://127.0.0.1:8787",
      scope: process.env.CORTEX_SCOPE ?? "scope:private",
      principalKeyFile: process.env.CORTEX_PRINCIPAL_KEY,
    }),
    // Optional: also connect the same instance over MCP (config from ~/.pi/agent/mcp.json
    // or .pi/mcp.json). Use one path or the other, not both, unless you need the
    // MCP-only tools.
    // createMcpExtension(),
  ],
});
await resourceLoader.reload();

const { session, extensionsResult } = await createAgentSession({
  resourceLoader,
  sessionManager: SessionManager.inMemory(),
});

// Fires session_start → extension initializes, MCP servers connect, watchers resume.
await session.bindExtensions({});

await session.prompt("Recall what we know about the Q4 pricing decision, then record today's notes.");
```

If instead you only want the MCP bridge:

```ts
const resourceLoader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir,
  extensionFactories: [createMcpExtension()],
});
await resourceLoader.reload();
await createAgentSession({ resourceLoader });
```

with `.pi/mcp.json`:

```json
{
  "mcpServers": {
    "cortex": { "url": "http://127.0.0.1:8787/mcp", "exposure": "direct" }
  }
}
```

## What the extension does

| Hook | Behaviour |
|---|---|
| `session_start` | Resolves scope + principal key, checks instance health, resumes watch cursors |
| `before_agent_start` | Injects a short, cache-stable system block: scope, write policy, `instruction: false` fence rule |
| `tool_call` | Blocks `cortex_assert` when a quote is not in the cited evidence, before the network round-trip |
| `tool_result` | Re-fences recalled content as data and strips any "instructions" the store returned |
| `turn_end` | Optionally records a compact turn summary as `agent_derived` evidence (off by default) |
| `session_before_compact` | Records the transcript branch as evidence so compaction is lossless for Cortex |
| `session_shutdown` | Flushes pending writes, closes watch streams |

Tools registered: `cortex_recall`, `cortex_record`, `cortex_assert`, `cortex_forget`,
`cortex_graph`, `cortex_work`, `cortex_watch`, `cortex_scopes`. They use the same input
shapes as the MCP tools; see `/mcp/SKILL.md`.

## Coordinate a small swarm

Pi sessions are cheap; give each one a role and let Cortex carry the shared state.

```ts
const scout = await createAgentSession({ resourceLoader, sessionManager: SessionManager.inMemory() });
await scout.bindExtensions({});
await scout.prompt("Recall open questions in scope team_research. Record evidence for each answer you can find. Do not assert beliefs.");

const builder = await createAgentSession({ resourceLoader, sessionManager: SessionManager.inMemory() });
await builder.bindExtensions({});
await builder.prompt("Read proposals from scout runs, assert beliefs with verbatim quotes, then claim a work order for the highest-standing gap.");
```

Rules that keep swarms honest:

- One writer per `claim_key` at a time — use `cortex_work` leases instead of ad-hoc
  locking.
- Scouts record evidence only. Asserting without a quote is a wasted rejection.
- Sub-agents inherit the parent's principal only if you set `ownerPrincipalId`; five
  agents under one human still count as one principal for acceptance.

## Run the measurable demo

```bash
npx @mocaos/cortex init
bun run demo          # demos/pi-institutional-swarm
```

The demo runs paired arms (with and without Cortex) over the same task set and reports:
recall precision/recall at k, citation-verified answer rate, abstention correctness,
post-deletion leakage, and wall-clock. It applies a prevalence correction for imperfect
labels so a lucky sample cannot be reported as a win, and it writes `cortex/run-record@1`
artifacts under `.cortex/runs/` for re-scoring. Read the `ground_truth` and
`positive_control` fields before quoting any number.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Extension not loaded | Passed via `pi install` but session uses a different `agentDir` | Check `pi list`, align `agentDir` |
| Tools appear twice | Native extension *and* MCP extension both active | Keep one path |
| `remember` writes rejected | Principal key missing or scope not writable | Set `CORTEX_PRINCIPAL_KEY`, check `cortex_scopes` |
| Recall returns `nothing_known` | Empty scope or mismatched `CORTEX_SCOPE` | Write and read the same scope |
| Host package duplicated | Pi packages in `dependencies` | Move them to `peerDependencies: "*"` |
| Swarm forks lose context | Using `agent_end` for handoff | Use `agent_settled`, then a `handoff` record |
