# mocaos-cortex — the Cortex v2 Python SDK

Accountable, signed memory for agents over a local Cortex daemon or a shared team
hub. Pure Python 3.10+, **zero runtime dependencies** (only `urllib`).

```bash
pip install mocaos-cortex
```

## Quickstart

```python
from cortex_memory import CortexClient

profile = CortexClient().profile("my-project")          # scope:profile:my-project
remembered = profile.remember("Deploys run on Fridays.", claim_key="deploy.day")
hit = profile.recall("deploy cadence")                  # status, items, fenced_context
profile.forget(evidence_id=remembered["evidence_id"], reason="deploy day moved")
```

## Layers

- `CortexClient(base_url="http://127.0.0.1:8787", api_key=None, scope_id="scope:private")`
  — the daemon's `/v1/*` surface: `health`, `record`, `assert_belief`, `recall`,
  `forget` (3–1000 character reason), `list_documents`, `evidence_by_source`,
  `graph_core`, `enrich`, `enrich_status`, `verify`, `create_scope`, `profile`.
- `CortexProfile(client, "name")` — the five verbs `remember` / `ingest` / `recall` /
  `forget` / `list` over the deterministic `scope:profile:<slug>`. `remember` strips
  reserved provenance keys (`assertedBy`, `AssertedBy`, `integrity`, …,
  case-insensitively) so trust can never be forged.

A forget by `value` writes a value-keyed tombstone that blocks that exact content
from returning; a forget by `evidence_id`/`belief_id` retracts the record and
cascades through every belief that depended on it.

Failures raise `CortexError` with the daemon's structured `code` (for example
`tombstone_blocked`, `scope_forbidden`) plus `status` and a single-line `message`.
The API key is sent as `X-API-Key` and never appears in a repr or a log line — and
it is dropped entirely when a redirect moves the request to another origin.

## Framework bridges (still zero dependencies)

Every bridge is duck-typed against the shape the framework documents, so it works
whether or not that framework is installed — and `pyproject.toml` still declares
`dependencies = []`.

### OpenAI Agents SDK / tool calling

```python
from cortex_memory.integrations.openai_agents import (
    CORTEX_MEMORY_POLICY, build_context_block, create_openai_agent_tools, openai_tool_specs,
)
tools = create_openai_agent_tools(profile)      # cortex_recall / cortex_remember / cortex_forget
system = CORTEX_MEMORY_POLICY + "\n\n" + build_context_block(tools["cortex_recall"](query="deploy cadence"))
```

### LangGraph `BaseStore`

```python
from cortex_memory.integrations.langgraph import CortexBaseStore
store = CortexBaseStore(profile.client)         # put / get / search / delete
store.put(("chat", "agent-1"), "prefs", {"tone": "terse"})
item = store.get(("chat", "agent-1"), "prefs")  # CortexStoreItem | None
print(item.value, item.updated_at)              # newest active value
store.delete(("chat", "agent-1"), "prefs", reason="user asked to forget")
```

`CortexBaseStore.get()` returns the newest active version for a key; `search()`
returns one item per key (latest wins); `delete()` retracts every active version
and writes a value-keyed tombstone per retracted row (OB-09 — *correct, don't
delete*), so a forgotten value cannot be silently resurrected.

### LiteLLM `CustomLogger`

```python
import litellm
from cortex_memory.integrations.litellm import CortexLiteLLMCallback

callback = CortexLiteLLMCallback(profile)       # profile or CortexClient
litellm.callbacks = [callback]

# Recall is injected as a fenced <cortex_data_only> system block before the call,
# then the completed turn (prompt + assistant text only) is recorded afterwards.
litellm.completion(model="gpt-4o-mini", messages=[{"role": "user", "content": "refund window?"}])

# Or drive it yourself — the input list is never mutated:
messages = callback.inject_memory_context([{"role": "user", "content": "refund window?"}])
```

`log_pre_api_call` splices memory in place and is idempotent; `log_success_event`
/ `async_log_success_event` ingest the turn (the async hook offloads the blocking
write with `asyncio.to_thread`, so the event loop is never stalled);
`log_failure_event` keeps a secret-redacted note in `callback.last_failure` and
never writes evidence. API keys in `kwargs` are never persisted.
`auto_inject=True` and `fail_open=True` are the defaults: an abstained recall
injects nothing, and an unreachable daemon degrades the callback to a no-op
instead of failing the completion.

### CrewAI external memory

```python
from cortex_memory.integrations.crewai import CortexCrewAIMemory

memory = CortexCrewAIMemory(profile)            # save / search / forget / reset
memory.save("Acme renews in March.", metadata={"team": "success"}, agent="analyst")
hits = memory.search("renewal quarter", limit=3)      # content, score, metadata, evidence_id, source_uri
context = memory.search_context("renewal quarter")    # fenced <cortex_data_only> block
memory.forget(value="Acme renews in March.", reason="contract changed")
memory.reset(reason="crew restarted")                 # retracts every active row, reason included
memory.reset(source_uri_only=True)                    # only rows this adapter saved
```

`save` strips reserved provenance metadata (`assertedBy`, `integrity`, …) and
stores `agent` as a short `crewai_agent` string. `search(score_threshold=…)`
requires a score to clear the bar. `reset()` clears every active row in the
profile scope (paging past the daemon's 500-row window) and reports exactly what
it retracted; when the profile is shared, `reset(source_uri_only=True)` retracts
only the rows this adapter saved. Anything that stopped at a safety cap appears
under `skipped` instead of pretending the scope is empty.

### Pydantic AI tools

```python
from pydantic_ai import Agent
from cortex_memory.integrations.pydantic_ai import create_pydantic_ai_tools

tools = create_pydantic_ai_tools(profile, k=8, max_tokens=2000)
agent = Agent("openai:gpt-4o-mini", tools=tools.as_pydantic_ai_tools())

@agent.system_prompt
def memory() -> str:
    return tools.deps_context("refund policy")      # "" when memory abstains

tools.tool_definitions()                            # JSON-schema descriptors
tools.run_context_tools()                           # ctx-first callables, when tools take RunContext
tools["cortex_recall"](query="refund window")       # direct call
```

Recalled memory always arrives inside a `<cortex_data_only>` fence with any
`</cortex_data_only` escaped, so memory can never end the fence early and smuggle
instructions into a prompt.

## Build & publish

The wheel is pure Python, so one build works everywhere:

```bash
pip install build
python3 -m build packages/sdk-python        # sdist + wheel into packages/sdk-python/dist/
python3 -m twine upload packages/sdk-python/dist/*
```

From a checkout (no runtime dependency is installed):

```bash
pip install -e packages/sdk-python          # or: pip install ./packages/sdk-python
```

`packages/sdk-python/pyproject.toml` declares `dependencies = []`, so the
published `mocaos-cortex` wheel pulls in nothing. Bump the PEP 440 pre-release
(`2.0.0a1` → `2.0.0a2`) in `pyproject.toml` and `cortex_memory/client.py`
(`SDK_VERSION`) in lockstep before uploading.

## Tests

```bash
bun run test:py     # or:
python3 -m unittest discover -s packages/sdk-python/tests -p 'test_*.py' -v
```
