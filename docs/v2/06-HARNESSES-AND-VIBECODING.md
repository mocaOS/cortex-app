# 06 — Harnesses and Vibecoding

**Status:** normative for adapters (`packages/adapters/pi`, `packages/adapters/hermes`), the skills portal (`apps/skills-portal`), and every install instruction we publish.

**Depends on:** `04-MCP-AND-PROTOCOL-CONTRACT.md` (tools, transports), `05-SWARM-ACCOUNTABILITY-AND-SECURITY.md` (fencing, budgets), `02-RECORD-AND-DERIVATION-MODEL.md` (records).

---

## 1. Why Cortex drops embedded apps and chat-harness sprawl

v1 shipped an apps platform (`ENABLE_APPS`, `/apps/*`, 13 routes), a chat product (`cortex-chat`), server-side researcher/writer agents, and a 9 GB Neo4j/Next.js/nginx stack. All four were distribution *hopes*: build a place people live, and memory follows. The evidence says the opposite.

1. **Harnesses already own the session; memory is the missing layer inside them.** Claude Code, Codex, Cursor, OpenCode, pi, Hermes and OpenClaw all ship lifecycle hooks and skill/MCP loaders. None ships accountable shared memory: Claude Code's auto-memory is "machine-local, not shared across machines or cloud environments"; Hermes is 2,200 + 1,375 chars per profile with a frozen snapshot; **pi has no memory concept at all** (226 packages match "memory" on npm and none is a default); Cursor deleted Memories and points at `.mdc` rules; OpenCode V2 reads `AGENTS.md` only. A memory layer that installs into the harness is strictly more useful than a destination the user must move to.
2. **An embedded app host is a second product with its own roadmap.** Shipping `/apps` means owning routing, sandboxing, grants, storage, tasks and review — the v1 app platform — while the actual differentiator (signed evidence, derivation, cascading correction) sits underneath, unused. Every hour on the host is an hour not spent on the mechanism nobody else has.
3. **Builders do not want a host; they want an API and a recipe.** The 2026 evidence is unambiguous: the winners are formats and defaults, not destinations. Docker Hub, npm, `ollama pull`, Hugging Face, MCP donated to a foundation (97M monthly SDK downloads at handoff), Agent Skills donated (70+ platforms). A builder with a coding agent and 20 minutes builds the dashboard they actually want against `@mocaos/cortex-client`, on their own deploy target. The app-host era ends at the point where an agent can generate the app.
4. **Chat as a harness is a losing race.** A chat UI competes with the harness the user already has open, and it makes Cortex responsible for model choice, streaming, citations, threads and tone — all of which the harness does better and for free. v1's researcher/writer loop was real engineering pointed at the wrong surface.
5. **The measured bar is a folder of Markdown, not a product.** In an 8-system test, a plain self-curated Markdown wiki scored **98.5** and beat every memory product. So Cortex must be *lighter than a folder in setup* and *heavier than a folder in guarantees*: one command, no server to run if you do not want one, no API key, honest "nothing known", loud "contested", visible "why". The wedge is not a destination; it is a layer that makes the harness's own memory accountable.
6. **Distribution is decided by defaults, not features.** The first-year moat is being the **default memory in two harnesses** (pi and Hermes), then a third. Hindsight already gives away 20+ harness integrations; Supermemory ships free plugins on every plan; Mem0 is exclusive in AWS's Agent SDK. The pi/Hermes niche — local models, fail-closed checkpoints, no memory contract — is the least contested slice, and it is where a small team can be *pre-installed* rather than entrant 37,620 in an MCP registry.

What replaces the app host:

```
harness (pi, Hermes, OpenClaw, OpenCode, Claude Code)
  ├── native memory provider (Hermes)      ← P0 wedge, full lifecycle
  ├── extension + MCP tools (pi)           ← primary measurable reference
  ├── skills (all)                         ← install + recipe, no code
  └── MCP/HTTP/SDK (all)                   ← one protocol, one client
builder's own app (Next.js, CLI, notebook, Obsidian, Slack bot)
  ├── @mocaos/cortex-client (HTTP or embedded)
  └── /vibecode/SKILL.md + /mcp/SKILL.md   ← the recipe an agent follows
```

The institutional memory is the product. The app is the builder's.

---

## 2. Integration tiers and the one credential contract

| Tier | What the harness gets | Write path | Why it exists |
|---|---|---|---|
| **Native provider** (Hermes) | lifecycle: brief, prefetch, turn sync, pre-compaction checkpoint, tools | `WriteGateway` via local HTTP/CLI | deepest integration; fail-closed checkpoints; P0 |
| **Extension** (pi) | custom tools + `before_agent_start` brief + `session_before_compact` checkpoint | same | primary measurable reference harness; SDK-native |
| **MCP** (all five) | 8 tools over stateless HTTP or stdio | same | one protocol, zero per-harness code |
| **Skills** (all five) | instructions only; the agent uses MCP/CLI | same | discoverability + recipe; no install of code |
| **SDK/HTTP** (builders) | typed client, embedded engine | same | vibecoded apps |

**Credential contract, identical everywhere:**

```bash
CORTEX_URL=http://127.0.0.1:8787      # local server (default); or https://cortex.example.com
CORTEX_API_KEY=cortex_ro_…            # optional on loopback; scoped key otherwise
CORTEX_SCOPE=scope:team:pricing       # optional: write default on canonical MCP; pins reads+writes on Hermes/CLI
```

- Remote MCP endpoint is always `{CORTEX_URL}/mcp`; stdio is always `npx -y @mocaos/cortex-mcp`.
- Header is always `X-API-Key`; OAuth is supported by harnesses that offer it but is not required.
- Keys are scoped (daemon `read < ingest < write < admin`; hub `reader < writer < curator < admin`) with a scope allowlist, never global by default. A read key cannot record; a write key cannot approve.
- **No credential is required for a loopback server.** First run must work with `npx @mocaos/cortex init` and nothing else. That is a hard product rule, not a convenience.

**Lifecycle mapping (the four moments that matter):**

