---
name: openclaw
version: "2.0.0"
description: Use this skill to give OpenClaw durable institutional memory — install the Cortex skill, register the MCP server with openclaw mcp add, inject scoped env, and run a cron heartbeat instead of a native provider.
category: harnesses
status: active
license: Apache-2.0
---

# OpenClaw — Cortex v2 Adapter

OpenClaw runs Anthropic-style skills: a `SKILL.md` instruction pack per skill, discovered
from a workspace or managed root and injected into the agent prompt. Cortex ships exactly
that shape, so the same skill that drives Hermes runs on OpenClaw unchanged.

There is no native memory provider here. The OpenClaw story is **skill + MCP tools + a
cron heartbeat**, and that is enough to keep a durable, shared record.

## What you probably got wrong

1. **Skills are snapshotted at session start.** Install, then start a new session. A
   reload is not enough.
2. **`skills.entries.*.env` injects into the host process only.** Sandboxed agents need
   the `CORTEX_*` variables in the sandbox environment configuration, not just
   `openclaw.json`.
3. **`openclaw mcp add` writes the registry, not `openclaw.json` by hand.** Hand edits are
   overwritten by the CLI; use `openclaw mcp set` for JSON-shaped entries.
4. **There is no ambient recall.** Unlike Hermes, nothing is prefetched before a turn.
   If the agent should recall, the skill must tell it to call `cortex_recall` — or the
   heartbeat must keep the local notes warm.
5. **Frontmatter gates discovery.** The skill declares
   `metadata.openclaw.requires.bins: [jq, curl]`; without both binaries OpenClaw will not
   offer it.

## Install the skill

```bash
# One agent (default workspace ~/.openclaw/workspace)
openclaw skills install ./apps/skills-portal/public/hermes --as cortex

# All agents
openclaw skills install ./apps/skills-portal/public/hermes --as cortex --global

# From a registry / git source
openclaw skills install skills-sh:mocaOS/cortex-skills/hermes --as cortex

openclaw skills update --all
```

Skill root precedence, highest first: `<workspace>/skills` → `<workspace>/.agents/skills`
→ `~/.agents/skills` → `<state-dir>/skills` → workshop → bundled →
`skills.load.extraDirs`. Install into the highest root you control to win over a bundled
copy.

## Register the MCP server

stdio:

```bash
openclaw mcp add cortex --command npx --arg -y --arg @mocaos/cortex-mcp \
  --env CORTEX_URL=http://127.0.0.1:8787 \
  --env CORTEX_SCOPE=private
```

Streamable HTTP (hub or local server):

```bash
openclaw mcp set cortex '{"url":"http://127.0.0.1:8787/mcp","transport":"streamable-http","headers":{"X-API-Key":"${CORTEX_API_KEY}"}}'
openclaw mcp doctor cortex --probe
```

Both land under `mcp.servers.<name>`. Per-server options include `enabled`,
`toolFilter.include`/`exclude`, `requestTimeoutMs`, `connectionTimeoutMs`, and
`auth: "oauth"`.

## Configure scopes and state

`~/.openclaw/openclaw.json`:

```json5
{
  skills: {
    entries: {
      cortex: {
        enabled: true,
        env: {
          CORTEX_URL: "http://127.0.0.1:8787",
          CORTEX_API_KEY: "cortex_rw_...",          // rw = record + recall, ro = recall only
          CORTEX_SCOPE: "private",                  // write scope for this agent
          CORTEX_STATE_DIR: "/home/you/.openclaw/state/cortex",
          CORTEX_MEMORY_DIR: "/home/you/.openclaw/workspace/memory"
        }
      }
    }
  }
}
```

- `CORTEX_SCOPE` is the **write** scope. Reads span every scope the key allows;
  narrow them per call with `scope_ids`.
- `CORTEX_STATE_DIR` holds watch cursors and upload tracking. Absolute paths only —
  env values are not tilde-expanded.
- `CORTEX_MEMORY_DIR` is what the heartbeat syncs when the agent has no better index.

## Heartbeat that earns its keep

OpenClaw cron runs a fresh session with a prompt. Make the prompt *conditional* so it
stays silent when nothing changed:

> Load the cortex skill. Call `cortex_watch` for the scopes in `CORTEX_SCOPE` and
> `CORTEX_SCOPE_READ` since the stored cursor. If there are changes, summarise them,
> record the summary as evidence with `source_class: agent_derived`, and append one line
> per change to `MEMORY.md`. If there are none, reply with exactly `no change` and stop.

Then a nightly pass for promotion:

> Review yesterday's `agent_derived` evidence. Assert beliefs only where you can quote
> the evidence verbatim, use stable `claim_key`s, and leave anything uncertain as
> `proposed`. Report the claim keys you asserted.

Anti-patterns: a heartbeat that records "woke up" every five minutes; asserting from your
own summaries without re-citing the underlying evidence; writing to a shared `team` scope
from an unattended cron job.

## Builder pattern: a Cortex-native OpenClaw agent

1. **Scope per role.** `private` for the agent's scratchpad, `team_<project>` for shared
   work, `org` for anything a human must approve.
2. **Record before asserting.** The skill's first instruction is evidence capture, the
   second is assertion with quotes.
3. **Watch, don't poll.** Store `since_seq` in `CORTEX_STATE_DIR`; `cortex_watch` returns
   deltas, not the whole graph.
4. **Lease shared edits.** Before editing a shared document, take a `cortex_work` lease
   so two OpenClaw agents do not overwrite each other.
5. **Report standing.** When the agent answers "what do we know", include standing and
   say `nothing known` when recall abstains.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Skill missing from the list | `jq`/`curl` absent, or installed into a shadowed root | Install `jq` + `curl`, check precedence, start a new session |
| `/cortex` unknown | Skills snapshot taken before install | New session |
| Tools missing | MCP server not registered in the CLI registry | `openclaw mcp list`, `openclaw mcp doctor cortex --probe` |
| `401` | Sandbox lacks env vars | Put `CORTEX_*` in the sandbox env, not only `openclaw.json` |
| Cron writes noise | Unconditional heartbeat | Gate on `cortex_watch` deltas |
| Two agents clobber each other | No lease | `cortex_work` claim before shared edits |
