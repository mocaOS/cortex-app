# `@mocaos/cortex-claude-code`

Cortex v2 institutional memory for **Claude Code**: a typed `.mcp.json`, a safe
project merge, three lifecycle hooks (plus an opt-in `Stop` checkpoint) in
`.claude/settings.json`, and the exact `claude mcp add` / `npx skills add` lines.

Part of Cortex v2's five-harness flagship matrix (Pi, Hermes, OpenClaw, OpenCode,
Claude Code). Pure config generation — no network, no filesystem writes, no clock.

## The one rule that breaks an install

A `url` entry in `.mcp.json` **must** carry `"type": "http"` (the alias
`"streamable-http"` is also accepted). Without it Claude Code reads the entry as
stdio, skips it, and `/mcp` shows a server that never connects. Every builder
here emits the field, and `mergeClaudeMcpJson` repairs existing entries that
lost it.

`${VAR}` / `${VAR:-default}` expansion works in `command`, `args`, `env`, `url`
and `headers`. A literal `$VAR` does not, so secrets stay as
`${CORTEX_API_KEY}` placeholders in a committed file.

## Install

```ts
import {
  buildClaudeHooksSettings,
  buildClaudeInstallCommands,
  buildClaudeMcpJson,
  mergeClaudeMcpJson,
  serializeClaudeHooksSettings,
} from "@mocaos/cortex-claude-code";

// Project `.mcp.json` — remote hub + local stdio fallback, other servers kept.
const mcpJson = mergeClaudeMcpJson(existingMcpJsonText, buildClaudeMcpJson());
await Bun.write(".mcp.json", JSON.stringify(mcpJson, null, 2));

// `.claude/settings.json` hooks.
await Bun.write(
  ".claude/settings.json",
  serializeClaudeHooksSettings(buildClaudeHooksSettings()),
);

// Or print the CLI flow.
for (const command of buildClaudeInstallCommands({ scope: "project" }).commands) {
  console.log(command);
}
```

The generated `.mcp.json` slice:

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
      "env": {
        "CORTEX_URL": "${CORTEX_URL:-http://127.0.0.1:8787}",
        "CORTEX_API_KEY": "${CORTEX_API_KEY}",
        "CORTEX_SCOPE": "private"
      }
    }
  }
}
```

Commit `.mcp.json` for team-wide project scope; Claude Code asks for one-time
approval and shows `⏸ Pending approval` until you accept. `claude mcp list`
shows the live status.

## Hooks

`buildClaudeHooksSettings()` writes the `.claude/settings.json` `hooks` block.
Each event maps to matcher groups of `{ type: "command", command, timeout }`
commands, and `timeout` is in seconds.

| Event | What Cortex does | Budget |
|---|---|---|
| `SessionStart` | Cache-stable brief: a **fixed** query and token budget, only `fencedContext` printed, no counts or timestamps, so the provider prompt cache stays warm. | 20 s |
| `UserPromptSubmit` | Fast fenced `cortex recall --json` for the submitted prompt (extracted from hook stdin with a portable `node`/`bun` one-liner), skipped when the prompt is empty. | 10 s |
| `PreCompact` | Durable signed checkpoint: the transcript file is written through `cortex record` (Ed25519-signed by the local principal), keyed by transcript digest so retries deduplicate. | 120 s |
| `Stop` (opt-in) | Bounded, refs-only session checkpoint: records `{ session_id, transcript_path, transcript_sha256 }` through `cortex record` in the configured scope. Enable with `stopCheckpoint: true` or `include: ["Stop"]`. | 30 s |

`PreCompact` **fails closed**: if the transcript is missing or the record fails,
the hook exits 2, which blocks compaction in Claude Code. A lossy rewrite never
silently drops evidence. Recall hooks and the opt-in `Stop` hook **fail open**:
when `cortex` or the daemon is offline they exit 0 with no output, so a turn or
stop never stalls.

Notes:

- SessionStart matcher defaults to `startup|resume|clear|compact`.
- PreCompact matcher defaults to `manual|auto`; pass
  `checkpointSourceClass` to label the evidence for a team.
- `include: ["PreCompact"]` emits just one hook; `include: ["Stop"]` or
  `stopCheckpoint: true` opts in to the Stop session checkpoint.
- Commands are plain `cortex` CLI calls; `cortex` must be on `PATH` (or pass
  `command`). JSON extraction and the transcript SHA-256 digest use portable
  `node` (falling back to `bun`) one-liners — no external `jq` or `sha256sum`
  binary is required.
- The Stop checkpoint is refs-only (no transcript text) and bounded by
  `stopCheckpointMaxChars` (default 1024), and only writes in the configured
  scope.
- Hooks never rewrite `MEMORY.md` or any other file — the MemoryTrap lesson.

## Install commands

`buildClaudeInstallCommands()` returns literal, copy-pasteable lines:

```bash
claude mcp add --transport http cortex http://127.0.0.1:8787/mcp \
  --header 'X-API-Key: ${CORTEX_API_KEY}'
claude mcp add cortex-local \
  --env CORTEX_URL=http://127.0.0.1:8787 \
  --env CORTEX_SCOPE=private \
  --env 'CORTEX_API_KEY=${CORTEX_API_KEY}' \
  -- npx -y @mocaos/cortex-mcp
claude mcp list
npx skills add https://cortexskills.org/cortex -a claude-code
npx skills add https://cortexskills.org/mcp -a claude-code
```

The header and key env value are single-quoted so the shell does **not** expand
`${CORTEX_API_KEY}`; Claude Code expands it at connect time from the environment.
Pass `scope: "project" | "user"` to add `--scope`, `global: true` for
`~/.claude/skills`, and a literal `apiKey` when the key is not in the
environment.

## Scope and files

- `.mcp.json` (project, committed) or `~/.claude.json` (local/user).
- `.claude/settings.json` for hooks; `enableAllProjectMcpServers`,
  `enabledMcpjsonServers`, `disabledMcpjsonServers` control approval.
- `.claude/skills/` (project) or `~/.claude/skills/` (personal).

Per-server `timeout` is in milliseconds; MCP tool calls over two minutes are
auto-backgrounded, which is why `cortex_forget` on a large scope deserves a high
timeout. Tool search is on by default — Cortex tools appear after a search,
which is expected, not a failed connection.

## Tests

```bash
bun test packages/adapters/claude-code/test
npx tsc --noEmit -p packages/adapters/claude-code/tsconfig.json
```

Hermetic `bun test` coverage: mandatory `type: "http"` on every URL entry,
`${VAR}` / `${VAR:-default}` expansion (and no bare `$VAR`), safe `.mcp.json`
merge that preserves other servers and repairs untyped URL entries, hooks JSON
schema validity plus POSIX-shell syntax of every command, fail-closed PreCompact
semantics, and exact install command strings.

## Licence

Apache-2.0.
