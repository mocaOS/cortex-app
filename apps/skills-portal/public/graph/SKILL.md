---
name: graph
version: "2.0.0"
description: Trace a Cortex claim to its sources, find an evidence path between entities, inspect competing beliefs, or preview which conclusions survive a correction. Use for graph exploration, lineage and enrichment.
category: features
status: active
license: Apache-2.0
---

# Graph — The Cortex v2 Knowledge Graph

Cortex v2 stores a **bipartite evidence↔entity↔belief graph**, not a property graph of
documents and chunks. Evidence nodes are immutable receipts. Belief nodes are claims with
standing, clocks, and a derivation DAG. Entity nodes are resolution targets shared by
both. Relation and procedure beliefs connect entities.

```
Evidence ──mentions──▶ Entity ◀──mentions── Evidence
    │                    ▲  ▲                    │
    └──derived_from──▶ Belief ──about───────────┘
                         │
                    derived_from[]
                         ▼
                Belief / Evidence (lineage)
```

## Trace a relationship

Use `cortex_recall` first for a factual question. If the user asks how two
entities connect, check for `paths` in `cortex_graph` and pass both endpoints
in a single scope:

```text
cortex_graph({"mode":"paths","scope_id":"scope:private","from":"Build","to":"Release","max_hops":2,"max_paths":3})
```

Compare `shortest_path` with `highest_support_paths`. For each edge cite its
`evidenceId`, `quote` and `locator` where available. State the weakest link.
Co-occurrence alone establishes neither a dependency nor decision authority.
If the mode is unavailable, report the limitation; a `neighborhood` can suggest
leads but does not verify a path. A bounded search can miss a connection.

## Graph concepts

1. **There is no `Document`/`Chunk`/`Community` node family any more.** Communities are a
   belief kind (`community`), summaries are a belief kind (`summary`), and chunks are
   gone. Do not query `HAS_CHUNK` or `MENTIONS` from a document.
2. **Edges are not all equal.** A derivation edge has `edge_strength: "strict" | "weak"`.
   Strict edges propagate invalidation; weak edges inform ranking. Traversals that ignore
   this over-retract or under-correct.
3. **PageRank here is HippoRAG-2 personalized PageRank, undirected, damping 0.5**, with
   specificity-weighted entity seeds (`1 / max(1, evidenceDegree)`) and passage seeds at
   `0.05 × denseScore`. It runs over a **bounded 2-hop ego-graph** (≤ 24 seed items, ≤ 8
   seed entities, ≤ 24 expanded entities, ≤ 180 nodes, ≤ 480 edges), not the whole store.
   It is a recall arm, not a "graph score" you can tune freely.
4. **Standing is a property of a belief, never of a node type.** The same entity can be
   mentioned by accepted and contested beliefs.
5. **`as_of` is bi-temporal.** `valid_at` is when the claim was true in the world;
   `recorded_at` is when Cortex learned it. Filtering on one and reading the other is how
   audits go wrong.
6. **Forgetting is not deletion of a node.** It is a tombstone plus a MemoRepair cascade.
   The node remains for lineage; its standing and validity change.
7. **LLM enrichment is background work with claim sets.** `POST /v1/enrich` returns a job
   id; a write never waits on an ingest model, and forgetting one document does not delete
   a shared entity — it removes only that evidence id from the entity's claim set.

## Read the graph

Use the intended scope and the exact belief ID from recall. For a local CLI:

```bash
cortex graph checkout --depth 2 --scope scope:private --json
cortex graph --why "$BELIEF_ID" --scope scope:private --json
```

For canonical MCP:

```text
cortex_graph({"mode":"neighborhood","entity":"checkout","scope_id":"scope:private","depth":2,"limit":20})
```

`nodes` carry IDs, types and labels; `edges` identify the endpoints and relation.
Check `truncated` before claiming complete coverage. Use the **Lineage** step
below for a belief's supporting records. In recall results, `source_class`
describes the source (e.g. `web_page`), `integrity_level` its trust (e.g.
`untrusted_external`), and `standing` the policy status of a belief. Report
contested alternatives together. A graph label is not an evidence quote.

## Interactive graph surfaces