| Moment | Harness event | Cortex call | Budget |
|---|---|---|---|
| Session start | `session_start`, Hermes `initialize` + `system_prompt_block` | `cortex_scopes whoami` + tiny cached brief (counts, contested claims, open work orders) | < 100 ms, ≤ 400 tokens |
| Pre-turn | `before_agent_start`, Hermes `prefetch`/`queue_prefetch` | `cortex_recall` fenced | < 150 ms, ≤ 2k tokens |
| Post-turn | `turn_end`, Hermes `sync_turn` | `cortex_record` (primary context only; skip subagent/cron) | < 10 ms, non-blocking |
| Pre-compaction | `session_before_compact`, Hermes `on_pre_compress` (API v2) | durable archive + checkpoint id | must complete before the lossy rewrite; fail closed |

Hosts kill hooks at ~30 s (Hindsight budgets 7 s injection / 20 s reflect); Cortex targets sub-100 ms read, single-digit-ms durable write, and a cache-stable brief.

---

## 3. Pi SDK — primary measurable reference harness

Package: `@earendil-works/pi-coding-agent` (CLI binary `pi`). Verified against the SDK declarations and lifecycle emit sites, Dec 2026.

### 3.1 One-command install

```bash
# extension package (tools + brief + checkpoint), recommended
pi install npm:@mocaos/cortex-pi

# or the skills bundle straight from the repo (root package.json already declares "pi": { skills: [...] })
pi install git:github.com/mocaOS/cortex-app#v2

# skills only, global, without the extension
npx skills add mocaOS/cortex-app --skill cortex -a pi -g
```

`pi install` writes `.pi/settings.json` with `--local`/`-l`, `pi list` shows installs, `pi remove <src>` uninstalls, `pi update --extensions` refreshes, `pi -e <src>` runs one-shot.

### 3.2 Package manifest (what `@mocaos/cortex-pi` ships)

```json
{
  "name": "@mocaos/cortex-pi",
  "version": "2.0.0",
  "type": "module",
  "pi": {
    "extensions": ["./dist/extension.js"],
    "skills": ["./skills/cortex", "./skills/memory-hygiene"]
  },
  "peerDependencies": {
    "@earendil-works/pi-ai": "*",
    "@earendil-works/pi-agent-core": "*",
    "@earendil-works/pi-coding-agent": "*",
    "typebox": "*"
  },
  "dependencies": { "@mocaos/cortex-client": "2.0.0" }
}
```

Host packages go in `peerDependencies: "*"` and must **not** appear in `dependencies`; runtime deps go in `dependencies`. Conventional dirs (`extensions/`, `skills/`, `prompts/`, `themes/`) work without a manifest; we declare them anyway so the install is explicit.

### 3.3 Embedding the SDK (headless, testable)

```ts
import { createAgentSession, DefaultResourceLoader, SessionManager, getAgentDir } from "@earendil-works/pi-coding-agent";
import { createMcpExtension } from "@earendil-works/pi-coding-agent";

const resourceLoader = new DefaultResourceLoader({
  cwd: process.cwd(),
  agentDir: getAgentDir(),
  extensionFactories: [
    // Cortex ships as an extension; MCP is how its tools arrive.
    createCortexExtension({ url: process.env.CORTEX_URL, scope: process.env.CORTEX_SCOPE }),
    createMcpExtension({
      startupWaitMs: 10_000,
      // mcp.json supplies the server entry; see 3.5
    }),
  ],
});
await resourceLoader.reload();

const session = await createAgentSession({
  resourceLoader,
  sessionManager: SessionManager.inMemory(),
  tools: ["read", "edit", "bash", "mcp__cortex__cortex_recall", "mcp__cortex__cortex_record",
          "mcp__cortex__cortex_assert", "mcp__cortex__cortex_forget", "mcp__cortex__cortex_graph",
          "mcp__cortex__cortex_work", "mcp__cortex__cortex_watch", "mcp__cortex__cortex_scopes"],
  noTools: undefined,
});

await session.bindExtensions({});         // fires session_start -> MCP connects
```

`CreateAgentSessionOptions` used here: `cwd`, `agentDir`, `resourceLoader`, `sessionManager`, `tools` (allowlist; `+name`/`-name` modify defaults), `customTools` (in-process tool definitions), `noTools`, `settingsManager`, `sessionStartEvent`. `bindExtensions({})` is a valid headless binding; `{}` means no UI.

### 3.4 The extension itself (`@mocaos/cortex-pi`)

The extension is deliberately thin: it adds the eight MCP tools if MCP is unavailable, injects a brief, and checkpoints before compaction. It never implements retrieval.

```ts
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { CortexClient, createClient } from "@mocaos/cortex-pi/client";

export default function cortexExtension(pi: ExtensionAPI) {
  let client: CortexClient;
  let sessionKey = "unknown";

  pi.on("session_start", async ({ reason, previousSessionFile }) => {
    client = createClient();                       // reads CORTEX_URL/API_KEY/SCOPE
    sessionKey = previousSessionFile ?? `${reason}-${Date.now()}`;
    const who = await client.scopes({ action: "whoami" });
    if (!who.whoami) return;
    const brief = await client.recall({ query: "session brief: contested, stale, open work",
                                        k: 5, max_tokens: 400 });
    pi.appendSystemPrompt(renderBrief(brief, who)); // static cacheable text, no belief text
  });

  pi.on("before_agent_start", async ({ prompt }) => {
    const r = await client.recall({ query: prompt ?? "", k: 8, max_tokens: 2000,
                                    min_standing: "proposed" });
    return { message: undefined };                  // recall is injected via the tool result path
  });

  pi.on("turn_end", async ({ message }) => {
    await client.record({ content: extractText(message), source_class: "human_message",
                          scope_id: process.env.CORTEX_SCOPE, crypto_shred: true })
      .catch(() => {});                            // never block a turn on memory
  });

  pi.on("session_before_compact", async ({ branchEntries, reason, signal }) => {
    const archive = await client.record({
      content: serializeTranscript(branchEntries),
      source_class: "agent_artifact",
      source_uri: `pi:session:${sessionKey}`,
      integrity_level: "agent_derived",
      metadata: { reason, entries: branchEntries.length },
      idempotency_key: `pi-compact-${sessionKey}-${branchEntries.length}`,
    });
    return { compaction: { summary: `cortex checkpoint ${archive.evidence_id}`,
                           firstKeptEntryId: branchEntries[0]?.id ?? "",
                           tokensBefore: estimateTokens(branchEntries) } };
  });

  // flush queued writes / close the embedded transport here
  pi.on("session_shutdown", async () => { await flushCortexWrites(); });
  // registerTools(pi, client) registers the 8 verbs when MCP is not configured
}
```

