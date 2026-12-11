---
name: opencode
version: "2.0.0"
description: Use this skill to connect OpenCode V2 to Cortex — one-command `cortex install opencode` wiring, mcp.servers with {env:VAR} substitution, codemode false for direct tools, project and global skill installs, git/repo source seeding, and permission wiring.
category: harnesses
status: active
license: Apache-2.0
---

# OpenCode — Cortex v2 Setup (V2 config)

OpenCode V2 puts MCP servers under `mcp.servers`, not `mcp.<name>`. Older builds still
accept the V1 shape; pick one form per machine and do not mix them.

## What you probably got wrong

1. **`mcp.servers` is the V2 shape.** A config that nests server names directly under
   `mcp` is V1 and will not load on current builds.
2. **`{env:NAME}` is the only substitution.** `$NAME` stays a literal string, so a header
   of `"X-API-Key": "$CORTEX_API_KEY"` sends four characters and a dollar sign.
3. **`codemode` defaults to true.** Cortex's eight tools then live behind Code Mode
   grouping instead of appearing directly on the provider tool list. Set
   `"codemode": false` when you want direct tool names and direct permission rules.
4. **Tool names are normalized to `<server>_<tool>`.** A Cortex server registered as
   `cortex` exposes `cortex_cortex_recall`-style names via normalization of
   `cortex_recall`; write permission rules against the actual `<server>_*` prefix you
   see in `/mcp`, not the name you expected.
5. **Skills are discovered by path, not by frontmatter `name`.** The directory name is
   the skill id; treating `name` as the id gives you a phantom `/skill` command.

## Configure MCP

`opencode.json` (project) or `~/.config/opencode/opencode.json` (global):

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
        "codemode": false,
        "timeout": 60000
      },
      "cortex-local": {
        "type": "local",
        "command": ["npx", "-y", "@mocaos/cortex-mcp"],
        "environment": {
          "CORTEX_URL": "{env:CORTEX_URL}",
          "CORTEX_SCOPE": "{env:CORTEX_SCOPE}",
          "CORTEX_API_KEY": "{env:CORTEX_API_KEY}"
        },
        "codemode": false
      }
    }
  },
  "permissions": [
    { "action": "tool", "resource": "cortex_*", "effect": "allow" },
    { "action": "tool", "resource": "cortex_cortex_forget", "effect": "ask" }
  ]
}
```

Field notes: local servers take `command`, `cwd`, `environment`, `disabled`, `codemode`,
`timeout`, `protocol`, `pool`; remote servers take `url`, `headers`, `oauth`,
`disabled`, `codemode`, `timeout`, `protocol`, `pool`. `codemode: true` (the default)
groups tools as `tools.<server>.<tool>` inside Code Mode.

CLI equivalents:

```bash
opencode mcp add cortex --url http://127.0.0.1:8787/mcp \
  --header 'X-API-Key={env:CORTEX_API_KEY}'
opencode mcp add cortex-local --env CORTEX_SCOPE=private -- npx -y @mocaos/cortex-mcp
opencode mcp list
opencode mcp auth cortex
```

## Self-service setup (agent-driven)

`cortex install opencode` (`npx @mocaos/cortex install opencode` without a global CLI) writes `<project>/opencode.json` (or point `--project` elsewhere):
`mcp.servers.cortex` + `mcp.servers.cortex-local`, the `@mocaos/cortex-opencode` plugin entry,
and `.opencode/skills` in the skill sources. It deep-merges beside your providers and agents,
backs up a rewritten file to `<file>.cortex.bak`, stays byte-identical on re-run, and
`cortex uninstall opencode` removes only the Cortex-owned servers and plugin entry.

```bash
cortex install opencode                     # or --dry-run for the plan and key diff
cortex install opencode --cortex-url https://cortex.example.org --scope scope:team:platform
opencode mcp list                           # cortex + cortex-local should appear
```

**Probe before you ask:** `GET <baseUrl>/health` (daemon up? `capabilities.tier`? the three
lights — Tier A needs no key), `cortex_sources({ action: "catalog" })` or
`GET /v1/connectors` (installed connector plugins and their live `configSchema`), and
`cortex install all --dry-run` (which harnesses exist here). Then ask only for what cannot be
detected:

- A remote daemon: `baseUrl` + a scoped `X-API-Key`; loopback needs none.
- A tier upgrade above Tier A: OpenAI-compatible `baseUrl` + API key + model id per role.
- A git repository: vendor, optional self-hosted Instance URL (`http://` LAN or `https://`),
  repository URL — or browse their repos after a token — and a least-privilege PAT.
  `read_user` / *User: Read* is **never** required: GitHub `Contents: Read-only` +
  `Metadata: Read-only`, GitLab `read_api` + `read_repository` (or *Code: Download* +
  *Project: Read* + *Repository: Read*), Gitea `Repository: Read`.