The explorer loads a bounded graph. Building it is a write; the other four
routes below are reads. For inspection, start with the read routes.

- **Uncapped Auto-KG promotion — `POST /v1/graph/build`.** Lifts every clean
  auto-extracted entity name and every co-occurrence pair at or above
  `minCooccurrence` (default `2`) into `entities`/`relations`. Omit `maxEntities` and
  `maxRelations` to promote the whole scope; set them only when you want a smaller
  slice. Idempotent, batched SQL, no LLM. Role: `ingest`.
- **Fast core subgraph — `GET /v1/graph/core?scope=&limit=120&connectedOnly=true`.**
  Top entities by relation degree (`docFreq` tiebreaker), all edges between them, and
  lightweight counters. `limit` caps at 500; `connectedOnly=true` drops isolated nodes
  so the canvas draws real weighted edges instead of disconnected dust.
- **Lazy neighborhood — `GET /v1/graph/neighborhood?scope=&entityId=|entity=&limit=30&existingIds=`**
  One-hop expansion around one node: its metadata, top connected neighbours, weighted
  edges (including cross-edges to `existingIds` already on the canvas), and up to 8
  diverse source documents with snippets.
- **Entity lookup — `GET /v1/graph/entity?scope=&q=&limit=&neighborLimit=&evidenceLimit=`**
  Indexed search: exact match first, then substring, ordered by `docFreq`; returns
  neighbours plus diverse evidence passages.
- **Community search — `GET /v1/graph/communities/search?scope=&q=&limit=`** Memoized
  thematic clusters with `id`, `label`, `size`, `cohesion`, `entityNames`, `evidenceIds`.

```bash
curl "http://127.0.0.1:8787/v1/graph/core?scope=scope:private&connectedOnly=true&limit=120"
curl "http://127.0.0.1:8787/v1/graph/neighborhood?scope=scope:private&entity=checkout"
```

The core response targets `< 60 KB` and `< 100 ms` on a 50k-entity / 500k-relation
graph; the neighborhood targets `< 30 ms`. Both are SQL-selected, so a large scope never
crosses the JS bridge just to be sorted in memory.

## Parallel LLM enrichment (Tier D)

Auto-KG is deterministic and zero-LLM. For requested LLM enrichment, check the
configured `CORTEX_INGEST_MODEL`, approved endpoint and cost. Preview with
`POST /v1/enrich {"scope":"scope:private","dryRun":true}` before starting a job:

```bash
# non-blocking: returns { jobId, scopeId, concurrency, mode, status: "running" }
curl -X POST http://127.0.0.1:8787/v1/enrich \
  -H "X-API-Key: $CORTEX_API_KEY" \
  -H "Content-Type: application/json" -d '{"scope":"scope:private","mode":"full"}'

# poll by job id (or ?scope= for the latest job)
curl "http://127.0.0.1:8787/v1/enrich/status?jobId=enrich_01H"
```

`CORTEX_AUTO_ENRICH=on` fires the same job after each completed ingest. `mode: "communities"`
rebuilds only phase 3; the default `"full"` runs all three. A second `POST` while a job is
running re-attaches (`alreadyRunning: true`) instead of starting a duplicate. Status reports
`phase`, `totalChunks`, `processedChunks`, `skippedChunks`, `failedChunks`, token counts and
current `counts` (`entities`, `relations`, `communitySummaries`).

### Phase 1 — parallel chunk extraction

`concurrency` workers pull batches of 1–3 chunks from the **same source document** per prompt,
so pronoun and alias context survives the batching. Each batch returns strict JSON: typed
entities (`Person`, `Organization`, `Work`, `Product`, `Concept`, `Event`, `Technology`,
`Location`) with a terse grounded description and verbatim aliases, directed typed relations
(`FOUNDED`, `CREATED_BY`, `COLLECTED`, `HOSTS`, `COLLABORATES_WITH`, `USES`, `PART_OF`,
`DISCUSSES`) anchored to those entities, and atomic beliefs with verbatim quotes written
through `assertBelief`. A non-verbatim quote rejects only its operation
(`quote_not_verbatim`), never the batch.

