# 14 — Modular Tiers and Parallel Enrichment

**Status:** normative for the 4-tier ladder, the environment contract, the three-phase parallel
enrichment pipeline, the 3-light operator surface and the 4-tier benchmark protocol.

**Depends on:** [`03`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md) (arms, PPR, `embedder_id`/`dim`),
[`08`](./08-ROADMAP-AND-BENCHMARKS.md) (40-test gate), [`09`](./09-MODELS-AND-MULTIMODAL.md) (four
roles), [`10`](./10-PRODUCT-SHAPE-AND-KG-STACK.md) (anti-scope, `arch.env_budget`),
[`12`](./12-BENCHMARKS-AND-CONVERGENCE.md) (six-pillar suite), [`13`](./13-UX-AND-OPERATOR-WORKFLOW.md)
(`/health`, `/ui`). Keywords MUST / MUST NOT / SHOULD follow RFC 2119.

## 0. One paragraph

Cortex v2 is **one engine with four configurations of trust**, not four products: the same SQLite
schema, five retrieval arms, `WriteGateway`, 40-test gate and `/v1/*` routes run at every tier; only
the configured model roles differ. Each step up is an **environment edit** — never a migration, a
re-upload or a re-index — and each step down leaves derived artifacts and provenance intact. Two
invariants keep this honest: (1) a tier change MUST NOT alter the schema, rewrite evidence or
invalidate a tombstone, and the 40-test gate passes at all four tiers; (2) capability is **reported,
not implied** — `/health`, `cortex models`, `stats.models` and the `/ui` header MUST agree.

## 1. The Modular 4-Tier Ladder

| Tier | Adds | Write-path inference | Marginal cost | Header lights |
|---|---|---|---|---|
| **A** Basic | FTS5 + zero-LLM Auto-KG + HippoRAG-2 PPR + built-in CPU reranker | none | 0 keys, 0 sockets | `[🟢 Rerank (CPU)] [⚪ Embeddings] [⚪ LLM Graph]` |
| **B** Improved | dedicated GPU reranker over `/v1/rerank` | none | 15–250 ms per opted-in recall | `[🟢 Rerank (GPU)] [⚪ Embeddings] [⚪ LLM Graph]` |
| **C** Embeddings | dense / multimodal vectors | embed on write (optional) | embed tokens + one backfill | `[🟢 Rerank] [🟢 Embeddings] [⚪ LLM Graph]` |
| **D** Full | parallel LLM graph + belief ingestion | background, non-blocking | ingest tokens, bounded by concurrency | `[🟢 Rerank] [🟢 Embeddings] [🟢 LLM Graph (32x)]` |

The `(32x)` is the count actually configured (`CORTEX_INGEST_CONCURRENCY=32` → `32x`, `2` → `2x`), so
the light never claims throughput the box does not have.

### 1.1 Tier A — Basic (CPU-only, zero keys)

The shipped default and the only tier that MUST work with the network unplugged: SQLite FTS5 BM25 +
the zero-LLM structural extractor (doc 10 §2.2.1) + HippoRAG-2 PPR + a **built-in CPU cross-feature /
ONNX reranker**, on by default via `CORTEX_RERANK_MODEL=cpu`. It is a **reordering** stage only: it
MAY reorder the fused head (≤ 30 candidates) and MUST NOT add, drop or rescue a candidate below the
abstention gate. It opens zero sockets (`stats.models.egress.nonLoopback == []`) and reads no API key,
so "rerank off" is the surprising state: disabling it shows `[⚪ Rerank]` plus a `rerank_disabled`
stats line. Extraction is structural — `co_occurs` is relatedness, never synonymy (doc 10 §2.2.2) —
so a cold scope is strong keyword search over a real entity graph: Tier A working as designed.

### 1.2 Tiers B–D — the three additive steps

- **Tier B, dedicated reranker.** `CORTEX_RERANK_MODEL=<model>` moves rerank to
  `POST {base}/rerank`. It is the cheapest quality step because it costs **zero ingest latency and
  zero ingest cost**: nothing is embedded, extracted or rewritten, so an existing Tier A database
  upgrades **instantly and in place**, and reverting is deleting one variable. The light flips to
  `Rerank (GPU)` only after a successful probe; a failing endpoint shows `[🟠 Rerank (degraded)]`,
  falls back to the CPU reranker and records `stats.models.rerank.fallback`.
