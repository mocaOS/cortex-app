---
name: claude-code
version: "2.0.0"
description: Use this skill to connect Claude Code to Cortex v2 — .mcp.json entries with the mandatory type http field, claude mcp add/remove flows, scopes and approvals, timeouts, and skill installation.
category: harnesses
status: active
license: Apache-2.0
---

# Claude Code — Cortex v2 Setup

Claude Code reads MCP servers from three scopes and skills from three directories. Both
paths are simple; both have one rule that silently breaks if you skip it.

## What you probably got wrong

1. **A `url` entry without `"type": "http"` is read as stdio and skipped.** This is the
   single most common Cortex-on-Claude-Code failure. Always include the type field (the
   alias `streamable-http` is also accepted).
2. **`.mcp.json` is a project file and needs one-time approval.** `claude mcp list` shows
   `⏸ Pending approval` until you approve it; `⊘ Disabled for this project` means a
   `disabledMcpjsonServers` entry or a declined prompt.
3. **`${VAR}` expansion is supported in `command`, `args`, `env`, `url`, and `headers`;
   a literal `$VAR` is not.** Use `${CORTEX_API_KEY}` or `${CORTEX_API_KEY:-default}`.
4. **Scopes are not permissions.** `local` (default, `~/.claude.json`, per project),
   `project` (`.mcp.json`, committed), and `user` (all projects) decide *where the config
   lives*, not what the key may do. Scope the Cortex key itself (see `/auth/SKILL.md`).
5. **Tool search is on by default.** Cortex tools may not be visible until Claude searches
   for them. That is expected; it is not a failed connection.

## Project config — `.mcp.json`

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
        "CORTEX_SCOPE": "${CORTEX_SCOPE:-private}"
      }
    }
  }
}
```

Commit `.mcp.json` when the whole team should share it; keep secrets in the environment,
never in the file.

## CLI flows

```bash
# Streamable HTTP
claude mcp add --transport http cortex http://127.0.0.1:8787/mcp \
  --header "X-API-Key: ${CORTEX_API_KEY}"

# Project scope (writes .mcp.json)
claude mcp add --scope project --transport http cortex http://127.0.0.1:8787/mcp

# stdio bridge
claude mcp add cortex \
  --env CORTEX_URL=http://127.0.0.1:8787 \
  --env CORTEX_SCOPE=private \
  -- npx -y @mocaos/cortex-mcp

# Import a JSON block into user scope
claude mcp add-json cortex '{"type":"http","url":"http://127.0.0.1:8787/mcp"}' --scope user

claude mcp list
claude mcp get cortex
claude mcp remove cortex
```

Approval controls live in settings: `enableAllProjectMcpServers`,
`enabledMcpjsonServers`, `disabledMcpjsonServers`.

Timeouts: per-server `timeout` (ms), `MCP_TOOL_TIMEOUT`, `MCP_TIMEOUT` for startup, and
`CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`. Calls over two minutes auto-background — useful for
deep graph traversals, confusing if you expect a blocking result.

## Install the skills

```bash
# Project skills → .claude/skills/
npx skills add mocaOS/cortex-skills --skill cortex --skill mcp -a claude-code

# Personal skills → ~/.claude/skills/
npx skills add mocaOS/cortex-skills --skill cortex --skill mcp -a claude-code -g
```

Claude Code walks parent directories to the repo root, so a project install covers
subdirectories. Plugin skills are namespaced (`/plugin-name:skill-name`); plain skill
directories are not.

### Adapter helpers — `@mocaos/cortex-claude-code`

Generate `.mcp.json`, the Claude Code hooks and the exact CLI lines instead of hand-editing:

```bash
npm i @mocaos/cortex-claude-code
```

```ts
import {
  buildClaudeMcpJson,
  mergeClaudeMcpJson,
  buildClaudeHooksSettings,
  buildClaudeInstallCommands,
} from "@mocaos/cortex-claude-code";

const mcpJson = buildClaudeMcpJson({ transport: "both" }); // URL entries always carry type: "http"
const merged = mergeClaudeMcpJson(existingMcpJson, mcpJson); // unrelated project servers survive

const settings = buildClaudeHooksSettings({
  recall: true,       // UserPromptSubmit → fenced `cortex recall --json`
  checkpoint: true,   // PreCompact → signed `cortex record` before compaction
});

const commands = buildClaudeInstallCommands({ baseUrl: "http://127.0.0.1:8787" });
console.log(commands); // claude mcp add --transport http, stdio install, npx skills add
```

`npx skills add mocaOS/cortex-skills --skill cortex --skill mcp -a claude-code` is the verified
one-command skill install; `claude mcp add --transport http cortex http://127.0.0.1:8787/mcp
--header "X-API-Key: ${CORTEX_API_KEY}"` is the verified one-command MCP install.

Skill frontmatter fields that matter for Cortex skills: `name`, `description`,
`when_to_use`, `disable-model-invocation`, `allowed-tools`, `disallowed-tools`, `model`,
`context: fork`.

Recommended: install at least `cortex` (verbs and standing) and `mcp` (tool surface).
Add `memory-hygiene` if this project keeps a local `MEMORY.md`.

## What good usage looks like

- "Recall what the team decided about the auth migration, with citations."
- "Record this test failure as evidence with the CI URL, then assert the root cause with a
  verbatim quote."
- "Forget the old endpoint claim and show me which summaries were rebuilt."
- "Show the lineage for that belief — I want the evidence chain, not the summary."

And when recall abstains:

> `nothing_known` — the scope has no grounded evidence for that question. Here is what
> would need to be recorded to answer it.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Server listed but tools never appear | `url` entry missing `"type": "http"` | Add the type field, restart |
| `⏸ Pending approval` | Project server not approved | Approve via the prompt or `enabledMcpjsonServers` |
| `⊘ Disabled for this project` | Listed in `disabledMcpjsonServers` | Remove it, restart |
| Tool call fails after 2 minutes | Auto-backgrounded | Poll the result, or raise `timeout` |
| `${CORTEX_API_KEY}` literal | Single quotes or wrong shell expansion | Use `${...}` inside the JSON, export the var |
| Tool search hides Cortex | Default behaviour | Search for the tool name, or disable tool search |
| 401 on a hub URL | Key absent or expired | Re-issue a scoped key, see `/auth/SKILL.md` |
