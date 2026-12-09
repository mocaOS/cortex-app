---
name: graph
version: "2.0.0"
description: Use this skill when exploring or reasoning over the Cortex v2 knowledge graph — bipartite Evidence and Entity and Belief structure, HippoRAG-2 personalized PageRank, six-state standing, uncapped Auto-KG promotion, fast core/neighborhood/entity/community reads, bi-temporal as_of, derivation lineage, and MemoRepair cascades.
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

## What you probably got wrong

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

## Node and edge shapes

### Evidence

```json
{
  "evidence_id": "ev_01H...",
  "sha256": "…",
  "recorded_by": "principal_agent_researcher",
  "asserted_by": "principal_human_rene",
  "source_uri": "https://example.com/postmortem",
  "source_class": "untrusted_external",
  "retrieved_at": "2026-12-08T09:00:00Z",
  "valid_at": "2026-12-07T00:00:00Z",
  "integrity_level": "untrusted_external",
  "scope_id": "team_platform",
  "crypto_shredded": false
}
```

### Belief

```json
{
  "belief_id": "blf_01H...",
  "kind": "relation",
  "claim_key": "service.checkout.depends_on.service.pricing",
  "subject": "service.checkout",
  "predicate": "DEPENDS_ON",
  "object": "service.pricing",
  "standing": "corroborated",
  "derived_from": ["ev_01H...", "ev_01J..."],
  "valid_at": "2026-12-01T00:00:00Z",
  "invalid_at": null,
  "recorded_at": "2026-12-02T10:00:00Z",
  "expired_at": null,
  "integrity_level": "verified_internal",
  "builder_model": "local-agent",
  "builder_endpoint": "local"
}
```

Six-state standing: `proposed`, `corroborated`, `accepted`, `contested`, `superseded`,
`retracted`.

## Read the graph

```bash
# Neighbourhood from seeds (evidence, belief, or entity ids)
cortex graph --seed ev_01H --seed ent_checkout --depth 2 --as-of 2026-12-01

# Lineage for one belief
cortex graph why blf_01H --format json
```

```ts
const subgraph = await cortex.graph({
  seeds: ["ent_checkout"],
  depth: 2,
  asOf: "2026-12-01T00:00:00Z",
  includeEvidence: true,
});
```

Response:

```json
{
  "nodes": [
    { "id": "ent_checkout", "type": "entity", "name": "checkout", "kind": "service" },
    { "id": "blf_01H", "type": "belief", "standing": "corroborated", "edge_strength": "strict" },
    { "id": "ev_01H", "type": "evidence", "source_class": "verified_internal" }
  ],
  "edges": [
    { "from": "blf_01H", "to": "ev_01H", "type": "derived_from", "edge_strength": "strict" },
    { "from": "blf_01H", "to": "ent_checkout", "type": "about" }
  ],
  "truncated": false
}
```

Rules for consumers: render `standing` on every belief, `source_class` on every evidence
node, and `edge_strength` on derivation edges. A UI that hides contention is worse than
no UI.

## Interactive graph surfaces

The full graph is promoted; the explorer never loads it all at once. Five reads back the
`/ui` Graph step and the matching MCP tools:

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
curl "http://127.0.0.1:8787/v1/graph/core?scope=team_platform&connectedOnly=true&limit=120"
curl "http://127.0.0.1:8787/v1/graph/neighborhood?scope=team_platform&entity=checkout"
curl -X POST http://127.0.0.1:8787/v1/graph/build \
  -H "X-API-Key: $CORTEX_API_KEY" -d '{"scope":"team_platform"}'
```

The core response targets `< 60 KB` and `< 100 ms` on a 50k-entity / 500k-relation
graph; the neighborhood targets `< 30 ms`. Both are SQL-selected, so a large scope never
crosses the JS bridge just to be sorted in memory.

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

## Optional `/v1/rerank` on the fused head

When a server is configured with `CORTEX_RERANK=on`, a recall request may pass
`rerank: true`. The reranker sees the fused head only (≤ 30 candidates), reorders it, and
can change which items clear the relevance floor — it cannot add, drop or change `k`:

```json
{ "query": "which auth flow did we approve?", "rerank": true }
```

The result reports `stats.reranked` and `stats.rerankMs`. A timeout, 429 or malformed
response keeps the fused order and reports `reranked: false`: rerank is a quality knob, not
a correctness dependency. Rerank is off by default because the fused order is inside the
50 ms envelope and a cross-encoder is not.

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

`cortex_graph({ seeds: [beliefId] })` with `why` semantics returns the derivation DAG
edges. Use it to answer:

- Which evidence supports this belief, and is every quote still `cited: true`?
- Which summaries inherit this belief, and at what edge strength?
- If I retract one parent, what survives on independent support?

Depth defaults to 3; raise it deliberately. A depth-10 lineage on a mature team scope is
thousands of edges and rarely answers a human question.

## MemoRepair cascades

`cortex_forget` on a belief triggers, inside one barrier:

1. **withdraw** — the target belief is marked retracted/tombstoned; recall stops returning
   it as active.
2. **rebuild** — each dependent with a strict derivation edge is rebuilt from its retained
   support. Dependents with independent support survive (counterfactual survival).
3. **republish predecessor-closed** — rebuilt beliefs get a new `recorded_at`, keep their
   `valid_at`, and cite the surviving parents only.

Observable result:

```json
{
  "tombstone_seq": 412,
  "invalidated": ["blf_01H", "blf_01K"],
  "survived": ["blf_01M"]
}
```

If a dependent cannot be rebuilt, it becomes `retracted` rather than silently keeping a
dangling citation. Report that to the user — it is information, not an error.

## Entity resolution

Entity nodes are created or matched during `cortex_assert` from `entities[]` and
`relations[]`. Matching is deterministic on normalized names and aliases, with
confusable folding, not an LLM guess at query time. When two entities should merge, do it
explicitly (curator action in `org` scopes); a merge rewrites evidence mentions and
records the merge in the audit log.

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
| `as_of` | now | Bi-temporal filter on `valid_at` |
| `include_evidence` | true for `why`, false otherwise | Payload size |
| `k` (recall) | 8 | Seeds and fused result count |
| PPR `d` | 0.5 | Fixed by the recall contract |
| PPR iterations | 20–30 max, `1e-6` tolerance | Deterministic |
| PPR ego-graph caps | 24 seeds / 8 entities / 180 nodes / 480 edges | Bounds the arm at ~2 ms |
| `rerank` (recall) | false | Opt-in fused-head rerank; reports `rerankMs` |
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
| PPR arm absent | No entity mentions resolved | Add `entities[]` to asserts so seeds exist |
| Same-key conflict shows `contested`, cross-key one does not | No decision model configured | Set `CORTEX_DECISION_*`; the vector prefilter needs an embedder |
| `reranked: false` with a configured reranker | Timeout, 429 or malformed output | Fused order is intact; check `stats.rerankMs` and the endpoint |