- **Tier C, embeddings.** `CORTEX_EMBEDDING_MODEL=<model>` (remote) or `CORTEX_EMBEDDER=<onnx-preset>`
  (CPU) adds arm 2 and unlocks what lexical retrieval cannot reach: **conceptual paraphrase**,
  **cross-lingual retrieval**, and **multimodal recall** via a VL embedder (doc 09 §5). A parallel
  `POST /v1/reembed` walks stored evidence in bounded batches, writes vectors **beside** the existing
  rows, and flips the scope's active `embedder_id` only when the batch completes — clients re-send
  nothing. Because vectors carry `embedder_id` + `dim`, old and new spaces are never compared
  (`embedder_mismatch`) and recall does not degrade mid-backfill. Progress is a live `embedded /
  total, skipped, errors` count in `/ui`; the job is idempotent and resumable.
- **Tier D, parallel ingestion.** `CORTEX_INGEST_MODEL=<model>` plus `CORTEX_INGEST_CONCURRENCY`:
  **default `2`** for laptops and rate-limited hosted APIs, **`16`–`64`** for a local vLLM/LiteLLM GPU
  server. Enrichment is **non-blocking** background work started by `POST /v1/enrich` or
  `CORTEX_AUTO_ENRICH=on`; a write MUST NOT wait on an ingest model, because the Tier A graph is
  already readable in milliseconds. Concurrency is the operator's explicit throughput/rate trade: the
  engine MUST NOT exceed it and MUST checkpoint per chunk so a crash resumes rather than restarts.

### 1.3 Upgrade and downgrade semantics

Upgrade is setting variables and (Tier C) starting a backfill: no restart-with-migration, schema bump,
export/import or client re-upload. Downgrade is unsetting variables: vectors stay under their
`embedder_id`, LLM nodes/edges stay with their claim sets, and the affected arm reports `skipped` with
a reason (`embedding_unconfigured`, `ingest_unconfigured`), making a later re-upgrade instant.

## 2. Radical Environment Configuration Simplicity

v1 exposed 100+ knobs. The ladder MUST stay inside the `arch.env_budget` tripwire: **≤ 24 `CORTEX_*`
variables, zero required config file, no semantic flag without a documented default** (doc 10 §1.2).

### 2.1 Shared provider inheritance

`CORTEX_LLM_BASE_URL` and `CORTEX_LLM_API_KEY` are set **once** and inherited by
`CORTEX_EMBEDDING_MODEL`, `CORTEX_RERANK_MODEL` and `CORTEX_INGEST_MODEL`. Resolution is strict and
total: a role-specific `CORTEX_<ROLE>_BASE_URL`/`_API_KEY` wins, else the shared pair applies, else
the role is **OFF**. Absent means absent — an unset endpoint MUST NOT fall back to a vendor URL and an
unset key MUST NOT be sent as an empty bearer — and a model set with no resolvable endpoint is a
startup error (`role_endpoint_missing`). Keys are read from env only, never logged or echoed in
`/health` (host labels only).

### 2.2 Zero dimension footguns

- **Auto-detect on first embed.** The dimension is learned from the first successful `/embeddings`
  response and stamped into `embedder_id`/`dim`, and `dimensions` is omitted from the request unless
  `CORTEX_EMBEDDING_DIM` is set — which makes fixed-dimension models (e.g. a 2048-d VL embedder such
  as Qwen3-VL-Embedding) work with no operator arithmetic.
- **Explicit dim is a contract, not a resize.** With `CORTEX_EMBEDDING_DIM` set, a mismatch is
  `embedding_dim_mismatch`; the engine never pads, truncates or projects an unannounced dimension.
- **Client-side guard.** Inputs are bounded at **20,000 characters** before the request, split on
  sentence boundaries and sent per the role contract — never truncated mid-token, never silently
  dropped; a guard trip is recorded (`input_truncated` / `input_chunked`).

### 2.3 Automatic thinking-off JSON mode

Hybrid reasoning models burn output budget on chain-of-thought before emitting extractor JSON. Every
structured-JSON call (ingest, decision, alias merge, community summary) MUST disable thinking with
whichever knob the endpoint speaks: `{"reasoning_effort": "none"}` or
`{"chat_template_kwargs": {"enable_thinking": false}}`. The knob is discovered once per endpoint and
cached; if the server rejects it (4xx naming an unknown parameter) the client retries **once** and
remembers the endpoint lacks support — a 4xx is never retried twice, a 2xx never at all. The mode is
stamped in builder provenance (`builder.thinking: "off" | "unsupported"`), because a thinking-induced
JSON failure is a different bug from a bad prompt.

### 2.4 The complete variable budget

The ladder retires v1-style per-role triplets and the boolean `CORTEX_RERANK`, landing at exactly 24:

