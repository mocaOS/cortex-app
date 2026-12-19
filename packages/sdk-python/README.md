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

- `CortexClient(base_url="http://127.0.0.1:8787", api_key=None, scope_id=None)`
  — the daemon's `/v1/*` surface: `health`, `record`, `assert_belief`, `recall`,
  `forget` (3–1000 character reason), `forget_by_source`, `forget_status`,
  `forget_abort`, `archive`, `unarchive`, `list_documents`, `evidence_by_source`,
  `graph_core`, `lookup_entity`, `search_communities`, `enrich`,
  `enrich_status`, `enrich_abort`, `stats`, `verify`, `create_scope`, `profile`.
- `CortexProfile(client, "name")` — the five verbs `remember` / `ingest` / `recall` /
  `forget` / `list` over the deterministic `scope:profile:<slug>`. `remember` strips
  reserved provenance keys (`assertedBy`, `AssertedBy`, `integrity`, …,
  case-insensitively) so trust can never be forged.

## Scopes — one scope, a subset, or the whole brain

Cortex v2 keeps exactly one boundary concept: the **scope**. Writes stay strictly
single-scope; reads may span one scope, a subset, or every scope the API key is
allowed to read (`cortex/multi-scope@1`).

```python
client = CortexClient()                                 # unpinned: reads span all authorized scopes
client.record("Deploys run on Fridays.")                # writes default to scope:private
client.record("Billing renews in March.", scope="scope:repo-billing")

client.recall("deploy cadence")                          # full authorized scope
client.recall("deploy cadence", scope="scope:repo-auth") # exactly one scope
client.recall("deploy cadence",                             # an explicit subset
              scope_ids=["scope:repo-auth", "scope:repo-billing"])
client.recall("deploy cadence", scope_ids="*")            # explicit wildcard
client.list_documents(scope_ids="*")
client.graph_core(scope_ids=["scope:repo-auth"])
client.lookup_entity("Vulcan Quartz", scope_ids="*")
client.search_communities("billing", scope_ids=["scope:repo-billing"])

pinned = CortexClient(scope="scope:team-platform")        # every read defaults to one scope
pinned.recall("deploy cadence")                           # -> scope:team-platform
pinned.recall("deploy cadence", scope_ids="*")            # an explicit argument still wins
```

- Omitting `scope`/`scope_ids` on a read of an **unpinned** client sends no scope
  restriction at all — the server searches every scope the caller is authorized
  to read and reports `scopesQueried`/`scopeFacets`. That is exactly the
  behaviour of `scope="*"`, without pretending the client knows the list.
- `scope_ids` accepts a sequence of ids, a comma-separated string, or `"*"`;
  duplicates are dropped in caller order. Query projections send it as the
  per-route contract (`scope=*` or `scopes=a,b`), recall as `scopeIds`.
- Passing a concrete `scope` **and** `scope_ids`, an empty `scope_ids=[]`, or a
  sequence through `scope` raises `CortexScopeError` — a `ValueError` that is
  also a `CortexError` with `code="invalid_request"` — before any request.
- Writes (`record`, `assert_belief`, `forget`, `forget_by_source`,
  `forget_abort`, `archive`, `unarchive`, `evidence_by_source`, `enrich`,
  `enrich_abort`) reject `"*"` and arrays: a mutation never fans out. They
  target the explicit scope, then the client's pinned scope, then
  `scope:private`.
- `CortexProfile` is **one named scope**: `profile.recall(...)` stays pinned to
  `scope:profile:<slug>` even on an unpinned client, and never widens.

A forget by `value` writes a value-keyed tombstone that blocks that exact content
from returning; a forget by `evidence_id`/`belief_id` retracts the record and
cascades through every belief that depended on it.

## Operations at scale — prefixes, jobs, archives, stats

A large self-hosted instance is maintained from the same client, one scope at a
time. Every write below rejects `scope="*"` and scope arrays locally (a
`CortexScopeError`, which is a `ValueError` and a `CortexError` with
`code="invalid_request"`) before an HTTP request is sent.