Hook facts this depends on (verified emit sites, not guesses):

| Event | Payload we use | Cortex use |
|---|---|---|
| `session_start` | `reason: "startup"\|"reload"\|"new"\|"resume"\|"fork"`, `previousSessionFile?` | `whoami` + brief; `resume`/`fork` inherit scope |
| `before_agent_start` | `messageType`, `prompt`, `images`, `message`, `systemPrompt`, `systemPromptOptions` | pre-turn recall; may return `{ message, systemPrompt }` |
| `turn_start`/`turn_end` | `turnIndex`, `message`, `toolResults`, `entries`, `outcome` | post-turn `record`; `turn_end` may return `{ entries, continue }` |
| `agent_end` / `agent_settled` | `agent_settled({ aborted })` is the "run finished" signal (`agent_end` is **not** idle) | flush queued writes |
| `session_before_compact` | `{ preparation, branchEntries, customInstructions, reason: "manual"\|"threshold"\|"overflow", willRetry, signal }` | durable checkpoint before the lossy rewrite |
| `session_compact` / `session_compact_failed` | `compactionEntry`/`fromExtension`; `errorMessage`/`aborted` | audit compaction id or record failure |
| `session_shutdown` | `reason: "quit"\|"reload"\|"new"\|"resume"\|"fork"` | close resources |
| `context` / `context_with_system` | conversation pre-request | optional fenced insertion |
| `tool_call` / `tool_result` | `toolName`, `input`, `toolCallId`, `parentToolCallId?` | enforce "no irreversible action on a `proposed` belief" |

`ToolDefinition` shape used if the extension registers tools directly (TypeBox `parameters`, optional `outputSchema`, `exposure: "direct"`, `execute(toolCallId, params, signal, onUpdate, ctx)`).

### 3.5 `mcp.json` for pi

```json
{
  "mcpServers": {
    "cortex": {
      "url": "http://127.0.0.1:8787/mcp",
      "headers": { "X-API-Key": "${CORTEX_API_KEY}" },
      "exposure": "direct",
      "timeout": 30,
      "description": "Cortex v2 institutional memory"
    },
    "cortex-local": {
      "command": "npx",
      "args": ["-y", "@mocaos/cortex-mcp"],
      "env": { "CORTEX_URL": "${CORTEX_URL}", "CORTEX_API_KEY": "${CORTEX_API_KEY}" },
      "exposure": "direct"
    }
  }
}
```

Files: `~/.pi/agent/mcp.json` (user) and `.pi/mcp.json` (project). Tool names become `mcp__cortex__cortex_recall`, etc. Server names are `[A-Za-z0-9_-]` only. **`exposure: "direct"` is mandatory for Cortex**: the default `codemode` hides tools behind a code-mode activation step, and an agent that cannot see `cortex_recall` will not use it. `toolExposure` can be used later to hide `cortex_forget` from a read-only builder.

### 3.6 Skills for pi

`~/.agents/skills/<name>/SKILL.md`, `.agents/skills/`, or a package `skills/`. Explicit load is `/skill:name`; `disable-model-invocation: true` hides a skill from auto-selection (used for `migrate-v1`, which should only run on request).

### 3.7 Why pi is the reference

It is the only major harness with **no memory contract at all**, full process permissions for extensions, a real tool API, and a measurable lifecycle. That makes it simultaneously the easiest place to prove the layer works and the hardest place to hide behind a host-provided feature. The demo `demos/pi-institutional-swarm` measures it (see `08-ROADMAP-AND-BENCHMARKS.md`).

---

## 4. Hermes — P0 distribution wedge

Hermes is the highest-intent channel: **88 memory plugins** exist, and **no bundled provider implements the v2 fail-closed checkpoint**. A local store that commits in milliseconds owns that slot outright.

### 4.1 Discovery (source-verified; precedence bundled → user → project → entry point)

| Source | Path | Note |
|---|---|---|
| Bundled | `plugins/memory/<name>/` | closed to new providers |
| **User** | **`$HERMES_HOME/plugins/<name>/`** | direct child of the plugins root — **this is ours** |
| Project | `./.hermes/plugins/<name>/` | needs `HERMES_ENABLE_PROJECT_PLUGINS=1` |
| Package | entry point `hermes_agent.memory_providers` → `pkg:register` | no copy under `plugins/` |

A directory counts only if `__init__.py` mentions `MemoryProvider`/`register_memory_provider` (first 8 KB, then AST). **v1's bug, fixed:** `~/.hermes/plugins/memory/cortex/` is a child named `memory` with no `__init__.py`; the loader skips it. Correct path is `$HERMES_HOME/plugins/cortex/`.

### 4.2 One-command install

```bash
D="${HERMES_HOME:-$HOME/.hermes}/plugins/cortex"; mkdir -p "$D"
# from the monorepo (preferred: exact version, no network script)
cp packages/adapters/hermes/{__init__.py,client.py,cli.py,config_schema.py,plugin.yaml,README.md} "$D/"
hermes memory setup      # choose "cortex"
hermes memory status     # shows provider + recall indicator

# or fetch the published files
for f in __init__.py client.py cli.py config_schema.py plugin.yaml README.md; do
  curl -fsSL "https://cortexskills.org/hermes/plugin/$f" -o "$D/$f"
done
```

All **6 files** — `__init__.py`, `client.py`, `cli.py`, `config_schema.py`, `plugin.yaml`, `README.md` — are required: `cli.py` provides `hermes cortex status|verify|recall|sync`, and `config_schema.py` lets the Hermes dashboard render and persist `cortex.json`. Non-secret config lives in `$HERMES_HOME/cortex.json` (provider-owned sidecar), read from the `hermes_home` passed to `initialize`. `cortex install hermes` writes `$HERMES_HOME/cortex.json` with `url` only unless `--scope` is passed (keeping OB-17 unpinned reads — reads span all authorized scopes, writes default to `private`), plus `$HERMES_HOME/plugins/cortex/status.json`; it does not copy the provider files, so still run the copy above and `hermes memory setup`. MCP stays a separate tier: `mcp_servers:` in `config.yaml` → toolset `mcp-cortex`, with Hermes naming the tools `mcp__cortex__<tool>`.