Work is tracked in `enrichment_state` keyed by `(evidence_id, content_hash)` — the producing
`model_id` is stored beside it, but is not part of the skip key. A re-run after a crash or a
document edit therefore processes only new or changed chunks; unchanged chunks count `skipped`
and are never re-billed, and swapping the ingest model does not re-queue them. Every node and edge stores its
`source_evidence_ids_json` plus the `builder_model`, `builder_endpoint` and producing
`content_hash` — never values parsed from model output.

### Phase 2 — alias resolution and noise pruning

`entity_aliases` maps each normalised surface form to one canonical entity. Aliases merge when
established by a cited `merge_entities` belief or an exact normalised-key match — never by string
similarity alone — and a merge **rewires edges** and unions claim sets, so no edge or provenance is
lost. `lookupEntity()` and `recall()` resolve either name to the canonical id and report the matched
alias, so `"MOCA"` and `"Museum of Crypto Art"` land on one node. Separators, bare captions,
metadata lines and single-token non-entities are pruned deterministically with an attributable
`noise_reason`.

### Phase 3 — parallel community summarisation

Deterministic label propagation (fixed seed, ties broken by node id) partitions entities into
communities, then the clusters are summarised across the same concurrency pool. Each digest is a
`community_summaries` row — `title`, thematic `summary`, `entityNames`, `evidenceIds`, `size`,
`cohesion` — **and** a governed `kind: "community"` belief citing at least one evidence id per
member claim (`derived_from` strict to member evidence, weak to member entities,
`integrityLevel = min(parents)`). MemoRepair lineage records the predecessor digest and the edge
delta that triggered a rebuild, so a later retraction withdraws or rebuilds exactly that digest
from surviving support. Recompute is incremental (edge delta > 5% or daily); a full rebuild is a
custom job, and a community never mixes scopes.

### Claim-set provenance across `forget()`

Entities and relations store support as a **claim set**, not one parent. `forget()` (or a document
update that supersedes a chunk) removes that evidence id from every affected
`source_evidence_ids_json` and deletes an LLM-derived node or edge only when **zero** supporting
active evidence ids remain. If three documents mention the same organisation, forgetting one keeps
the entity, its description and the other two citations; only its exclusive claims disappear.
With one supporter the node is deleted; with two it survives with one citation.

## Personalized PageRank in recall

The graph arm runs only during recall, fused with the other four arms:

1. Seed entities come from the query's resolved mentions, weighted by specificity
   `1 / max(1, evidenceDegree)` so a hub entity cannot dominate.
2. Passage seeds are the top dense hits, weighted `0.05 × denseScore`.
3. Power iteration runs undirected with `d = 0.5`, tolerance `1e-6`, max 20–30 iterations —
   sub-millisecond on the bounded ego-graph.
4. Scores are fused with RRF (`k = 60`) alongside BM25, dense, temporal, and scope arms.

### Why the ego-graph is pruned, and how

The graph arm never walks the full scope. It expands **two hops** from the matched entities
and the top FTS/vector candidates, using only indexed lookups on `entity_links`,
`relations` and `derivations`, under hard caps:

```
seed items ≤ 24        seed entities ≤ 8       expanded entities ≤ 24
nodes ≤ 180            edges ≤ 480            link rows per query ≤ 120
```

That bound is what keeps PPR under ~2 ms even at 100k rows and makes it deterministic: the
same scope and query always produce the same seed set, the same graph and the same scores.
Two agents asking the same question get the same ranking. A dense scope degrades by
*omitting* distant nodes, never by timing out. The `depth` you pass to `cortex_graph` is a
separate read knob; it does not widen these recall caps.

The entity side of the graph is backed by the **in-memory binary-quantized bit-vector
index** (`packages/core/src/vector-index.ts`): every vector is packed to sign bits
(`ceil(dim/32)` `u32` words, 32 B per 256-d row) and scanned with an XOR+popcount Hamming
loop, then the shortlist is re-scored in exact float32/int8 cosine. Graph seeds and dense
seeds therefore come from the same scope-partitioned cache, and the cache is a pure cache —
SQLite remains authoritative and every write/eviction updates it.

## Rerank on the fused head

