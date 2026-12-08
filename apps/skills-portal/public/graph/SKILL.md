---
name: graph
version: "2.0.0"
description: Use this skill when exploring or reasoning over the Cortex v2 knowledge graph — bipartite Evidence and Entity and Belief structure, HippoRAG-2 personalized PageRank, six-state standing, bi-temporal as_of, derivation lineage, and MemoRepair cascades.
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
   `0.05 × denseScore`. It is a recall arm, not a "graph score" you can tune freely.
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

## Personalized PageRank in recall

The graph arm runs only during recall, fused with the other four arms:

1. Seed entities come from the query's resolved mentions, weighted by specificity
   `1 / max(1, evidenceDegree)` so a hub entity cannot dominate.
2. Passage seeds are the top dense hits, weighted `0.05 × denseScore`.
3. Power iteration runs undirected with `d = 0.5`, tolerance `1e-6`, max 30 iterations —
   sub-millisecond on local graphs.
4. Scores are fused with RRF (`k = 60`) alongside BM25, dense, temporal, and scope arms.

Do not call PPR as a standalone ranking and expect comparable scores across queries. It
is a per-query propagation over a specific seed set.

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
| `as_of` | now | Bi-temporal filter on `valid_at` |
| `include_evidence` | true for `why`, false otherwise | Payload size |
| `k` (recall) | 8 | Seeds and fused result count |
| PPR `d` | 0.5 | Fixed by the recall contract |
| PPR iterations | 30 max, `1e-6` tolerance | Deterministic |

## Failure modes

| Symptom | Cause | Fix |
|---|---|---|
| Empty subgraph for a text query | Seeds must be ids | Recall first, then seed with returned ids |
| Beliefs missing after a forget | Retracted by cascade | Inspect `survived` vs `invalidated` |
| `derivation_scope_mismatch` | Cross-scope assert | Record the parent evidence in the same scope |
| Duplicate entities | No alias set, or merge needed | Add aliases at assert time, or curator merge |
| PPR arm absent | No entity mentions resolved | Add `entities[]` to asserts so seeds exist |