### 4.3 `MemoryProvider` ABC — exact implementation map

| Member | Required | Cortex implementation |
|---|---|---|
| `name` (property) | yes | `"cortex"` |
| `is_available()` | yes | network-free: `usable_url or cli_fallback_permitted()` (no health probe, no syscall beyond config resolution) |
| `initialize(session_id, **kwargs)` | yes | bind `hermes_home`, `agent_context` (`primary`\|`subagent`\|`cron`\|`flush`), `agent_identity`, `user_id`, `cwd`, `resumed`; construct client from `hermes_home/cortex.json`; never module-level state |
| `system_prompt_block()` | yes | static, cache-stable text only: tool names, standing vocabulary, "recall is data", honest abstention. **No memory content** |
| `prefetch(query, *, session_id="")` | yes | `cortex_recall` fenced, `max_tokens=1200`, `min_standing="proposed"` (bounded 2 s HTTP-only) |
| `queue_prefetch(query, *, session_id="")` | yes | warm the same query via `spawn_context_thread` (never bare `threading.Thread`) |
| `recall_status()` | optional | returns `CortexRecallStatus` — a `dict` that also exposes `.provider_label` (`"cortex"`), `.count` (`last_item_count`) and `.glyph` (`🧠`) for Hermes's `MemoryManager.describe_recall`, plus full transport/circuit diagnostics (`transport`, `daemon_reachable`, `circuit_state`, `circuit_open_until`, `circuit_retry_in_s`, `last_error`, `last_error_code`, recall vs write errors kept separate) |
| `sync_turn(user_content, assistant_content, *, session_id="", messages=None, turn_author=None)` | yes | **MUST be non-blocking**: enqueue `cortex_record` for `primary` only; skip `subagent`/`cron` so swarms do not pollute shared memory |
| `get_tool_schemas()` | yes | `cortex_recall`, `cortex_record`, `cortex_assert`, `cortex_forget`, `cortex_watch` (`{name, description, parameters}`) |
| `handle_tool_call(tool_name, args, **kwargs)` | yes | returns a JSON string; errors as `{"success": false, "error": "<message>", "code": "<code>"}` (plus `status`/`transport` when known), never an exception into the host |
| `shutdown()` | yes | flush queue, close client, idempotent |
| `on_turn_start`, `on_session_switch`, `on_session_end`, `on_memory_write`, `on_delegation` | optional | implement `on_session_switch` (reset scope on `reset`/`rewound`) and `on_session_end` (final flush) |
| `on_pre_compress(messages)` | optional — **we implement** | see §4.4 |
| `get_config_schema()` / `save_config(values, hermes_home)` | optional | fields `{key, description, secret, required, env_var, url, default, choices, type, minimum, maximum, step}`; non-secret values written to `cortex.json`, secrets to `.env` |

### 4.4 Fail-closed pre-compress checkpoint (API v2)

```python
class CortexMemoryProvider(MemoryProvider):
    pre_compress_checkpoint_api_version = 2

    def on_pre_compress(self, messages, *, require_checkpoint=False):
        # Erasure gate before hashing: forgotten turns/values must never be
        # re-archived as hermes_checkpoint evidence on compaction.
        rows = self._erasable_rows(_evidence_rows(messages))  # user/assistant text only
        digest = _rows_digest(rows)
        idempotency_key = _idempotency_key("hermes_checkpoint", digest)
        checkpoint_id = f"ckpt_{idempotency_key[:32]}"
        if not rows:
            return f"checkpoint: {checkpoint_id} (no evidence rows)"
        try:
            response = self._record_with_integrity(
                client,
                transcript,
                integrity="agent_derived",
                source_class="hermes_checkpoint",
                source_uri=f"hermes://{session_id}/checkpoint/{checkpoint_id}",
                idempotency_key=idempotency_key,
                metadata={"kind": "pre_compress_checkpoint", "checkpoint_id": checkpoint_id, ...},
            )
        except CortexError as exc:
            if require_checkpoint:
                raise RuntimeError(
                    f"BLOCKED_MISSING_PREREQUISITE: cortex checkpoint {checkpoint_id} is not durable"
                ) from exc
            return ""                                  # best effort: nothing durable
        evidence_id = _extract_id(response, "evidence", ("evidenceId", "evidence_id", "id"))
        if not evidence_id:                            # 2xx without an id is not durable
            if require_checkpoint:
                raise RuntimeError(
                    f"BLOCKED_MISSING_PREREQUISITE: cortex checkpoint {checkpoint_id} is not durable"
                )
            return ""
        # target-scoped ledger: ledger key f"{target_fp}:{checkpoint_id}" (url + scope)
        return self._checkpoint_line(checkpoint_id, [evidence_id], len(rows))
```

- Operator gate: `compression.checkpoint_required: true` in Hermes config → compression **fails closed** with `BLOCKED_MISSING_PREREQUISITE` instead of a lossy rewrite. This is the only reason a memory provider is allowed to block a session, and it is exactly the guarantee no bundled provider offers.
- **Erasure gate before hashing**: `_erasable_rows` drops forgotten turns/values *before* the digest is computed, so a forgotten value can never resurrect into new `hermes_checkpoint` evidence when the transcript is compacted.
- **Provenance**: the archive is recorded as `source_class="hermes_checkpoint"` and `integrity="agent_derived"` (REST-side strings; the canonical MCP enum differs).
- **Idempotent**: the same rows produce the same digest and `idempotency_key`, so a retried compaction does not duplicate evidence.
- **Target-scoped ledger**: the checkpoint ledger is keyed by `f"{target_fp}:{checkpoint_id}"` (target fingerprint over sanitized URL + scope + API-key SHA-256 prefix); a legacy bare-key entry is reused only when its URL and scope match, so switching daemon or scope never hands back a stale checkpoint id.
- **Fail-closed on missing `evidence_id`**: a success response without an evidence id is treated as not durable (`last_error_code="missing_evidence_id"`) and raises under `require_checkpoint`.
- **Best-effort returns `""`**: without `require_checkpoint`, transport/write failures and a missing id return the empty string (recording `last_write_error`) rather than a fabricated checkpoint handle.
- **Durable before returning**: the write is committed (SQLite WAL, fsync per transaction) before the string is returned.
- Forks (`agent_context="subagent"`) still receive `initialize`, `on_session_switch`, `on_pre_compress`; they never receive `prefetch`/`sync_turn`/`on_session_end`. Our implementation mirrors that: no subagent auto-writes.