Tier A ships a built-in CPU cross-feature reranker, on by default (`CORTEX_RERANK_MODEL=cpu`,
zero keys, zero sockets). Setting `CORTEX_RERANK_MODEL=<model>` moves rerank to
`POST {base}/rerank` (Tier B) at zero ingest cost. `rerank` defaults to true whenever a
reranker resolves; pass `rerank: false` to opt out per call. The reranker sees the fused head
only (≤ 30 candidates), reorders it, and can change which items clear the relevance floor — it
cannot add, drop or change `k`:

```json
{ "query": "which auth flow did we approve?", "rerank": false }
```

The result reports `stats.reranked` and `stats.rerankMs`. A timeout, 429 or malformed response
falls back to the CPU reranker, records the fallback, and flips the light to degraded rather
than false-green: rerank is a quality knob, not a correctness dependency. The CPU reranker
keeps the fused order inside the 50 ms envelope; a cross-encoder adds latency to opted-in calls.

## Implicit contradictions via `/v1/decisions`

The graph detects **same-`claimKey`** conflicts deterministically (two live beliefs, same
key, different value). It cannot see the pair that actually poisons a store: "we ship on
the 3rd" (`release/date`) and "the release is Thursday the 5th" (`release/plan`) share no
key, token or alias.

With a Tier 3 decision model configured (`CORTEX_DECISION_*`), `cortex_assert` closes that
gap at write time, before the commit:

```
candidates = vectorIndex.search({ scope, embedder, topK: 8, shortlistK: 48,
                                  minCosine: 0.35, filter: live beliefs })
questions  = up to 3 × predicate("Do these two statements make incompatible factual claims?")
answer     = ONE batched POST /v1/decisions   (probability, 0 output tokens)
conflicts  = candidates with p ≥ 0.75
if conflicts: new belief → contested; conflicting live beliefs → contested (sticky, curator-resolvable)
```

Design points to trust:

- **The prefilter is vector, not `claim_key`.** Meaning, not tokens, is why the detector
  exists. Cosine 0.35 and ≤ 3 candidates cap the cost at one small call per write.
- **A model may only demote.** It can mark `contested`; it can never retract, supersede or
  accept. There is no seventh standing and no model in the approval path.
- **Never second-guessed.** An explicit `supersede`, or a same-key conflict that already
  contested the write, skips the model.
- **Explained after the fact.** `why(beliefId)` returns
  `decision: { model, contradictionProbability, contradictsBeliefIds }`, and the audit
  entry carries the same object.
- **Fail-open.** A decision outage lands the write unscreened and counts
  `stats.models.decision.errors`; it never blocks a write.

A `contested` belief stays recallable and labelled; `/ui` shows it in the curator queue.
Resolution is a human supersede or approval, never a model opinion.

## Lineage ("why")

Use `cortex_graph({ mode: "why", belief_id: beliefId, scope_id: scopeId })`
with the returned belief ID and its scope. Read `why.chain` for the parent
IDs and check `truncated`. If `evidence_quote` is null, verify against the
matching source text before quoting it. A lineage link alone cannot prove
the claim. To preview the impact of a requested withdrawal, use
`cortex_forget` with one target, a reason and `dry_run: true` where supported;
inspect the retracted and surviving IDs without applying the withdrawal.

Keep graph requests bounded. Canonical MCP accepts `depth` from 1 to 3;
`paths` uses a separate `max_hops` from 1 to 4.

## MemoRepair cascades

`cortex_forget` on a belief triggers, inside one barrier:

1. **withdraw** — the target belief is marked retracted/tombstoned; recall stops returning
   it as active.
2. **rebuild** — each dependent with a strict derivation edge is rebuilt from its retained
   support. Dependents with independent support survive (counterfactual survival).
3. **republish predecessor-closed** — rebuilt beliefs get a new `recorded_at`, keep their
   `valid_at`, and cite the surviving parents only.

Read `dry_run` before reporting any effect. The canonical result separates
`retracted_evidence_ids`, `retracted_belief_ids`, `surviving_independent_ids`
and `rebuild_work_order_ids`. A pending rebuild is not a completed repair.

