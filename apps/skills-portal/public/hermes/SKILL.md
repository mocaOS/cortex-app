---
name: hermes
version: "2.0.0"
description: Use this skill to install and operate the Cortex v2 native MemoryProvider for Hermes — correct plugin path, fail-closed pre-compress checkpoint, ambient prefetch, five brain tools, and multi-profile swarms.
category: harnesses
status: active
license: Apache-2.0
---

# Hermes — Native Memory Provider for Cortex v2

`packages/adapters/hermes` is a native Hermes `MemoryProvider`. It is not a skill that
shells out to `curl`; it plugs into the agent runtime, receives `initialize`,
`prefetch`, `sync_turn`, and the compaction hooks, and registers first-class tools.

## What you probably got wrong

1. **The install path is `$HERMES_HOME/plugins/cortex/`, not
   `~/.hermes/plugins/memory/cortex/`.** The v1 docs used the nested path. The verified
   loader scans direct children of the plugins root for `__init__.py` containing
   `MemoryProvider` — `plugins/memory/cortex/` is read as a provider literally named
   `memory` and skipped. This was v1's P1 bug; do not reproduce it.
2. **There is no module-level state.** `register(ctx)` must construct a fresh provider
   instance. A singleton leaks one profile's credentials and `hermes_home` into another.
3. **Background work uses `spawn_context_thread`.** A bare `threading.Thread` starts with
   empty contextvars, writes to the *default* profile, and fails `get_secret()` closed.
4. **Compaction is fail-closed, not best-effort.** With
   `compression.checkpoint_required: true`, a failed archive blocks compaction with
   `BLOCKED_MISSING_PREREQUISITE` instead of silently producing a lossy summary.
5. **Skills and the provider are different tiers.** The provider gives ambient recall
   before every turn. The skill (a `SKILL.md` fetch) teaches the agent the phrases and
   the escalation ladder. You can install either; installing both is the recommended
   configuration.

## Install

```bash
D=${HERMES_HOME:-$HOME/.hermes}/plugins/cortex
mkdir -p "$D"
cp packages/adapters/hermes/__init__.py "$D/__init__.py"
cp packages/adapters/hermes/client.py   "$D/client.py"
cp packages/adapters/hermes/plugin.yaml "$D/plugin.yaml"

hermes memory setup      # choose "cortex"
hermes memory status     # expect: provider=cortex, available=true, checkpoint=v2
```

From a release checkout the two curl-able files are also served at
`https://cortexskills.org/hermes/plugin/__init__.py` and `plugin.yaml` (see `/index.json`).

Config is written to `$HERMES_HOME/cortex.json` (non-secret) and `$HERMES_HOME/.env`
(secret). `CORTEX_URL` defaults to `http://127.0.0.1:8787`; `CORTEX_SCOPE` defaults to
the profile name.

## The provider contract (what it implements)

| Member | Behaviour |
|---|---|
| `is_available()` | Local config + endpoint + binary check. **No network calls.** |
| `initialize(session_id, **kwargs)` | Captures `hermes_home`, `agent_context` (`primary`/`subagent`/`cron`/`flush`), `agent_identity`, `user_id`, `cwd` |
| `system_prompt_block()` | Short static block: scope, standing vocabulary, citation rule, `instruction: false` fence. Cache-stable by design |
| `prefetch(query, *, session_id)` | Fenced evidence-first recall with standing + citations, or `nothing known` |
| `queue_prefetch(query, *, session_id)` | Non-blocking warm via `spawn_context_thread` |
| `recall_status()` | Structured indicator metadata for the host's recall badge |
| `sync_turn(user, assistant, *, session_id, messages, turn_author)` | Non-blocking local evidence capture; skips `subagent`/`cron` |
| `on_pre_compress(messages, *, require_checkpoint=False)` | Durable, idempotent archive of the normalized transcript, returns a checkpoint handle |
| `on_session_switch`, `on_session_end`, `shutdown` | Cursor + buffered-write lifecycle |
| `get_tool_schemas()`, `handle_tool_call()` | Five tools, JSON strings |
| `get_config_schema()`, `save_config()` | Dashboard-safe non-secret config |