### 4.5 Threading and isolation (hard requirements)

```python
from agent.memory_provider import spawn_context_thread

def queue_prefetch(self, query: str, *, session_id: str = "") -> None:
    spawn_context_thread(
        target=self._warm, name="cortex-prefetch",
        kwargs={"query": query, "scope": self.scope_id},
    )
```

A plain `threading.Thread` starts with empty contextvars and silently writes to the *default* profile; `get_secret()` fails closed there. `register(ctx)` must construct a **new** instance (`ctx.register_memory_provider(CortexMemoryProvider())`); no module-level singleton, no module-level mutable state.

### 4.6 `plugin.yaml` (catalog-ready)

```yaml
name: cortex
version: 2.1.4
description: >-
  Cortex v2 institutional memory for Hermes Agent — accountable, evidence-first
  recall with standing and citations, fail-closed pre-compress checkpoints that
  archive the transcript as signed evidence before any lossy rewrite, and native
  recall/record/assert/forget/watch tools backed by a local Cortex v2 server.
requires_hermes: ">=0.9.0"
entry: __init__.py
# MemoryProvider lifecycle methods (not ctx.register_hook callbacks; no `provides_hooks:`).
hooks:
  - system_prompt_block
  - prefetch
  - queue_prefetch
  - sync_turn
  - on_pre_compress
  - on_session_switch
  - on_session_end
  - shutdown
# Hermes v1.0.7 requires `capabilities` to be a list; [] is the zero-warning value.
capabilities: []
provides_tools:
  - cortex_recall
  - cortex_record
  - cortex_assert
  - cortex_forget
  - cortex_watch
network:
  - "http://127.0.0.1:8787"
  - "$CORTEX_URL"
requires_env: [CORTEX_URL, CORTEX_API_KEY, CORTEX_SCOPE, CORTEX_TIMEOUT_S, CORTEX_CLI, CORTEX_ALLOW_CLI]
files:
  - "$HERMES_HOME/cortex.json"
  - "$HERMES_HOME/cortex/checkpoints.json"
  - "$HERMES_HOME/plugins/cortex/status.json"
pre_compress_checkpoint_api_version: 2
python_dependencies: []
```

Zero-warning Hermes v1.0.7 schema: `version: 2.1.4`; `capabilities: []` is a **list** (the old descriptive ids triggered "unknown capability … ignoring"); `hooks:` carries the 8 `MemoryProvider` lifecycle methods and there is **no** `provides_hooks:` (Hermes v1.0.7 warns on it for a memory provider); the 5 tools live under `provides_tools:`; `pre_compress_checkpoint_api_version: 2`; `python_dependencies: []`. The sibling `plugin-catalog-entry.yaml` uses the Hermes v1.0.7 catalog mapping: `repo`/`sha` (not `repository`/`commit`), `tier: community`, `readme: true`, and a `capabilities` mapping (`provides_tools`, `provides_hooks: []`, `provides_middleware: []`, `requires_env`) mirroring what actually registers.

### 4.7 Catalog submission checklist

Before any `plugin-catalog/cortex.yaml` pull request: one entry file, loadable at a **full 40-character commit SHA** (no branch, no tag); `hermes plugins validate <path> --install-deps` green; `capabilities` block matches what actually registers (tools/hooks/env); `requires_hermes` in **both** `plugin.yaml` and the entry; **no self-updater**; no core overrides; credentials only through Hermes; **no compiled binaries** (ELF/Mach-O/PE/WASM) unless built by the plugin repo's public GitHub Actions with `actions/attest-build-provenance`, pinned by checksum and disclosed. Submitter must be owner or major contributor. This is why the provider is **pure Python over local HTTP** — option (c) in the packaging decision — not a Rust binary.

### 4.8 Multi-profile swarms

Hermes allows one external provider per profile. A three-agent team is three profiles, three `HERMES_HOME`s, three `cortex.json` files, one Cortex scope with `kind: "team"` and a `team` acceptance policy. Each profile's agent principal declares the **same `owner_principal_id`** (the human), so five agents still count as one principal. This is the concrete shape of the "swarm, not a bunch of amnesiac freelancers" story, and it is a config file, not a new product.

---

## 5. OpenClaw

Skills root precedence (verified): `<workspace>/skills` > `<workspace>/.agents/skills` > `~/.agents/skills` > `<state-dir>/skills` > workshop > bundled > `skills.load.extraDirs`. Skills are snapshotted at session start — install, then restart or start a new session.

```bash
# skill (per-agent workspace or global)
openclaw skills install ./apps/skills-portal/public/hermes --as cortex
openclaw skills install ./apps/skills-portal/public/hermes --as cortex --global
openclaw skills update --all [--global]

# MCP registry (do not hand-edit openclaw.json)
openclaw mcp add cortex --command npx --arg -y --arg @mocaos/cortex-mcp \
  --env CORTEX_URL=http://127.0.0.1:8787 --env CORTEX_API_KEY=cortex_rw_…
openclaw mcp set cortex '{"url":"http://127.0.0.1:8787/mcp","transport":"streamable-http","headers":{"X-API-Key":"${CORTEX_API_KEY}"}}'
openclaw mcp doctor cortex --probe
```

Per-server `enabled`, `toolFilter.include/exclude`, `requestTimeoutMs`, `connectionTimeoutMs`, `auth: "oauth"` are available; use `toolFilter` to hide `cortex_forget` from a read-only agent. Env from `skills.entries.cortex.env` is injected into the **host** process only; sandboxed agents need the vars in the sandbox env — the skill states this explicitly. OpenClaw has no native memory-provider parity, so the correct story is **skill + cron heartbeat** (`cortex_watch` poll + `cortex_recall` on the delta), not a fake provider.

---

## 6. OpenCode (V2 config)

