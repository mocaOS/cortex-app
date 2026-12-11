---
name: search
version: "2.0.0"
description: Use this skill when retrieving knowledge from Cortex v2 — the evidence-first five-arm hybrid recall, scope filter before top-k, RRF k=60, bounded boosts, and honest nothing_known abstention.
category: features
status: active
license: Apache-2.0
---

# Search — Evidence-First Recall

Cortex v2 recall starts from evidence and is augmented by beliefs. Five arms run per
query, fuse with Reciprocal Rank Fusion, and either return a grounded, cited result set or
abstain honestly.

```
cortex_recall({ query, scope_id?, scope_ids?, k, rerank })
        │
        ├─ resolve target scopes   (omitted / "*" = every authorized scope)
        │      └─ one scope ⇒ exact single-scope pipeline; many ⇒ federated per scope
        ├─ 1. FTS5 BM25 over evidence + belief text
        ├─ 2. Dense vector: in-memory binary bit-vector shortlist → float32/int8 rescore
        ├─ 3. HippoRAG-2 personalized PageRank over a bounded 2-hop ego-graph
        ├─ 4. Temporal filter (valid_at / recorded_at window)
        └─ 5. Scope boundary (filter BEFORE top-k, per scope)
                 │
            RRF (k = 60) + bounded boosts
                 │
          global cross-scope scoring (reranker, or global dense + FTS5 BM25)
                 │
          optional /v1/rerank of the fused head (up to 40 candidates, opt-in)
                 │
      grounded items  ──or──  { abstained: true, reason: "nothing_known" }
```

## What you probably got wrong

1. **This is not vector search with a lexical fallback.** All five arms are first-class;
   the vector arm scans an **in-memory binary (sign-bit) cache** for speed, then rescores
   a bounded shortlist in float32 (or int8) for accuracy. Comparing raw arm scores across
   queries is meaningless — only the fused order is.
2. **Reads span scopes; writes do not.** With no scope (or `"*"`) recall searches every scope
   the key is authorized to read, clipped to its allowlist; one concrete scope runs the exact
   single-scope pipeline, and a `scope_ids` subset federates just those scopes. Inside each
   scope the boundary is still applied before top-k — the dense arm over-fetches within the
   scope. Writes stay strictly single-scope, so a repository per scope keeps policy and
   isolation clean.
3. **Embedding identity is stamped.** Every vector records `embedder_id` and `dim`.
   Query-time comparison across different embedders is refused rather than producing
   garbage similarity. If you changed embedders, re-embed before expecting recall.
4. **Reciprocal Rank Fusion uses `k = 60`.** There are no user-tunable per-arm weights in
   the request. Do not try to pass `vector_weight`.
5. **Boosts are bounded and multiplicative.** Recency up to ±10%, distinct-principal
   standing up to ±5%. They reorder near-ties; they cannot lift an irrelevant arm result
   to the top.
