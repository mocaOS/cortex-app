---
name: claude-code
version: "2.0.0"
description: Use this skill to connect Claude Code to Cortex v2 — one-command `cortex install claude-code` wiring, .mcp.json entries with the mandatory type http field, claude mcp add/remove flows, scopes and approvals, timeouts, git/connector sources and skill installation.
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
        "CORTEX_DB": "${CORTEX_DB}",
        "CORTEX_SCOPE": "${CORTEX_SCOPE:-scope:private}"
      }
    }
  }
}
```

Choose the entry matching the actual target. For local stdio set `CORTEX_DB`
to the absolute database path; use the HTTP entry for a daemon. Keep secrets
in the environment, never in the file.

## CLI flows

```bash
# Streamable HTTP
claude mcp add --transport http cortex http://127.0.0.1:8787/mcp \
  --header "X-API-Key: ${CORTEX_API_KEY}"

# Project scope (writes .mcp.json)
claude mcp add --scope project --transport http cortex http://127.0.0.1:8787/mcp

# Embedded stdio (choose this instead of HTTP for the default local database)
claude mcp add cortex \
  --env CORTEX_DB="$HOME/.cortex/cortex.db" \
  --env CORTEX_SCOPE=scope:private \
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

## Self-service setup (agent-driven)

For tool access alone, use one manual MCP entry above. The full installer adds
both HTTP and stdio entries to `<project>/.mcp.json` and user-wide hooks to
`~/.claude/settings.json`. Review the target and obtain consent for capture:
`SessionStart` and `UserPromptSubmit` recall context; **`PreCompact` records the
transcript**. The optional `--stop-checkpoint` adds a references-only `Stop`
hook; it does not replace `PreCompact`. `cortex uninstall claude-code` removes
Cortex-owned wiring.

```bash
cortex install claude-code --dry-run
cortex install claude-code                   # only for the intended target and hooks
claude mcp list                              # approve the project server once
```

Verify from the host: use one advertised recall tool with a known phrase and
scope. Check the returned evidence ID and source. If the hook and tool disagree,
compare the CLI's local target with the MCP connection before writing. For a
requested connector, check `GET /v1/connectors` and follow `/setup/SKILL.md`.

## Install the skills

```bash
# Project skills → .claude/skills/
npx skills add https://cortexskills.org/cortex -a claude-code
npx skills add https://cortexskills.org/mcp -a claude-code

# Personal skills → ~/.claude/skills/
npx skills add https://cortexskills.org/cortex -a claude-code -g
npx skills add https://cortexskills.org/mcp -a claude-code -g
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

`npx skills add https://cortexskills.org/cortex -a claude-code` fetches the skill (with
`npx @mocaos/cortex install claude-code` for the MCP server and hooks);
`claude mcp add --transport http cortex http://127.0.0.1:8787/mcp
--header "X-API-Key: ${CORTEX_API_KEY}"` is the verified manual one-command MCP install.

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