Local CLI is v2.4.6 → V2 shape: server names live under `mcp.servers`, not `mcp.<name>`.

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
        "environment": { "CORTEX_URL": "{env:CORTEX_URL}", "CORTEX_API_KEY": "{env:CORTEX_API_KEY}" },
        "codemode": false
      }
    }
  }
}
```

- `{env:NAME}` is the **only** substitution (`$NAME` is literal).
- `codemode` defaults **true**; set `false` so Cortex's tools appear directly on the provider tool list (Code Mode groups them as `tools.cortex.cortex_recall`, which is fine for a builder but bad for auto-invocation).
- CLI equivalents: `opencode mcp add cortex --url http://127.0.0.1:8787/mcp --header 'X-API-Key={env:CORTEX_API_KEY}'`, `opencode mcp add cortex-local --env CORTEX_URL=… -- npx -y @mocaos/cortex-mcp`, `opencode mcp list`, `opencode mcp auth cortex`.
- Tool names are `<server>_<tool>` (normalized); permission actions match `cortex_*`. Session id arrives as `params._meta["ai.opencode/sessionID"]` — useful as `source_uri` for turn evidence.
- Skills: project `.opencode/skills/<id>/SKILL.md` (also `.claude/skills`, `.agents/skills`); global `~/.config/opencode/skills`. `npx skills add mocaOS/cortex-app --skill cortex -a opencode [-g]`.
- V1 config (`"mcp": { "<name>": {…} }`) still works on older builds; we publish only the V2 form and say so.

---

## 7. Claude Code

`.mcp.json` at repo root (project scope, committed, one-time approval) or `~/.claude.json` (local/user).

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
      "env": { "CORTEX_URL": "${CORTEX_URL}", "CORTEX_API_KEY": "${CORTEX_API_KEY}" }
    }
  }
}
```

- **A `url` entry MUST carry `type`** (`http`, or the accepted alias `streamable-http`, or `sse`/`ws`). A no-`type` entry is read as stdio and skipped — the single most common misconfiguration.
- `${VAR}` / `${VAR:-default}` expansion works in `command`, `args`, `env`, `url`, `headers`.
- Approval controls: `enableAllProjectMcpServers`, `enabledMcpjsonServers`, `disabledMcpjsonServers`; statuses surface as `⏸ Pending approval` / `⊘ Disabled for this project`.
- CLI: `claude mcp add --transport http cortex http://127.0.0.1:8787/mcp --header "X-API-Key: cortex_ro_…"`, `--scope project|user|local`, `claude mcp list|get|remove`, `/mcp`.
- Timeouts: per-server `timeout` ms, `MCP_TOOL_TIMEOUT`, `MCP_TIMEOUT` (startup), idle `CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT`; calls > 2 min auto-background. Set `timeout` high for `cortex_forget` on a large scope and keep recall under the default.
- Tool search is on by default; Cortex tools appear after search/`WaitForMcpServers`. Because eight tools is small, this is a non-issue; do not disable tool search globally for our sake.
- Skills: `~/.claude/skills/<name>/SKILL.md`, `.claude/skills/`, nested, `--add-dir`; plugin skills namespace as `/plugin:skill`. `npx skills add mocaOS/cortex-app --skill cortex -a claude-code [-g]`.
- **MemoryTrap lesson:** never let Cortex write `MEMORY.md` or a hook. Our integration is MCP + a skill; if a user asks for "memory in Claude Code", the answer is the MCP server plus a `SessionStart` hook that calls `cortex_recall`, not a file rewrite.

---

## 8. Client capability matrix

| | Pi | Hermes | OpenClaw | OpenCode | Claude Code |
|---|---|---|---|---|---|
| Remote streamable HTTP | yes | yes | yes | yes | yes (needs `type`) |
| stdio | yes | yes | yes | yes | yes |
| Native memory provider | extension | **yes** | no | no | no |
| Lifecycle hooks | rich | rich | cron/skill | plugin hooks | hooks |
| Pre-compaction checkpoint | `session_before_compact` | **`on_pre_compress` v2, fail-closed** | no | compaction hook | `PreCompact` |
| Deferred tool exposure | `codemode`/`tool_search` | n/a | `toolFilter` | `codemode` | tool search |
| Env substitution | `${VAR}` | `.env` | `${VAR}` | `{env:VAR}` | `${VAR}` |
| Skills root | `~/.agents/skills`, package | `$HERMES_HOME/plugins` | workspace/global skills | `.opencode/skills` | `~/.claude/skills` |
| Best install line | `pi install npm:@mocaos/cortex-pi` | `hermes memory setup` | `openclaw skills install …` | `opencode mcp add …` | `claude mcp add --transport http …` |

Two transports are documented per client because all five support both; only Claude requires `type`, and only Pi/OpenCode have deferred tool modes. **Every documented snippet is exercised by `evals/conformance/install` against the real CLI where one is installed, and by a config-shape test where it is not.**

---

## 9. Absorbing `cortex-skills` into the monorepo

One repo, four artifacts (skills content, portal, SDK, MCP server). Two published packages (`@mocaos/cortex-client`, `@mocaos/cortex-mcp`) must keep their names. No separate repo survives.

### 9.1 Target layout

```
apps/skills-portal/
  public/SKILL.md                  # root agent entry point, same URL
  public/<skill>/{SKILL.md,references/…}
  public/index.json                # generated, committed, idempotent
  public/llms.txt, robots.txt, AGENTS.md, CLAUDE.md
  scripts/build-manifest.mjs
  src/                             # portal app; src/data/skills.generated.ts from public/
  vercel.json, next.config.ts
packages/cortex-client/            # @mocaos/cortex-client
packages/cortex-mcp/               # @mocaos/cortex-mcp, depends on workspace:^
```

### 9.2 URL contract that must not break

| Invariant | Value |
|---|---|
| Skill page | `cortexskills.org/{skill}` rewrites to `/` + `{skill}/SKILL.md` |
| Manifest | `cortexskills.org/index.json` with `CORS: *`, `cache-control: public, max-age=300` |
| Content type | `.md` served as `text/markdown; charset=utf-8` |
| Discovery | `cortexskills.org/llms.txt`, `robots.txt` |
| Root skill | `public/SKILL.md`, fetchable, versioned |
| Published policy files | `public/AGENTS.md` + `public/CLAUDE.md` are **product artifacts**, not repo policy (the root adapter already says so) |