If a dependent cannot be rebuilt, it becomes `retracted` rather than silently keeping a
dangling citation. Report that to the user — it is information, not an error.

## Entity resolution

Entity nodes are created or matched during `cortex_assert` from `entities[]` and
`relations[]`. Matching is deterministic on normalized names and aliases, with
confusable folding, not an LLM guess at query time. Enrichment adds a terse
`description` to entities and relations (grounded in the citing chunk, capped at 600
characters), a verbatim `aliases_json` set (up to 16 aliases per entity), and one
`entity_aliases` row per normalised surface form so both `cortex_entity_lookup` and
`GET /v1/graph/entity` resolve any alias to the canonical node. When two entities should
merge, do it explicitly (curator action in `org` scopes); a merge rewrites evidence
mentions, unions claim sets and records the merge in the audit log.

## Scope boundaries

Every node carries `scope_id`. A traversal never crosses scopes: a belief in `team_a`
cannot derive from evidence in `team_b`, and a graph query with `scope_ids: ["team_a"]`
returns no `team_b` nodes even when an entity is shared by name. Cross-scope reading needs
a key with both scopes and an explicit `scope_ids` list.

## Tuning and limits

| Knob | Default | Effect |
|---|---|---|
| `depth` | 2 (query), 3 (`why`) | Fan-out; cost grows fast |
| core `limit` | 120 (max 500) | Node budget for the explorer's first paint |
| `connectedOnly` (core) | true | Drop isolated nodes so only real edges render |
| neighborhood `limit` | 30 (max 100) | One-hop fan-out per click |
| Auto-KG `minCooccurrence` | 2 | Pairs below this are not promoted as relations |
| Enrichment concurrency | `CORTEX_INGEST_CONCURRENCY` (2, max 64) | Parallel extraction and community workers; the engine never exceeds it |
| Enrichment `chunksPerCall` | 2 (1–4) | Adjacent same-document chunks per extraction prompt |
| Community recompute | edge delta > 5% or daily | Incremental Phase 3 rebuild; full rebuild is a custom job |
| `as_of` | now | Bi-temporal filter on `valid_at` |
| `include_evidence` | true for `why`, false otherwise | Payload size |
| `k` (recall) | 8 | Seeds and fused result count |
| PPR `d` | 0.5 | Fixed by the recall contract |
| PPR iterations | 20–30 max, `1e-6` tolerance | Deterministic |
| PPR ego-graph caps | 24 seeds / 8 entities / 180 nodes / 480 edges | Bounds the arm at ~2 ms |
| `rerank` (recall) | true when a reranker resolves | Fused-head rerank; opt out per call, reports `rerankMs` |
| `detectImplicitConflicts` | true when `CORTEX_DECISION_*` is set | Demotion-only contradiction gate |

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Empty subgraph for a text query | Seeds must be ids | Recall first, then seed with returned ids |
| Core graph empty or all isolated | Nothing promoted yet | `POST /v1/graph/build`, or finish an ingest/GitHub sync |
| Entity lookup finds nothing | Name differs from the stored alias | Try a substring, or add aliases at assert time |
| Beliefs missing after a forget | Retracted by cascade | Inspect `survived` vs `invalidated` |
| `derivation_scope_mismatch` | Cross-scope assert | Record the parent evidence in the same scope |
| Duplicate entities | No alias set, or merge needed | Add aliases at assert time, or curator merge |
| `llm_ingestion_not_configured` on `POST /v1/enrich` | No ingest role resolved | Set `CORTEX_INGEST_MODEL` (and the shared provider pair) |
| Entity survives a forget you expected to delete it | Other evidence still supports its claim set | Inspect `source_evidence_ids_json`; only exclusive claims were removed |
| PPR arm absent | No entity mentions resolved | Add `entities[]` to asserts so seeds exist |
| Same-key conflict shows `contested`, cross-key one does not | No decision model configured | Set `CORTEX_DECISION_*`; the vector prefilter needs an embedder |
| `reranked: false` with a configured reranker | Rerank disabled per call, or the endpoint failed and the CPU fallback ran | Fused order is intact; check `stats.rerankMs` and the endpoint |