| Group | Variables |
|---|---|
| Core | `CORTEX_URL`, `CORTEX_API_KEY`, `CORTEX_SCOPE`, `CORTEX_REQUIRE_API_KEY`, `CORTEX_EMBEDDER` |
| Shared provider | `CORTEX_LLM_BASE_URL`, `CORTEX_LLM_API_KEY` |
| Roles | `CORTEX_EMBEDDING_MODEL`, `CORTEX_EMBEDDING_DIM`, `CORTEX_RERANK_MODEL`, `CORTEX_INGEST_MODEL`, `CORTEX_INGEST_CONCURRENCY`, `CORTEX_DECISION_MODEL`, `CORTEX_AUTO_ENRICH` |
| Per-role overrides | `CORTEX_EMBEDDING_BASE_URL`, `CORTEX_EMBEDDING_API_KEY`, `CORTEX_RERANK_BASE_URL`, `CORTEX_RERANK_API_KEY`, `CORTEX_INGEST_BASE_URL`, `CORTEX_INGEST_API_KEY` |
| Operational | `CORTEX_MODEL_TIMEOUT_MS`, `CORTEX_MODEL_MAX_RETRIES`, `CORTEX_MEDIA_MAX_BYTES`, `CORTEX_MEDIA_STRIP_EXIF` |

Retired and accepted as documented aliases for one minor version (`cortex models` prints
`deprecated_env`): `CORTEX_RERANK` (now `CORTEX_RERANK_MODEL=cpu|off|<model>`), `CORTEX_BUILDER_*`
(now `CORTEX_INGEST_*`) and `CORTEX_DECISION_BASE_URL`/`_API_KEY` (now the shared pair).

## 3. Scalable 3-Phase Parallel LLM Enrichment and Provenance Conservation

Enrichment is the Tier D path. It MUST run **after** the write commits, in the background, and MUST be
safe to kill and resume at any point. No phase may run ahead of the data it depends on.

### 3.1 Phase 1 — parallel chunk extraction

`concurrency` workers pull batches of **1–3 chunks from the same source document** per prompt
(same-document batching keeps pronoun and alias context). Work is tracked in `enrichment_state`
keyed by `(evidence_id, content_hash)`; the producing `model_id` is stored beside it but is not part
of the skip key. A re-run after a document edit or a crash therefore processes **only new or changed
chunks**; unchanged chunks count `skipped`, never re-billed, and swapping the ingest model does not
re-queue them on its own.
Each batch returns strict JSON with **typed entities** (`Person`, `Organization`, `Work`, `Product`,
`Concept`, `Event`, `Technology`, `Location`) carrying a terse grounded description and verbatim
aliases; **directed typed relations** (`FOUNDED`, `CREATED_BY`, `COLLECTED`, `HOSTS`,
`COLLABORATES_WITH`, `USES`, `PART_OF`, `DISCUSSES`) anchored to those entities; and **quote-verified
atomic beliefs**, each with a verbatim quote and written through `assertBelief`, never as prose — a
non-verbatim quote rejects only its operation (`quote_not_verbatim`), never the batch. Every
node/edge stores `source_evidence_ids_json` and configured `builder_model`, `builder_endpoint`,
`prompt_hash` and the producing `content_hash`, never values parsed from model output; a model's
maximum authority remains **demotion** (doc 09 §1).

### 3.2 Claim-set provenance conservation

Entities and relations store their support as a **claim set**, not one parent. `forget()` (or a
document update superseding a chunk) removes that evidence id from every affected
`source_evidence_ids_json` and deletes an LLM-derived node/edge **only when zero supporting active
evidence ids remain**. If three documents mention the same organization, forgetting one leaves the
entity, its description and remaining citations intact — only its exclusive claims disappear. This is
the record cascade's "correct once, corrected everywhere" property applied to claim sets, and it
keeps one deletion from collapsing a hub node four other documents still support.

### 3.3 Phase 2 — alias resolution and noise pruning

Alias-equivalent entities (`"MOCA"` ↔ `"Museum of Crypto Art"`) merge when established by a cited
`merge_entities` belief or exact normalised-key match (doc 10 §2.2.2) — never by string similarity
alone — and the merge **rewires edges** and unions claim sets, so no provenance or edge is lost.
`lookupEntity()` and `recall()` resolve an alias and return the canonical id with the matched alias,
so either name lands on one node. Separators, bare captions, metadata lines and single-token
non-entities are pruned deterministically before promotion, each with an attributable `noise_reason`.

### 3.4 Phase 3 — parallel community summarisation