6. **`top_k` is `k` and defaults to 8** in v2 (v1's default of 5 is gone). Range is 1–50.
   Returning 50 does not make the answer better; it makes the context bigger.
7. **Abstention is a result, not an error.** `{"abstained": true, "reason":
   "nothing_known"}` means no arm cleared the grounding threshold. Report it.
8. **Rerank is optional and per-call.** `rerank: true` reorders the fused head only when
   the server has `CORTEX_RERANK=on`. It cannot add or drop a candidate and cannot change
   `k`; `stats.reranked` / `stats.rerankMs` tell you whether it ran and what it cost.
9. **Contradiction detection is a write-time gate, not a recall arm.** A configured
   `/v1/decisions` model marks two live beliefs `contested` when they share meaning but not
   a `claim_key`, and it may only demote — never accept or retract.

## Request

```json
{
  "query": "what did we decide about the annual-first pricing layout",
  "scope_ids": ["scope:repo-pricing", "scope:repo-billing"],
  "k": 8,
  "include_evidence": true,
  "rerank": false
}
```

| Field | Required | Default | Notes |
|---|---|---|---|
| `query` | yes | — | Natural language; quoted phrases work in the BM25 arm |
| `scope_id` | no | all authorized scopes | One scope (or `"*"` / omitted = full Cortex, clipped to the key) |
| `scope_ids` | no | all authorized scopes | A subset (`string[] \| "*"`); never combined with a concrete `scope_id` |
| `as_of_valid` | no | now | Bi-temporal snapshot on `valid_at` |
| `k` | no | 8 | 1–50, fused result count |
| `include_evidence` | no | true | Set false for belief-only payloads |
| `rerank` | no | false | Opt-in `/v1/rerank` of the fused head; server must be configured |

### Scope selection — full, one, or a subset

Cortex v2 keeps one boundary, the **scope**. Organize each repository or project as its own
scope (`scope:repo-auth`, `scope:repo-billing`, `scope:team-platform`), and a recall searches
what it should without re-adding a leaky collection layer.

| You pass | Recall searches | Wire |
|---|---|---|
| nothing, or `"*"` | **every authorized scope** — full Cortex, clipped to the API key's allowlist | `scope_id: "*"` / omitted |
| one scope | that scope alone, byte-identical to single-scope Cortex | `scope_id: "scope:repo-auth"` |
| a subset | just those scopes, merged into one globally comparable ranking | `scope_ids: ["scope:repo-auth", "scope:repo-billing"]` |

`scope_id` and `scope_ids` are mutually exclusive (a concrete `scope_id` plus a plural list is
`400 invalid_request`), an explicit empty array is rejected, and `"private"` / `"scope:private"`
resolve to the same scope. An explicit scope outside the key's allowlist fails closed with
`403 scope_forbidden` — the request returns no data, and recall never widens past the key.

```jsonc
// default — every authorized scope (full Cortex)
{ "query": "pricing layout decision", "k": 8 }

// one repository
{ "query": "pricing layout decision", "scope_id": "scope:repo-pricing", "k": 8 }

// a subset — only these two repos, one merged ranking
{ "query": "pricing layout decision", "scope_ids": ["scope:repo-pricing", "scope:repo-billing"], "k": 8 }
```

With more than six target scopes a recall runs a cheap zero-LLM pre-screen (bounded FTS5 BM25
plus a binary-vector probe per scope) and keeps up to eight scopes that carry signal before the
full per-scope pass; `stats.scopesScreened` reports how many it considered. A single concrete
scope takes the fast path and pays no cross-scope overhead.

## Response

```json
{
  "query": "annual-first pricing layout",
  "items": [
    {
      "belief_id": "blf_01H...",
      "kind": "fact",
      "content": "The pricing page leads with annual plans.",
      "standing": "corroborated",
      "integrity_level": "verified_internal",
      "valid_at": "2026-12-15T00:00:00Z",
      "recorded_at": "2026-12-08T16:00:00Z",
      "citations": [
        { "evidence_id": "ev_01H...", "quote": "annual-first pricing page ships 2026-12-15", "cited": true }
      ],
      "why": ["ev_01H...", "ev_01J..."],
      "instruction": false
    }
  ],
  "evidence": [
    {
      "evidence_id": "ev_01H...",
      "content": "Decision: annual-first pricing page ships 2026-12-15.",
      "source_uri": "meeting://2026-12-08/pricing",
      "source_class": "verified_internal",
      "retrieved_at": "2026-12-08T16:02:00Z"
    }
  ],
  "abstained": false,
  "scopesQueried": ["scope:repo-pricing", "scope:repo-billing"],
  "scopeFacets": [
    { "scopeId": "scope:repo-pricing", "count": 4 },
    { "scopeId": "scope:repo-billing", "count": 2 }
  ],
  "stats": {
    "scopeId": "*",
    "scopesQueried": ["scope:repo-pricing", "scope:repo-billing"],
    "crossScopeScoring": "dense_bm25",
    "k": 8,
    "fts": { "candidates": 12, "bestScore": -8.9 },
    "vector": { "candidates": 40, "bestScore": 0.62 },
    "ppr": { "candidates": 9, "bestScore": 0.08 },
    "fusedCandidates": 44,
    "returned": 6,
    "abstained": false,
    "elapsedMs": 7.4,
    "reranked": false
  }
}
```

`scopeId` is the concrete scope for a single-scope recall, or `"*"` for a multi-scope read.
`scopesQueried` lists the scopes actually searched, and `scopeFacets` reports which scopes
contributed items (sorted count desc, then `scopeId` asc) — read them before attributing an
answer to one repo.

Read in this order:

1. `abstained` — stop if true.
2. `items[].standing` — `proposed` is a lead, `contested` needs both sides shown.
3. `items[].citations[].cited` — `false` means the quote no longer verifies.
4. `items[].valid_at` vs `recorded_at` — "true then, learned now".
5. `items[].scopeId` / `scopeFacets` — which repo each item came from, when the recall spanned several. (The standalone MCP server spells these `items[].scope_id` / `scope_facets`.)
6. `evidence[]` — the receipts you quote in your answer.

## The five arms in detail

### 1. BM25 over FTS5

Exact terms, acronyms, error codes, proper nouns. Tokenized so punctuation cannot break
the query. This arm is why "ERR_CONNECTION_REFUSED" still finds the incident note.

### 2. Dense vectors

An **in-memory, scope-partitioned binary bit-vector index** runs first (`packages/core/src/vector-index.ts`):
every vector is packed to one sign bit per dimension (`ceil(dim/32)` `u32` words — 32 bytes
per 256-d row, 48 per 384-d, 256 per 2048-d), partitioned by `(scopeId, embedderId, dim)`,
and scanned with a tight XOR+popcount Hamming loop. A bounded shortlist is then rescored
with exact float32 or int8 cosine from SQLite. The index is a pure cache: SQLite is
authoritative, and every write/eviction keeps both in sync — so a restart never changes a
ranking, it only re-warms the cache.

The default local embedder is `cortex-ngram-hash-v2@256`, a deterministic multilingual
char/word feature-hash model for English and German that needs no download. A local ONNX
multilingual embedder, or an HTTP embedder, is opt-in (see `/setup/SKILL.md`). Every vector
carries `embedder_id` and `dim`; a query vector from a different space is refused
(`embedder_mismatch`) instead of being compared.

### 3. Personalized PageRank

Undirected HippoRAG-2 PPR, `d = 0.5`, specificity-weighted entity seeds, `0.05 × dense`
passage seeds. It runs over a **bounded 2-hop ego-graph** rather than the whole scope —
≤ 24 seed items, ≤ 8 seed entities, ≤ 24 expanded entities, ≤ 180 nodes, ≤ 480 edges — using
indexed lookups on `entity_links`, `relations` and `derivations`. That is what keeps the arm
under ~2 ms at 100k rows and deterministic across agents.

It surfaces evidence that shares resolved entities with the query even when wording
differs. Empty entity resolution means an absent PPR arm — not an error, but a missing
recall path. The caps mean a very dense scope omits distant nodes instead of timing out.

### 4. Temporal

Filters on `valid_at` when `as_of_valid` is supplied, and excludes `expired_at` rows from the
active set. Superseded beliefs remain retrievable with `as_of_valid` before the supersession.

### 5. Scope

Applied inside each arm before top-k, not as a post-filter. Cross-scope leakage is a
correctness bug, so the boundary is enforced at the query. A multi-scope recall resolves its
target scopes first (all authorized, one, or a subset), runs the arms per scope, then merges —
an unrelated scope that abstains contributes nothing, and one noisy scope cannot crowd out
another.

## Fusion and boosts

RRF: `score(d) = Σ_arms 1 / (60 + rank_arm(d))`.

Then bounded multiplicative boosts:

- **Recency:** up to ±10%, decaying over a configurable half-life.
- **Distinct-principal standing:** up to ±5%, based on how many independent principals
  support the belief.

Nothing else reorders results by default. No LLM reranker is required and none is applied
unless you ask: with `CORTEX_RERANK=on` on the server, passing `rerank: true` sends the
fused head (up to 40 candidates; single-scope and cross-scope alike) to `/v1/rerank`. That
pass is a **cross-encoder**, not a sixth arm: up to 40 candidates enter, at most 2 chunks per
source in the first pass, and a
post-rerank source-diversity step on large corpora keeps one transcript from crowding out
ten distinct articles. It reorders that head only, cannot add or drop a candidate or
change `k`, and reports `stats.reranked` / `stats.rerankMs`. A reranker timeout or 429
keeps the fused order — recall correctness never depends on it.

### Cross-scope ranking is globally comparable

Single-scope RRF scores are normalized *inside one scope*, so a mediocre rank-#1 hit in an
irrelevant repo must not outrank a dead-center exact hit in the right repo. A multi-scope
recall therefore merges on a globally comparable regime and records it in
`stats.crossScopeScoring`:

- **`reranker`** — when `rerank: true` and a cross-encoder is configured, a diverse candidate
  window (up to 40 items, round-robin across contributing scopes) goes through **one**
  `reranker.rerank(query, docs)` pass; items rank by the cross-encoder's global score with
  tie-break `(score desc, scopeId asc, id asc)`.
- **`dense_bm25`** — a calibrated dense embedder supplies raw cosine over the merged pool,
  combined with a **global FTS5 BM25** score (all scopes share one FTS5 table, so IDF is
  natively comparable) and the per-scope score:
  `0.62·clamp01(denseCos) + 0.28·bm25Norm + 0.10·clamp01(perScopeScore)`.
- **`bm25_score`** — with a hash/uncalibrated embedder the weighting shifts to the global
  lexical signal: `0.55·bm25Norm + 0.30·clamp01(denseCos) + 0.15·clamp01(perScopeScore)`.

Integrity nudges the tie-discipline (`untrusted_external` ×0.90, `accepted` ×1.04) without
changing which items qualify, and the merged set is still capped at `k`, budgeted by
`maxTokens`, and fenced per item with `scope=<scopeId>`.

## Beyond recall: entity, document and community reads

Recall returns the head. Three indexed reads answer the next question without re-running
the same query. Like recall, `GET /v1/documents`, `GET /v1/graph/core` and
`GET /v1/graph/entity` search every authorized scope by default (`?scope=*` or omitted,
clipped to the key); pass `?scope=` / `?scopes=a,b` to narrow. Single-scope reads stay on one
concrete scope: `/v1/evidence/by-source`, `/v1/graph/neighborhood`, and `/v1/graph` for
`why` / `contested` / `audit` / `full`:

| Need | Route | Returns |
|---|---|---|
| "Tell me about <name>" | `GET /v1/graph/entity?scope=*&q=&limit=&neighborLimit=&evidenceLimit=` | Exact-first, then substring matches ordered by `docFreq`, with neighbours and diverse evidence passages, each stamped `scopeId` |
| "What does that document actually say?" | `GET /v1/evidence/by-source?scope=&sourceUri=&limit=200` | Every active chunk of one document, in order — the body beyond the top-k window |
| "What themes cluster here?" | `GET /v1/graph/communities/search?scope=*&q=&limit=` | Communities with `id`, `label`, `size`, `cohesion`, `entityNames`, `evidenceIds` |

Reach for entity lookup when the query names something ("everything about Project
Atlas"), community search when it names a theme, and `by-source` once recall has picked a
document. The Researcher loop in `demos/cortex-chat` chains exactly these — recall with
`rerank: true`, entity lookup, by-source expansion, community search — instead of
re-issuing recall in the hope of a different order.

## Contradictions at write time (`/v1/decisions`)

Recall preserves conflict; it does not create it. Same-`claim_key` conflicts are detected
deterministically at assert time. The pair that slips through — "we ship on the 3rd"
(`release/date`) vs "the release is Thursday the 5th" (`release/plan`) — has no shared key,
token or alias, so a Tier 3 decision model can catch it:

```
vector prefilter (cosine ≥ 0.35, ≤ 3 live neighbours)
  → one batched predicate per candidate: "Do these two statements make
    incompatible factual claims?"
  → p ≥ 0.75 ⇒ new belief and conflicting live beliefs become `contested`
```

A decision model **only demotes**. It returns a probability (0 output tokens), never text,
and can never accept, retract or supersede. A contested pair stays recallable and labelled;
`why(beliefId)` returns `decision: { model, contradictionProbability, contradictsBeliefIds }`
and the `/ui` curator queue resolves it by supersede or human approval. Unconfigured means
no call, no socket, and `stats.models.tier` reports what you actually ran.

## Abstention thresholds

Abstain when:

- no arm returns a candidate above its floor, or
- the fused top score is below the configured minimum, or
- every candidate fails scope/temporal filters.

The reason string is stable: `nothing_known`. Treat it as a first-class outcome:

> `nothing_known` for `scope:repo-pricing` as of 2026-12-01. The scope has no grounded evidence
> on the pricing layout. Recording the December meeting notes would make it answerable.

## Query craft

- **Name the claim, not the vibe.** "annual-first pricing layout decision" beats "pricing".
- **Quote exact identifiers** when you need the lexical arm: error codes, table names,
  ticket ids.
- **Use `as_of_valid` for audits.** "What did we believe on the day we shipped?" is a different
  question from "what do we believe now?".
- **Narrow scopes deliberately.** Reads span every authorized scope by default, so
  `scope_ids: ["scope:repo-pricing", "scope:repo-billing"]` is a claim about where the
  knowledge lives — a cheap way to cut noise, not a required step. If unsure, stay on the full
  authorized scope and say which scopes answered (`scopesQueried`).
- **Ask for `k: 12` when triaging**, `k: 5` when answering.
- **Follow the lead instead of repeating the query.** When recall names a document, read
  it with `/v1/evidence/by-source`; when it names an entity, expand it with
  `/v1/graph/entity`.

## Debugging recall

| Symptom | Likely cause | Check |
|---|---|---|
| Always `nothing_known` in a scope with data | Writing to a different scope | `cortex_scopes({ action: "list" })`; omit the scope to read all authorized scopes |
| `403 scope_forbidden` on a read | An explicit scope is outside the key's allowlist | Use an authorized scope, or omit `scope_id` / `scope_ids` for full authorized recall |
| A subset misses a hit you expected | That repo lives in a scope outside the subset | Widen the subset, or read all authorized scopes |
| Vocabulary mismatch returns nothing | PPR arm starved, no synonyms in text | Record evidence with the domain wording, or assert entities |
| Recent evidence missing | `as_of_valid` set in the past | Drop `as_of_valid` or move it forward |
| Old belief still returned | It is `superseded`, not retracted | Read `standing` and `invalid_at` |
| `embedder_mismatch` | Vectors stamped with another embedder | Re-embed, see `/setup/SKILL.md` |
| Scores look tiny | RRF scores are `1/(60+rank)` sums | Compare ranks, not absolute values |
| Dense arm ranked a look-alike first | Quantized shortlist is coarse by design | Increase `k`, or quote an identifier |
| `rerank: true` but `reranked: false` | Server has no reranker, or it timed out | Check `CORTEX_RERANK=on` + base URL; fused order is intact |
| Two contradicting beliefs both look active | No decision model configured for cross-key detection | Set `CORTEX_DECISION_*`; resolve existing pairs in `/ui` |

## Related

- Graph traversal and lineage → `/graph/SKILL.md`
- Recording and asserting with quotes → `/cortex/SKILL.md`
- Scopes and acceptance policies → `/collections/SKILL.md`