```python
client = CortexClient(scope="scope:team-platform")

# Recall narrowed by source, without widening the scope:
client.recall("deploy cadence", source_prefix="upload://runbooks/")
client.recall("deploy cadence", include_source_prefixes=["upload://runbooks/", "upload://wiki/"])
client.recall("deploy cadence", exclude_source_prefixes="upload://archive/")

# Forget a whole source prefix. Sync answers the published counts + evidence ids:
sync = client.forget_by_source(source_prefix="upload://legacy/", reason="bucket retired")
print(sync["matched"], sync["retracted"], sync["failed"], sync["evidenceIds"])

# ...or run it in the background and supervise the job (HTTP 202 under the hood):
job = client.forget_by_source(source_prefix="upload://legacy/", reason="bucket retired",
                              async_mode=True, crypto_shred=True, limit=5000)
client.forget_status(job_id=job["jobId"])   # status, processed, matched, retracted, failed
client.forget_status()                      # newest prefix-forget job of the pinned scope
client.forget_abort(job_id=job["jobId"])    # idempotent: status "aborted" or "idle"

# Archive keeps the signed row but takes it out of the active read set:
client.archive(evidence_id="ev_0001", reason="superseded")
client.archive(source_prefix="upload://runbooks/", reason="window closed", limit=500)
client.unarchive(evidence_id="ev_0001")
client.unarchive(source_prefix="upload://runbooks/", limit=500)

# Enrichment: preview first, then bound one large pass.
client.enrich(dry_run=True)                       # decision set + estimate, no mutation
client.enrich(chunks_per_call=4, max_batch_chars=12_000,
              max_cross_doc_pack_chars=9_000, long_document_trigger_chars=8_000,
              pack_windowed_docs=True, concurrency=3, force=False)
client.enrich(include_source_prefixes=["upload://runbooks/"],
              exclude_source_prefixes=["upload://runbooks/drafts/"])
client.enrich_abort()                             # abort the scope's running job

# Counts over the same scope projection every read uses:
client.stats()                                    # every authorized scope
client.stats(scope="scope:repo-auth")
client.stats(scope_ids=["scope:repo-auth", "scope:repo-billing"])
```

- `forget_by_source` sends `scope`, `sourcePrefix` and an optional
  `reason`/`limit` to `POST /v1/forget/by-source`; `cryptoShred` is sent only
  when `crypto_shred` is passed explicitly. A sync answer is the published
  `ForgetBySourceResult` (`matched`, `retracted`, `failed`, `evidenceIds`).
  `async_mode=True` adds `async: true`; both the sync 200 payload and the async
  202 payload are returned decoded and unchanged, so callers branch on
  `jobId`/`status` instead of an HTTP status they never see.
- `forget_status` / `forget_abort` and `enrich_abort` name one job by `job_id`,
  or fall back to the (single) write scope. A wildcard or array scope is
  rejected before the request.
- `archive` posts `POST /v1/archive` for one `evidence_id` and
  `POST /v1/archive/by-source` for one `source_prefix`; `unarchive` posts
  `POST /v1/unarchive`. Exactly one target is required, a wildcard
  `source_prefix="*"` is rejected, and `reason` is validated against the same
  3–1000 character rule as `forget`.
- `stats` sends `GET /v1/stats` with `scope=…` for one scope, `scopes=a,b` for
  an explicit subset, or no restriction at all for every authorized scope (a
  pinned client defaults to its own scope).
- Every new parameter is optional. A call that names none of them sends exactly
  the request body an older `mocaos-cortex` sent, so upgrading is safe.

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
# Optional: one recall across several scopes (list of ids, or "*" for every authorized scope).
tools["cortex_recall"](query="deploy cadence", scope_ids=["scope:repo-auth", "scope:repo-billing"])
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
# Widen one injection to several scopes (list of ids, or "*" for all authorized):
messages = callback.inject_memory_context(messages, scope_ids=["scope:repo-billing"])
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
hits = memory.search("renewal quarter", scope_ids="*")  # search every authorized scope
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
tools["cortex_recall"](query="refund window", scope_ids=["scope:repo-billing"])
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
(`2.1.2` → `2.0.2`) in `pyproject.toml` and `cortex_memory/client.py`
(`SDK_VERSION`) in lockstep before uploading.

## Tests

```bash
bun run test:py     # or:
python3 -m unittest discover -s packages/sdk-python/tests -p 'test_*.py' -v
```