Deterministic label propagation (fixed seed, tie-break by node id) partitions entities into
communities, then clusters are summarized **in parallel** across the same concurrency pool. Each
digest stores a title and thematic summary in `community_summaries`, a governed `kind: "community"`
belief citing ≥ 1 evidence per member claim (`derived_from` strict to member evidence, weak to member
entities, `integrityLevel = min(parents)`), and **MemoRepair lineage** — the predecessor digest id and
the edge delta that triggered the rebuild — so a later cascade withdraws or rebuilds exactly that
digest from surviving support. Recompute is incremental (edge delta > 5% or daily, doc 10 §2.4), a
full rebuild is a `custom` job, and a community NEVER mixes scopes.

### 3.5 Enrichment acceptance (targets with positive controls)

Acceptance is a target plus a positive control: (E1) a re-run after a kill processes 0 unchanged
chunks and 0 duplicate beliefs, while a changed chunk re-extracts exactly once; (E2) 100% of
committed beliefs carry a verbatim quote, while a planted paraphrase rejects only its operation and a
verbatim quote in a noisy chunk still commits; (E3) forgetting 1 of N supporters keeps the entity with
N−1 citations (N=1 deletes, N=2 keeps); (E4) a merge keeps the union of evidence ids and edges and
both surfaces resolve to it, while a non-alias pair never merges. Recall p95 MUST stay ≤ 1.15× the
idle tier at full concurrency, and throughput MUST scale (2 → 16 improves wall-clock ≥ 0.6× `[target]`).

## 4. Minimal 3-Light `/ui` and Reproducible 4-Tier Benchmarking

### 4.1 The `/health` capabilities contract

`GET /health` exposes a `capabilities` object that is the single source of truth for the lights:

```json
{ "capabilities": {
    "rerank":     { "on": true,  "kind": "cpu", "model": "cortex-rerank-cpu@1" },
    "embeddings": { "on": false, "kind": "off", "backfill": { "running": false } },
    "llmGraph":   { "on": true,  "concurrency": 32, "enrich": { "done": 812, "total": 902 } },
    "tier": "D" } }
```

`Rerank` ← `capabilities.rerank.on`, `Embeddings` ← `capabilities.embeddings.on`, `LLM Graph` ←
`capabilities.llmGraph.on`. A light MUST NOT be inferred from a route existing or a model name being
set: it reflects a **successful probe or a completed artifact**, so a down endpoint reads
`[🟠 degraded]`, not a false green.

### 4.2 One-click actions with live progress

`/ui` exposes exactly two capability actions, consistent with doc 13's progressive disclosure:
**`Enrich graph`** (`POST /v1/enrich`) and **`Backfill embeddings`** (`POST /v1/reembed`). Both are
non-blocking (a job id returns; the page streams `{done, total, skipped, errors, state}`), idempotent
and resumable (a second click re-attaches), and honest on completion (`done + skipped + errors ==
total`, errors carrying reason codes). `Enrich graph` names the missing variable when
`CORTEX_INGEST_MODEL` is unset; `Backfill embeddings` needs an embedding role. `/ui` stays a zero-build
inspector: deleting `apps/inspector` leaves the engine, MCP and SDK intact.

### 4.3 The 4-tier benchmark protocol

Every capability claim publishes a **4-tier matrix**, never a single headline number
(`claims.publish_matrix`), on the same fixtures and hardware record:

| Dataset | What it measures | Primary metric |
|---|---|---|
| MuSiQue | multi-hop QA | answer accuracy / Recall@5 |
| 2WikiMultiHopQA | cross-document multi-hop | answer accuracy / Recall@5 |
| BEIR SciFact | scientific retrieval | NDCG@10 |
| LongMemEval | long-context memory over sessions | QA accuracy |
| GraphRAG-Bench (global) | global sensemaking / community digests | pass rate with citations |
| ForgetEval / GateMem | deletion and governance | stale-answer rate (must be 0) |

Each cell records **accuracy, ingest throughput (docs/s, tokens/s), query p50/p95 latency, storage
footprint (bytes/belief, DB size) and token usage (input/output)** at Tiers A/B/C/D, naming the
`embedder_id`, `builder_model`, concurrency and hardware. A release note MUST cite the matrix by
commit and MUST print every loss; if run-to-run spread exceeds the margin, the cell is a tie (doc 12's
stopping rule). **Definition of done:** a fresh install is Tier A with a green CPU rerank light and
zero sockets, one rerank model reaches Tier B with no re-index, one backfill reaches Tier C without a
re-upload, an ingest model plus concurrency reaches Tier D, unsetting each variable returns to the
prior tier with artifacts intact, `arch.env_budget` reports ≤ 24, and all six datasets are committed
with losses.