- A connector: each `required: true` field from its `configSchema` (Paperless-ngx: instance URL
  + read-only API token, optional tag/correspondent/document-type/storage-path filters).

For a project that is already a git checkout, `createOpenCodeCortexPlugin({ autoSeedRepo: true })`
seeds the local repo on `session_start` — no remote forge and no token. The complete source
menu with every MCP action and HTTP route is in `/setup/SKILL.md` and `/mcp/SKILL.md`.

## Install the skills

```bash
# Project skills → .agents/skills/ (or .opencode/skills/)
npx skills add https://cortexskills.org/cortex -a opencode
npx skills add https://cortexskills.org/mcp -a opencode

# Global → ~/.config/opencode/skills/
npx skills add https://cortexskills.org/cortex -a opencode -g
npx skills add https://cortexskills.org/mcp -a opencode -g
```

Or copy a directory manually:

```bash
mkdir -p .opencode/skills/cortex
curl -fsSL https://cortexskills.org/cortex/SKILL.md -o .opencode/skills/cortex/SKILL.md
```

OpenCode reads `.opencode/skills/<id>/SKILL.md`, `.claude/skills`, `.agents/skills`, and
`~/.config/opencode/skills`. Extra sources go in `"skills": ["./dir", "~/dir", "https://…/index.json"]`.
The HTTP catalog shape is `index.json` plus `<base>/<name>/<file>`, which is exactly what
`cortexskills.org` serves.

### Adapter helpers — `@mocaos/cortex-opencode`

Generate the config, the commands and the recall/checkpoint plugin from one package:

```bash
npm i @mocaos/cortex-opencode
```

```ts
import {
  buildOpenCodeConfig,
  mergeOpenCodeConfig,
  buildOpenCodeInstallCommands,
  createOpenCodeCortexPlugin,
} from "@mocaos/cortex-opencode";

const config = buildOpenCodeConfig({ transport: "both", codemode: false });
const merged = mergeOpenCodeConfig(existingOpencodeJson, config); // providers/agents survive
console.log(buildOpenCodeInstallCommands({ baseUrl: "http://127.0.0.1:8787" }).commands);

export const CortexMemory = createOpenCodeCortexPlugin({ dbPath: ".cortex/scope.db" });
```

`curl -fsSL https://cortexskills.org/cortex/SKILL.md` (or `npx skills add
https://cortexskills.org/cortex -a opencode`) fetches the skill; `npx @mocaos/cortex install
opencode` wires the MCP server and `opencode mcp add cortex --url http://127.0.0.1:8787/mcp
--header 'X-API-Key={env:CORTEX_API_KEY}'` is the verified manual one-command MCP install.

Hide a skill from auto-selection while keeping it invocable:

```yaml
metadata:
  opencode:
    autoinvoke: false
```

## Prompt pattern

With direct tools enabled, OpenCode sees `cortex_recall`, `cortex_record`,
`cortex_assert`, `cortex_forget`, `cortex_graph`, `cortex_work`, `cortex_watch`, and
`cortex_scopes` prefixed by the server name. Work in verbs:

- "Recall the deployment constraints for `team_platform` and cite the evidence."
- "Record this diff summary as evidence, source class `agent_derived`."
- "Assert the release date, quoting the two evidence records you just wrote."
- "What changed in this scope since my last watch cursor?"

If the answer says `nothing_known`, that is the correct output — do not fill the gap from
the model's memory and present it as institutional knowledge.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `mcp.servers` ignored | Running a V1 build | Upgrade OpenCode, or use `mcp.<name>` on V1 only |
| Header is literally `$CORTEX_API_KEY` | Wrong substitution syntax | Use `{env:CORTEX_API_KEY}` |
| Tools absent | `codemode` left true | Set `"codemode": false` |
| Permission never matches | Rule uses the un-prefixed name | Match `<server>_*` as shown in `/mcp` |
| Skill not found | Directory name vs frontmatter `name` | Use the directory id |
| `ECONNREFUSED` | Local server down | `npx @mocaos/cortex serve` or use the local stdio server |