Declared capability: `pre_compress_checkpoint_api_version = 2`.

## Fail-closed checkpoint

```yaml
# $HERMES_HOME/config.yaml
compression:
  checkpoint_required: true
memory:
  provider: cortex
```

`on_pre_compress` normalizes the transcript to user/assistant text rows (the host filters
tool calls, system rows, and prior summaries), computes a content-keyed idempotency hash,
records the archive as Cortex evidence, and only then returns its checkpoint string. Same
messages twice produce the same key and no duplicate writes. If the durable write fails
and `require_checkpoint=True`, it raises:

```
RuntimeError("BLOCKED_MISSING_PREREQUISITE: cortex checkpoint not durable")
```

Compaction then fails instead of rewriting history — which is the point: a checkpoint you
cannot trust is worse than a blocked compaction.

## Tools

| Tool | Use |
|---|---|
| `cortex_recall` | Explicit recall with scope, `as_of`, and citations |
| `cortex_record` | Record evidence from what the agent just saw |
| `cortex_assert` | Assert/corroborate/supersede/contest with verbatim quotes |
| `cortex_forget` | Tombstone a claim and cascade invalidation |
| `cortex_watch` | Check what changed in a scope since a cursor |

Errors come back as `{"success": false, "error": "...", "code": "..."}`. The host only
requires a JSON string; keep that envelope stable so other tools can parse it.

## Multi-profile swarms

Hermes profiles are separate `HERMES_HOME` directories; each gets its own provider
instance, its own `cortex.json`, and its own scope.

```bash
# profile: researcher
HERMES_HOME=~/.hermes-research hermes memory setup   # scope=team_research, read+write
# profile: reviewer
HERMES_HOME=~/.hermes-review   hermes memory setup   # scope=team_research, read-only key
```

Design rules:

- **One writer per scope.** Reviewers read; the researcher writes. Use scoped keys
  (`/auth/SKILL.md`) instead of discipline.
- **Sub-agents do not auto-write.** `agent_context="subagent"` is excluded from
  `sync_turn` so a fan-out cannot flood the ledger.
- **Cron contexts read, then assert deliberately.** A heartbeat that records every wake-up
  creates evidence noise; record only when state changed.
- **Cross-profile sharing is a scope decision.** Two profiles reading
  `team_research` see the same beliefs — that is the feature, so do not point unrelated
  profiles at one scope.

## Pairing with the skill tier

The provider does ambient work; the `hermes` skill teaches language and escalation:

- "dump your session into your cortex" → `cortex_record` of a curated summary
- "check your cortex for X" → `cortex_recall`, then answer with citations
- "what's contested?" → recall filtered to `standing: contested`
- "forget X" → `cortex_forget`, then report what was invalidated vs survived

Install the skill next to the provider (`$HERMES_HOME/skills/cortex/` or via
`openclaw skills install` if you run both) so the phrasing resolves even when the
provider's prefetch is empty.

## Catalog submission checklist

Before opening a catalog PR for the provider:

- `plugin.yaml` carries `name`, `version`, `description`, `requires_hermes`, `hooks`,
  and a `capabilities` block matching what actually registers (tools, hooks, env).
- `hermes plugins validate <path> --install-deps` passes.
- No self-updater, one entry file (`__init__.py`), full 40-character commit SHA in the
  catalog entry.
- `capabilities` lists exactly `cortex_recall`, `cortex_record`, `cortex_assert`,
  `cortex_forget`, `cortex_watch` and the hooks above.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| Provider installs but never loads | `plugins/memory/cortex/` path | Move to `plugins/cortex/` |
| "installed but failed to load" | `__init__.py` missing `MemoryProvider`/registration in the first 8 KB | Keep the ABC import and `register_memory_provider` near the top |
| Prefetch always empty | Scope empty or wrong `hermes_home` | `hermes memory status`, then check the scope |
| Compaction blocked | `checkpoint_required: true` and the archive write failed | Fix `CORTEX_URL`/key, re-run |
| Profile A sees profile B's data | Shared scope by design | Give each profile its own scope or key |
| Writes land in the default profile | Bare `threading.Thread` | Use `spawn_context_thread` |