Break any of these and every fetch-based install fails silently. Treat them as a frozen contract with a test.

### 9.3 Manifest as a build artifact and a gate

`build-manifest.mjs` requirements (in v2):

1. Requires every active `public/*/SKILL.md` to parse `name`, `version`, `description`; missing → exit non-zero.
2. Hashes every non-image file (`png/ico/svg` excluded; `index.json`/`llms.txt`/`robots.txt`/`AGENTS.md`/`CLAUDE.md` excluded) with SHA-256 + byte count.
3. Emits `public/index.json` with `manifest_version: 2`, `$schema: https://cortexskills.org/index.json`, a root record, per-skill `files[]`, nested `sub_skills[]`, and `status: "active"` for every one of the 16 shipped skills (`totals.archived` stays `0`: the four v1-only skills were dropped, so no entry advertises a repository path).
4. Emits `src/data/skills.generated.ts` from the same walk, so the portal catalogue can never drift from `public/` (v1's `src/data/skills.ts` was a hand-maintained duplicate — that class of bug is deleted, not tested).
5. Is **byte-identical on a second run** (CI runs it twice and `git diff --exit-code`s).

CI jobs: `manifest` idempotency, TypeScript typecheck + workspace tests, Python evaluation/execution/Hermes suites, and the portal build.

### 9.4 Skill classification for v2

- **Core:** root entry plus `cortex`, `mcp`, `graph`, `search`, `collections`, `auth`, `setup`, `memory-hygiene`.
- **Harnesses:** `pi`, `opencode`, `claude-code`, `hermes` (fixed install path + checkpoint), `openclaw`.
- **Build and migrate:** `vibecode`, `cortex-design`, `migrate-v1`.
- **Dropped (v1 only):** `apps`, `x402`, `trainings`, `videogen` — removed from the catalogue, so the manifest ships strictly the 16 active skills, `totals.archived` stays `0` and there is no `skills/archive/` directory.

Every active skill carries `name`, a semver `version` (e.g. `"2.1.4"` on the core/Hermes skills), `description`, `category`, `status: "active"` — no exceptions; the manifest gate enforces it.

### 9.5 Decommission

After the monorepo serves the same URLs and publishes both packages from its own CI, archive the old skills repo with a README pointer. No parallel maintenance, no second CI, no second lockfile.

---

## 10. Vibecoding Recipe Architecture

### 10.1 The premise

A builder opens their coding agent (pi, Claude Code, OpenCode, Hermes), says *"give me a dashboard over our pricing decisions with evidence and a contested view"*, and the agent — reading two skill files and calling MCP or the SDK — produces a working app in minutes. Cortex supplies the data contract, the trust vocabulary, the UI patterns and the design tokens; the agent supplies the app.

Two files make that true:

- `/vibecode/SKILL.md` — how to build an app **around** Cortex (SDK/HTTP, scopes, keys, evidence-first UI, error handling, deploy).
- `/mcp/SKILL.md` — the 8 tools, transports, per-harness setup, error codes, and **the generated tool table** (never hand-written).

They are fetched, not installed: `https://cortexskills.org/vibecode/SKILL.md` and `https://cortexskills.org/mcp/SKILL.md`. An agent can `curl` them in a fresh environment with no package manager, which is the whole point of a skill.

### 10.2 Recipe contract (what a recipe must be)

A "recipe" in Cortex is a small, machine-followable plan with five named artifacts. It is not prose.

```json
{
  "recipe_version": "cortex/recipe@1",
  "goal": "pricing-decision-dashboard",
  "reads": ["/vibecode/SKILL.md", "/mcp/SKILL.md"],
  "inputs": { "scope_id": "scope:team:pricing", "question": "What changed in Q3 pricing and who approved it?" },
  "steps": [
    { "id": "connect",  "tool": "cortex_scopes", "args": { "action": "whoami" },
      "accept": "whoami.can_approve is a boolean; scope resolved" },
    { "id": "sample",   "tool": "cortex_recall", "args": { "query": "{{question}}", "k": 12 },
      "accept": "status is ok|nothing_known; if nothing_known, render the empty state, do not invent" },
    { "id": "shape",    "tool": "cortex_graph", "args": { "mode": "why", "belief_id": "{{top_belief_id}}" },
      "accept": "derivation chain ends at evidence with verified quotes" },
    { "id": "render",   "tool": "none", "args": { "ui": "evidence-first" },
      "accept": "every claim shows standing, date and citations; contested items show both sides" },
    { "id": "live",     "tool": "cortex_watch", "args": { "action": "poll", "cursor": "{{next_watch_cursor}}" },
      "accept": "deltas render as 'what changed and why', never as a silent refresh" }
  ],
  "acceptance": ["empty state is honest", "no citation, no claim", "contested is visible",
                 "nothing mutates without an explicit user action"],
  "fail_closed": ["scope unknown -> show scope picker", "nothing_known -> empty state", "401 -> key setup"]
}
```

Recipes are data so an agent can validate them and a builder can diff them. The three canonical recipes ship in the portal: `pricing-decision-dashboard`, `incident-postmortem-timeline`, `team-memory-review-queue`.

### 10.3 The five-minute build (concrete)

```bash
npx @mocaos/cortex init                 # ~/.cortex, private scope, principal keys, prints snippets
npx @mocaos/cortex serve                # http://127.0.0.1:8787
npx @mocaos/cortex record ./pricing.md --source-class human_document --scope scope:team:pricing
```

```bash
bun add @mocaos/cortex-client
```

```ts
// app/lib/cortex.ts
import { CortexClient } from "@mocaos/cortex-client";

export const cortex = new CortexClient({
  baseUrl: process.env.CORTEX_URL ?? "http://127.0.0.1:8787",
  apiKey: process.env.CORTEX_API_KEY,
  scopeId: process.env.CORTEX_SCOPE,
});
```

```tsx
// app/page.tsx (Next.js server component) — evidence-first, no invented claims
import { cortex } from "./lib/cortex";

export default async function Page({ searchParams }: { searchParams: { q?: string } }) {
  const q = searchParams.q ?? "Q3 pricing";
  const r = await cortex.recall({ query: q, k: 10, min_standing: "proposed" });

  if (r.status === "nothing_known") {
    return <EmptyState reason={r.stats.abstain_reason} scope={r.scope?.name} />;
  }
  return (
    <main>
      {r.items.map((item) => (
        <article key={item.id} data-standing={item.standing ?? "evidence"}>
          {item.standing && <StandingBadge standing={item.standing} validAt={item.valid_at} />}
          <p>{item.text}</p>
          {item.citations.map((c) => <Cite key={c.evidence_id} {...c} />)}
          {item.contested_alternatives?.length ? <Contested alternatives={item.contested_alternatives} /> : null}
        </article>
      ))}
    </main>
  );
}
```

That is the whole app: one call, honest empty state, standing badge, citations, contested view. Everything else is product design.

### 10.4 Evidence-first UI rules (non-negotiable)

1. **No citation, no claim.** A belief renders only with at least one citation chip that resolves to `cortex://scope/{id}/evidence/{id}`.
2. **Standing is visible.** `proposed` / `corroborated` / `accepted` / `contested` / `superseded` / `retracted` is a badge, not a tooltip.
3. **Time is visible.** `valid_at` and `recorded_at` are distinct; as-of filtering is a control, not a query param hidden in code.
4. **Contested shows both sides.** Never collapse a disagreement into a confident sentence; show authors and quotes.
5. **Empty is honest.** `nothing_known` gets a real empty state naming the reason and the scope, with a "record something" action — never a spinner-then-blank, never a low-similarity guess.
6. **Deletion is a first-class action.** A "forget" button calls `cortex_forget` with `dry_run: true` first and shows the retraction accounting before committing.
7. **Provenance is one click.** `cortex_graph {mode:"why"}` renders the derivation chain to evidence.
8. **No agent authority in the UI.** Approve is a human action; the component is disabled if `whoami.can_approve === false`.
9. **Watch, not polling loops.** Use `next_watch_cursor`; a delta shows "what changed and why".
10. **No memory text in a system prompt.** If the builder injects recall into an LLM, it goes in the user/tool position inside the `<cortex_data_only>` fence.

### 10.5 Design tokens

`public/cortex-design/SKILL.md` carries the v2 tokens (spacing, type scale, evidence/standing colors, badge shapes, empty-state and contested patterns) so agent-generated UIs look native. Tokens are plain CSS variables plus a small React set (`<StandingBadge>`, `<Cite>`, `<Contested>`, `<EmptyState>`, `<WhyTree>`); no CSS-in-JS runtime, no component library dependency. Re-derive them from the v2 surface, not from the v1 landing page.

### 10.6 Scope and key design for builders

- One scope per project or team; never a global key in a browser.
- Browser code gets a **read-only** scoped key via a server route; writes go through the server (or an embedded engine in a desktop app).
- `@mocaos/cortex-client` never puts the key in a URL; it sends `X-API-Key`.
- Embedded mode (`createLocalClient({ engine })`) is for desktop/CLI/notebooks where there is no HTTP hop; it is the same API, so a builder can prototype embedded and deploy over HTTP unchanged.

### 10.7 What builders must not do

| Anti-pattern | Why it breaks the thesis |
|---|---|
| Store Cortex output in a local vector DB and query that | You re-introduced the copy that deletion cannot reach |
| Summarise recall into a prompt and drop citations | Citation lock is the only thing that makes a claim checkable |
| Auto-accept agent output in a `team` scope | Sybil resistance becomes decoration |
| Put memory in the system prompt | MemoryTrap: memory becomes instruction |
| Show `accepted` as "true" | Standing is a policy state, not truth |
| Hide `contested` behind a toggle | Dissent is the product |
| Poll `cortex_recall` on a timer to fake live data | Use `cortex_watch` deltas; polling hides *why* something changed |
| Ship a "memory" UI with no deletion | The 13-step test is the promise |

### 10.8 The vibecoding acceptance demo

A builder-agent (pi or Claude Code) given only `/vibecode/SKILL.md` + `/mcp/SKILL.md` + a scope with seeded evidence must, in ≤ 10 minutes and with no human code edits:

1. discover the scope and its policy (`cortex_scopes whoami`);
2. render an evidence-first list with citations and standing;
3. render a contested claim with both authors and quotes;
4. show a `nothing_known` empty state for an unanswerable question;
5. show a `why` tree to evidence for one belief;
6. perform a `cortex_forget --dry-run` and display the retraction accounting;
7. poll a `cortex_watch` cursor and render one delta.

Scored pass/fail per item, with a positive control (a seeded question that *is* answerable must return `ok`) and a negative control (a seeded tombstoned value must never appear). This demo is the product's real onboarding test; if an agent cannot build it from the two files, the files are wrong.

---

## 11. Integration conformance

| Test | Asserts |
|---|---|
| `install.pi_extension` | `pi install npm:@mocaos/cortex-pi` yields 8 tools visible with `exposure: "direct"`; `session_start` brief fires |
| `install.pi_mcp_json` | the published `mcp.json` block connects; tool names `mcp__cortex__*` |
| `install.hermes_path` | provider discovered at `$HERMES_HOME/plugins/cortex/` (the v1 bug stays fixed) |
| `install.hermes_provider_abc` | every required `MemoryProvider` member exists with the verified signature |
| `install.hermes_checkpoint` | `on_pre_compress` archives before returning; idempotent; fail-closed under `checkpoint_required` |
| `install.hermes_threading` | background work goes through `spawn_context_thread`; two providers share no state |
| `install.openclaw` | skill install + `mcp set` shape; `toolFilter` hides `forget` |
| `install.opencode_v2` | `mcp.servers` shape, `{env:VAR}` substitution, `codemode:false` |
| `install.claude_code` | `.mcp.json` `type:"http"` accepted; no-`type` control is rejected |
| `install.skills_urls` | `cortexskills.org/{skill}/SKILL.md`, `index.json` CORS + cache + `text/markdown` exactly |
| `install.manifest_idempotent` | two runs byte-identical; missing `version` fails |
| `install.tools_doc` | generated `TOOLS.md` matches the registry; the `mcp` skill table block matches |
| `vibecode.recipe` | the seven-item acceptance demo passes with a builder agent |
