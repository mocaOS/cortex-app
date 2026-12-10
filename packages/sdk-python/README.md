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

```python
from cortex_memory.integrations.openai_agents import (
    CORTEX_MEMORY_POLICY, build_context_block, create_openai_agent_tools, openai_tool_specs,
)
tools = create_openai_agent_tools(profile)      # cortex_recall / cortex_remember / cortex_forget
system = CORTEX_MEMORY_POLICY + "\n\n" + build_context_block(tools["cortex_recall"](query="deploy cadence"))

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

## Tests

```bash
bun run test:py     # or:
python3 -m unittest discover -s packages/sdk-python/tests -p 'test_*.py' -v
```
