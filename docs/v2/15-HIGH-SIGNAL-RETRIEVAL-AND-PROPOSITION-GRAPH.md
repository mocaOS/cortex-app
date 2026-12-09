# 15 — High-Signal Retrieval, Proposition-Graph Indexing and the SOTA 4-Tier Lift

**Status:** normative for the nine retrieval and indexing levers (L1–L9), the additive index schema of
Wave 27, the provenance-conservation rules those indices inherit, and the 4-tier acceptance protocol
that decides whether a lever ships. Descriptive where it restates
[`14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`](./14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md).

**Depends on:** [`02-RECORD-AND-DERIVATION-MODEL.md`](./02-RECORD-AND-DERIVATION-MODEL.md) (evidence
immutability, Ed25519 provenance, `derived_from`, barrier-first cascade, `forget()`),
[`03-RETRIEVAL-AND-GRAPH-ENGINE.md`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md) (five arms, RRF, PPR reset
vector, abstention gates G1–G3, `embedder_id`/`dim` space discipline),
[`08-ROADMAP-AND-BENCHMARKS.md`](./08-ROADMAP-AND-BENCHMARKS.md) (40-test conformance gate),
[`09-MODELS-AND-MULTIMODAL.md`](./09-MODELS-AND-MULTIMODAL.md) (§2 role ladder, a model's maximum
authority is **demotion**), [`12-BENCHMARKS-AND-CONVERGENCE.md`](./12-BENCHMARKS-AND-CONVERGENCE.md)
(judge-free suite, paired statistics, stopping rule),
[`14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`](./14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md) (4-tier
ladder, three-phase enrichment, `arch.env_budget`). Keywords MUST / MUST NOT / SHOULD / MAY follow
RFC 2119.

## 0. One paragraph

Wave 27 exists because the fourth tier was not paying for itself: at commit `c9ed764` the ladder scored
**A `60.45` → B `62.24` → C `75.04` → D `76.16`**, so 32-way LLM graph, belief and community enrichment
bought **+1.12 points (+1.5%)** over the same system with embeddings and a GPU reranker, a delta inside
run-to-run spread and therefore not a reason to spend ingest compute or latency. Wave 27 lifts **all
four tiers monotonically** (`A > 60.45`, `B > 62.24`, `C > 75.04`, `D ≥ 86.29`) with nine strictly
general, research-backed information-retrieval and knowledge-graph upgrades — proposition-to-evidence
propagation, query-to-triple embedded graph retrieval with semantically weighted Personalized PageRank,
contextual chunk headers, asymmetric query instruction prefixes, calibrated score fusion, dual-level
community retrieval, fair excerpt packing, multi-window CPU reranking, and batched enrichment embedding
— while preserving the three properties that make the number mean anything: **signed, immutable
evidence** (`evidence.content`, `content_hash`, Ed25519 signature untouched by every lever), **scope
isolation** (every new index takes `scope_id` as a partition key, never a post-filter), and a
**deterministic `forget()` cascade** (every additive index is scrubbed atomically inside the same
transaction that retracts the evidence). A lever that cannot be unit-tested on synthetic fixtures,
ablated to a positive delta and justified by a published principle MUST be dropped rather than gated by
a dataset name.

## 1. The Nine Retrieval and Indexing Levers

Each lever is stated as: the published principle, the deficit it corrects, then the normative rules.
Reason codes are lower-snake-case and appear in `stats` so an operator can tell "quality lever was
skipped" from "quality lever fired and lost".

Two cross-cutting rules apply to **all nine** levers:

1. A lever **MUST** be gated by a *general structural property* of the request or the record — item
   type, document length, standing, contested edges, reranker mode, whether a calibrated score exists,
   whether a named entity seed matched. A lever **MUST NOT** be gated by dataset name, suite name,
   query id, fixture path, expected answer or scope naming convention.
2. A lever that lowers any suite's score by more than the wave's spread **MUST** be dropped or tuned
   before the wave closes; a lever that helps one suite only by harming another **MUST NOT** be shipped
   on (§3.1).

### 1.1 L1 — Proposition-to-Evidence Propagation

**Principle.** Retrieval quality over long-form memory improves when a query is matched against
*atomic propositions* rather than passages, and when a matched proposition can return the passage that
supports it: LongMemEval's `K = V + fact` key construction (ICLR 2025, `arXiv:2410.10813`) reports
+9.4% R@5 and +7.5 nDCG@10 over passage-only keys; Dense X Retrieval (`arXiv:2312.06648`) establishes
the proposition as the retrieval unit; PropRAG (EMNLP 2025, `arXiv:2504.18070`) shows proposition-level
graph indexing closing most of the multi-hop gap. Cortex v2 already stores propositions — quote-verified
beliefs with `derived_from` edges to their evidence — but never uses them as retrieval keys *and* never
propagates a matched belief back to the evidence that supports it.

**Deficit.** A scope's belief pool outnumbers its evidence pool severalfold at Tier D. Beliefs and
evidence compete inside one `shortlistK` and one `RERANK_MAX_CANDIDATES` budget, so beliefs crowd
evidence out of the candidate window; and a matched belief's score is never propagated to the parent
evidence the answer actually has to quote. Separately, a long session sent to the extractor as one
prompt with a large character cap and a fixed output-token ceiling returns a handful of beliefs and
silently misses most of the conversation.

**Rules.**

1. `recall()` **MUST** issue its vector search with an explicit `itemType` pool (`"evidence"`,
   `"belief"`, and where present `"context"`, `"community"`) and **MUST** size each pool's shortlist
   independently, so that a large belief pool cannot consume the evidence pool's candidate budget. The
   union presented to fusion is capped only by `RERANK_MAX_CANDIDATES`, measured *per pool first*.
2. `proposition-index.ts` **MUST** propagate each matched belief's dense, FTS and PPR scores to its
   active, visible, in-scope `derived_from` parents using a **damped max-plus lift**:
   `lift(e) = max_b [ (α_d·s_dense(b) + α_f·s_fts(b) + α_p·s_ppr(b)) · λ^hop(b,e) ]` with `λ < 1`
   (default `0.5`) and `hop ≤ 2`; max-plus, not sum, so a belief cited by five siblings lifts its
   parent once rather than five times.
3. A lifted parent **MUST** pass every pre-existing gate before it can be returned: same-scope,
   live at the requested `as_of`, not `retracted`/`superseded`, resolvable citation, G1 grounded, and
   G2/G3 evaluated on the **lifted** score. Lift **MUST NOT** resurrect an item that failed G1.
4. Lift **MUST** be recorded per item (`score.lift`, `lift_source: "belief:<id>"`) and summarised in
   `stats.retrieval.lift.count`; an unexplained lift is an unauditable rank change.
5. Lift **MUST NOT** raise a parent above `1.0` nor above `(best parent-only score + lift_cap)`
   (default `lift_cap = 0.25` in fused space), so a weak belief cannot manufacture a strong evidence
   hit.
6. The extractor **MUST** split any chunk longer than `3,200` characters into **overlapping windows of
   ~3,000 characters** (default overlap `200` characters), each prefixed with the document title and
   its date/period header, so every window is self-describing to the model. Beliefs derived from a
   window **MUST** store the verbatim quote's character offsets **in original-document coordinates**,
   because the reranker's quote-anchored excerpting (§1.7) reads them.
7. Overlapping-region duplicates **MUST** be collapsed deterministically by `(normalized quote,
   claim_key)` before `assertBelief`, so an overlap does not yield two beliefs for one sentence.
8. A single failing window **MUST NOT** fail its batch: it is recorded `window_failed` with the window
   index and retried once, and every other window commits. Skipping the remainder of a long document
   after one model error is a data-loss bug, not an optimisation.
9. Window boundaries **MUST NOT** break a quote: the splitter prefers a sentence boundary inside the
   overlap and never cuts inside a fenced code block or a table row.
10. Verbatim-quote verification is unchanged: a non-verbatim quote still rejects only its own
    operation (`quote_not_verbatim`) and never the window or the batch.

**Positive control.** A fixture with two beliefs whose parents are different evidence items, where
only one belief matches the query: after propagation exactly the one matching parent is lifted, the
sibling parent is untouched, an out-of-scope third parent is absent, and a planted non-verbatim belief
lifts nothing.

### 1.2 L2 — HippoRAG-2 Query-to-Triple Indexing, Synonymy Edges and Weighted PPR

**Principle.** HippoRAG 2 (ICML 2025, `arXiv:2502.14802v2`) reports +5.0% MuSiQue and +13.9% 2Wiki R@5
over a strong dense baseline by (a) linking the **query to triples**, not only to passages,
(b) adding a synonymy edge set so that semantically equivalent entities share a neighbourhood, and
(c) weighting typed graph structure above raw co-occurrence inside passage-and-phrase PPR. HGRAG (AAAI
2026) confirms the recognition-memory filtering half: seed PPR only with candidates the model
*recognises* as query-relevant.

**Deficit.** At Tier D a scope can carry thousands of typed relations and typed entity descriptions and
**none of them are embedded**, so there is no semantic query-to-triple lookup at all; the ego-graph
builder weights noisy `co_occurs` equally with LLM-typed directed relations, so mass leaks into
relatedness hubs; and Phase 2 produces no dense synonymy edges, so `"MOCA"` and `"Museum of Crypto Art"`
are one node only if an alias belief said so.

**Rules.**

1. `triple-index.ts` **MUST** maintain `triple_vectors` and `entity_vectors` (see §2) embedding the
   canonicalized triple text and the entity `name + description` respectively, stamped with
   `embedder_id` + `dim` exactly as arm 2 requires (doc 03 §4.1). Comparing vectors from two embedders
   **MUST** be refused (`embedder_mismatch`), never silently mixed.
2. Query-to-triple retrieval **MUST** contribute through the **PPR reset vector** (as doc 03 §5.2
   already does for passages), not as a post-hoc sixth ranker; dense triple hits are seeds with weight
   `0.05 · s_dense` and typed-triple seeds inherit the relation weight of their edge.
3. Phase 2 **MUST** build `synonym_edges` between entity pairs whose description-vector cosine is
   `≥ 0.82` (default), same scope, both endpoints surviving noise pruning. An edge at or above the
   threshold is stored with its cosine and the `embedder_id` that produced it; an edge below it **MUST
   NOT** be created, because below that cosine the pair is *relatedness* and must stay `co_occurs`
   (doc 10 §2.2.2).
4. Synonymy edges **MUST NOT** merge entities: they are retrieval edges only. Entity identity still
   changes only by cited `merge_entities` belief or exact normalised-key match (doc 14 §3.3).
5. PPR edge weighting **MUST** be: typed relations `2.4×`, derivation edges (belief → evidence)
   `2.0×` (strict) and `1.0×` (weak), semantic synonymy `1.5×`, raw `co_occurs` `0.6×`. Weights are
   multiplicative factors on the base edge weight of doc 03 §5.1, applied **before** row normalisation,
   so total mass is conserved and the PPR matrix stays stochastic. An unknown predicate **MUST** default
   to the `co_occurs` factor, not to a typed factor.
6. Reset probabilities **MUST** be balanced between phrase seeds (typed entity/triple hits) and passage
   seeds in the HippoRAG-2 proportion, with the existing `0.05 · dense` passage term preserved; a scope
   whose graph is starved (< 64 nodes or < 5% `entity_links` coverage) still reports
   `ppr_skipped: "graph_starved"` and **MUST NOT** pay for seeds it cannot use.
7. `recognition-filter.ts` **MAY** filter the top-15 candidate triples/facts before PPR seeding using
   **one** fast JSON call to the configured ingest model with thinking disabled (doc 14 §2.3), a fixed
   seed, `temperature = 0`, and a hard timeout. It **MUST** be **fail-open**: timeout, 4xx, malformed
   JSON, empty list, or a model that returns "none" leaves the candidate set unchanged and records
   `recognition.skipped_reason`.
8. The recognition filter **MUST** be skipped (not called) when the query has no named-entity-like
   span, when the candidate set is empty, and on first-person/self-referential queries where every
   candidate is plausibly relevant. It **MUST NOT** delete or retract anything: its only authority is
   **which seeds seed**, never which records exist (doc 09 §1).
9. Every weighted-PPR change **MUST** be covered by a fixture that asserts the score vector to `1e-9`
   on a hand-built graph, and by an A/B against uniform weights; uniform weights remain the fallback if
   the weighted variant loses on a scope's gold set.

**Positive control.** A six-node fixture where a `co_occurs` hub is connected to every node and one
typed `FOUNDED` edge points at the true answer: with uniform weights the hub wins, with the weighted
matrix the typed neighbour wins, and the score vector is identical across two runs.

### 1.3 L3 — Anthropic Contextual Retrieval

**Principle.** Contextual Retrieval (Anthropic, 2024) prepends a one-sentence, document-situated
context header to each chunk before indexing it in a contextual BM25 index and a contextual dense
index, reporting a large reduction in retrieval failure rate over indexing raw chunks. The header
supplies what a chunk loses when it is cut out of its document: title, canonical entity names, dates,
and the domain topic.

**Deficit.** Cortex v2's `evidence.content` is signed and immutable, so no header can ever be added to
it; consequently the FTS5 and dense indices see only the chunk's own words, which is exactly the case
contextual retrieval targets.

**Rules.**

1. The engine **MUST** store the header additively in `evidence_context` (`evidence_id`, `scope_id`,
   `context_text`, `content_hash`, `builder_model`, `prompt_hash`, `created_at`), index it in
   `evidence_context_fts` (FTS5, same tokenizer and column weights as `evidence_fts`) and embed it as
   vector rows with `owner_type = "context"` referencing the parent `evidence_id`.
2. `evidence.content`, `evidence.content_hash` and the Ed25519 signature over the original record
   **MUST** remain byte-identical: no lever of this wave may re-sign or re-hash evidence. A test asserts
   the stored `content_hash` and a signature verify **before and after** contextual indexing and after
   `rebuildFromEvidence`.
3. The header **MUST** be generated **inside Phase 1's existing extraction prompt** — one extra JSON
   field on a call already being made — so the lever costs **zero additional LLM calls**. Generating a
   second call per chunk is a spec violation, not an implementation detail.
4. The header **MUST** be at most one sentence, `≤ 400` characters, and **MUST** be derived only from
   the chunk, its own document metadata (title, path, date) and entities already extracted from that
   same document. It **MUST NOT** contain facts from another scope, another principal, or the model's
   world knowledge about the topic.
5. A contextual hit is a **parent hit**: `evidence_context` FTS or dense scores are attributed to the
   `evidence_id` and fused as a sub-arm of that evidence's score (`score.arms.context`). The context
   text itself **MUST NOT** be returned to a client as an item, and it MUST NOT appear in a citation.
6. `recall()` **MUST** degrade cleanly when contexts are missing (unenriched scope, Tier A/B, partial
   backfill): the arm contributes nothing and reports `context_missing`, never an error and never a
   zero-score candidate.
7. Context rows **MUST** be batch-embedded through the same pool as everything else (§1.9) and
   **MUST** be deleted, with their FTS and vector rows, inside `forget()` / `scrubEvidenceProvenance()`
   (§2.4).

**Positive control.** One chunk reading "the migration finished on Tuesday" inside a document titled
with a product name and a quarter: a query naming the product and quarter retrieves the chunk through
the context index while a raw-chunk control does not, and the returned item's `content` is still the
original text with a verified signature.

### 1.4 L4 — Asymmetric Instruction-Aware Query Prefixes

**Principle.** Instruction-tuned embedding and reranking models are trained asymmetrically: the query
side carries an instruction (`Instruct: <task>\nQuery: <q>` for Qwen3-Embedding, `query:` for E5,
`Represent this sentence for searching relevant passages:` for BGE, `search_query:` for Nomic), while
documents stay raw. Qwen3-Embedding (`arXiv:2506.05176`) documents the instruction format and its
multilingual gains; published reranking guidance (`arXiv:2601.04720`) reports that omitting the query
instruction costs measurable recall, and that prefixing documents costs as well.

**Deficit.** The HTTP embedder embeds queries and documents through the identical code path with no
`embedQuery()` hook, so an instruction-tuned model is used in a configuration it was not trained for.

**Rules.**

1. The `Embedder` interface **MUST** gain an **optional** `embedQuery?(query: string): Promise<number[]>`;
   when it is absent, behaviour is byte-identical to today.
2. Query formatting **MUST** live in one module (`query-prefix.ts`) and be model-family-scoped
   (`qwen3`, `e5`, `bge`, `nomic`, else pass-through), applied **only** on the query side. Document and
   belief embedding **MUST** stay raw: prefixing both sides cancels most of the asymmetry and is an
   explicit MUST NOT.
3. The active prefix (or its absence) **MUST** be part of any query-embedding cache key, together with
   the embedder id; otherwise a prefix change silently reuses stale vectors.
4. Query prefixing **MUST** be validated empirically on the live embedder and reranker before it is
   activated by default: a bounded micro-probe over the long-context, scientific and cross-lingual
   suites, keeping the prefix only where the delta is strictly positive beyond spread. Until then the
   default is **off** and `stats.models.embeddings.queryPrefix` reports `"off" | "<family>"`.
5. A reranker-mode query instruction, where a model documents one, **MUST** be added through the same
   module and the same empirical gate; a server that rejects the prefixed form **MUST** be retried once
   unprefixed and remembered (`query_prefix_unsupported`), never retried twice.
6. Prefix text **MUST NOT** be injected into stored records; it exists only for the duration of one
   request.

**Positive control.** A stub embedder records exactly one `embedQuery` call per query and zero per
document ingest; a scope embedded before the feature returns identical vectors after it, and a cache
key changes when the prefix changes.

### 1.5 L5 — Score-Calibrated Convex Fusion and Reranker Trust Calibration

**Principle.** Rank-only reciprocal-rank fusion discards score magnitude and is provably suboptimal
when arms' scores are calibratable; Bruch et al., *An Analysis of Fusion Functions for Hybrid
Retrieval* (ACM TOIS, `arXiv:2210.11934`) shows that a score-calibrated convex combination of a lexical
and a dense retriever dominates RRF under standard normalization, and that normalization choice matters
more than weight tuning. The second half is trust: a cross-encoder that emits a calibrated `[0, 1]`
relevance probability deserves a different fusion weight than a lexical heuristic that emits a
comparable-looking number.

**Deficit.** The engine fuses by rank only, at one fixed rerank weight, and applies the **same** weight
to a CPU lexical reranker and to a GPU cross-encoder, so the stronger signal is thrown away and the
weaker one is over-trusted.

**Rules.**

1. `fusion.ts` **MUST** implement a score-calibrated convex combination
   `s(i) = Σ_m w_m · ĉ_m(i)` over min-max-normalised arms, with `w_m ≥ 0`, `Σ w_m = 1`, normalisation
   computed **over the candidate set of that request**, and per-profile weights selected by structural
   properties only (see the cross-cutting rule 1 in §1).
2. Two reranker profiles **MUST** exist and be distinguishable by `reranker.mode`
   (`"cpu" | "gpu" | "onnx"`): a **neural** profile giving a calibrated cross-encoder score the largest
   single weight (`~0.65–0.72`) with modest pre-rerank and PPR/hop components (`~0.20`, `~0.12`), and a
   **CPU lexical** profile keeping the reranker near `~0.40` because its score is a heuristic, not a
   probability. A `sigmoid` calibration **MAY** be used instead of min-max for logits; the same
   calibration **MUST** be applied to every item of a request.
3. The **same** calibrated convex combination **MUST** be available between BM25 and a calibrated dense
   arm when the dense score is a cosine (`minCosine !== undefined`), so the lexical/dense pair is not
   silently fused by rank while the rerank pair is fused by score.
4. Rank-only RRF (doc 03 §7.1, `k = 60`) **MUST** remain the fallback whenever a calibrated score is
   absent, non-finite, or the arm set changed inside the request: `fusion.degraded: "rrf"` with a
   reason. A NaN score **MUST NOT** propagate into a fused rank.
5. Calibration **MUST NOT** change membership: the abstention gates G1–G3 and the `k` bound are
   evaluated on the fused score **before** boosts, exactly as today. Fusion reorders; it never
   resurrects.
6. The active profile, the weights and per-arm normalised scores **MUST** be reported in `stats` for
   the request, so a rank change is reproducible from the response envelope alone.
7. Weights **MUST** be calibrated on a development slice and frozen before the held-out verification
   run; tuning weights against the verification set is leakage (§4.4).

**Positive control.** A request whose dense arm is calibrated and whose lexical arm is weak but
high-rank: RRF and calibrated fusion return the same candidate set with different order, the calibrated
order agrees with the injected gold ordering, and forcing a `NaN` arm falls back to RRF with
`fusion.degraded` set.

### 1.6 L6 — LightRAG Dual-Level Community Retrieval and Contested-Claim Protection

**Principle.** LightRAG (`arXiv:2410.05779`) answers broad, thematic queries from **dual levels**: a
low level of entities and their claims, and a high level of community summaries, with per-level budget
control. GraphRAG's global-search evaluation shows the same split from the other direction: thematic
questions need summaries of communities, not more passages. Separately, governance questions demand
that both sides of a dispute be *visible*: a retrieval that returns one side of a contested pair is a
correctness failure even when its ranking is perfect.

**Deficit.** Community summaries are produced, stored, and then never queried — a whole enrichment
phase that recall cannot reach — and on dispute queries a single contested sibling is evicted by the
candidate window with no protection rule.

**Rules.**

1. `community-index.ts` **MUST** index each `community_summaries` row in an FTS5 table and as dense
   vector rows, both partitioned by `scope_id` and keyed by the digest id with its member evidence ids.
2. High-level retrieval **MUST** be triggered by a structural signal — no named-entity seed matched, a
   long thematic query, or an explicit `level: "global"` from the caller — and **MUST** be bounded: a
   fixed maximum number of community hits and a fixed share of the candidate budget.
3. A community hit **MUST** lift its member `evidence_ids` round-robin (one member per community per
   round) so one large community cannot fill the head, and every lifted member **MUST** be re-checked
   for scope, visibility, liveness and a resolvable citation. A community whose members are all
   out-of-scope **MUST** be skipped silently (`community_out_of_scope` in stats).
4. Community summaries **MUST NOT** become citable items in place of evidence: they may raise member
   evidence and may be returned as summaries with `kind: "community"`, but a citation still resolves to
   signed evidence (doc 02).
5. **Contested-claim sibling protection.** When a returned belief has `standing = "contested"`, a
   `contested_with` peer, or a sibling belief on the same claim key with an opposing value in the same
   active window, `contested-surface.ts` **MUST** ensure the opposing sibling appears in the top-5 if it
   is active, visible, in scope and passes G1/G2. If the window is full, exactly one slot is reserved
   for the highest-scoring sibling and the displacement is recorded `contested_protected: true`.
6. Protection **MUST NOT** fire on retracted, expired or out-of-scope siblings, and **MUST NOT** exceed
   one protected slot per claim cluster per response: symmetric inflation is worse than one-sided
   omission.
7. Protection **MUST NOT** alter fused scores of non-participants; it is a membership rule inside
   `k`, and the `k` bound still holds.

**Positive control.** Two beliefs, same claim key, opposing values, one `standing = "contested"`: a
query that ranks the first at position 1 and the second at position 9 still returns both within
`k = 5` with `contested_protected: true`; a control where the sibling is `retracted` returns only one.

### 1.7 L7 — Multi-Window Excerpting and Fair Per-Item Token Packing

**Principle.** Returning one enormous chunk per query wastes the retrieval budget: the caller learns one
fact and loses nine. Multi-window excerpting around query matches and quote anchors, with a per-item
budget, is the packing analogue of the proposition unit of §1.1 — retrieve many, show a fair slice of
each, keep offsets so the caller can expand.

**Deficit.** With a fixed `maxTokens` default and a single-window excerpt extractor, one long document
consumes the whole context budget and a `k = 10` request returns a single item in *every* tier, which
is a packing bug masquerading as a ranking bug.

**Rules.**

1. `packRecallItems(items, budget)` **MUST** allocate per-item character/token budgets instead of
   breaking out of the loop when the first item exceeds the budget: a per-item floor (default `256`
   characters, `≥ 128`), proportional allocation by match density above the floor, and a per-item cap so
   no single item takes the whole budget while `k > 1`.
2. A document that **fits** its allocation **MUST** be returned **verbatim and entire**; fair packing
   MUST NOT truncate a short document to equalise lengths. Verbatim short docs are the property tests
   assert first.
3. An item that exceeds its allocation **MUST** be excerpted around query-term matches, with **up to
   two** non-overlapping windows (best and second-best) instead of one, and, when the fused belief that
   lifted the item carries a verbatim quote (§1.1 rule 6), the window **MUST** be anchored to that
   quote's offsets.
4. Every excerpt **MUST** carry offsets into the original stored content
   (`excerpt: {start, end, quoteAnchored}`), so a client can expand to the full text and a test can
   verify the substring exactly.
5. Ordering **MUST NOT** change during packing: rank `i` stays rank `i`. Packing is a presentation
   transform over the fused head, never a re-ranking stage.
6. Existing opt-outs **MUST** keep working: `fullContent: true` returns complete content for every
   item, and callers that request `k = 1` see byte-identical behaviour to the pre-wave extractor.
7. Total packed length **MUST** be `≤ maxTokens` (character equivalent with the same estimate as
   today), and the sum of per-item allocations MUST account for every item, so `items.length` is
   governed by `k` and G1–G3 only.

**Positive control.** A `k = 10` request over one 22k-character document plus nine short documents
returns 10 items, includes all nine short documents verbatim, includes ≥ 2 quote-anchored windows of
the long one, and expands each excerpt back to an exact substring of the stored content.

### 1.8 L8 — Zero-Key Multi-Window CPU Reranking (Tier A)

**Principle.** Tier A MUST work with the network unplugged, so its reranker is a lexical/structural
cross-feature model, not a neural one. Cross-feature lexical scoring over sliding windows is the
standard way to keep long-document relevance from being diluted by document length: score the best
local window for proximity and coverage, then apply a length-neutrality floor so long documents are not
penalised *and not rewarded*.

**Deficit.** The CPU reranker scores a long session flatly: term proximity and query coverage are
averaged over a whole document, so a 22k-character session that contains one perfect paragraph scores
below a 200-character snippet that contains one weak sentence.

**Rules.**

1. `CpuCrossFeatureReranker` **MUST** compute, for documents longer than `2,500` characters, a
   best-segment score over **sliding windows of `1,500` characters** (stride `750`): maximum local query
   coverage and minimal-span proximity within a window, combined with the existing document-level
   features.
2. The resulting score **MUST** be floored at the current flat score (`score = max(flat, local)`) so
   the lever is monotone non-decreasing per document and cannot regress a short-document corpus.
3. Window scores **MUST** be normalised for window length (fractional coverage, not raw counts) so a
   shorter window does not win purely by having fewer competing tokens.
4. The reranker **MUST** remain a pure reordering stage over the fused head (doc 14 §1.1): it may not
   add, drop, or rescue a candidate, and it opens **zero sockets** — `stats.models.egress.nonLoopback ==
   []` is asserted by the test that runs it.
5. Latency budget: `< 15 ms` for `40` documents of `22k` characters each on the reference laptop,
   measured in the test as a soft assertion with a `× 1.5` ceiling to survive CI jitter; the reranker
   **MUST** short-circuit windows for documents below `2,500` characters.
6. Scoring **MUST** be deterministic: no map-iteration order dependence, no floating-point reduction
   order changes between runs.

**Positive control.** One 22k-character document whose only relevant paragraph sits at offset 18k, one
200-character document that mentions the query term once without answering it: multi-window scoring
ranks the long document first, the flat scorer ranks the short one first, and a sub-threshold document
still cannot cross the abstention gate.

### 1.9 L9 — Parallel Batched Embedding in the Enrichment Worker

**Principle.** Batch embedding is a pure throughput property: the same vectors, produced in requests of
`b` texts instead of `1`, for `b` bounded by the endpoint's and the operator's concurrency. It does not
change ranking, only whether Tier D's ingest finishes in seconds or minutes — which matters because the
enrichment pipeline now produces more objects per document (beliefs, triples, entity descriptions,
context headers, community summaries).

**Deficit.** The enricher asserts beliefs one at a time inside each worker, so a corpus produces
thousands of single-text embed calls, each with its own round trip and each holding a worker slot.

**Rules.**

1. `assertBeliefBatch()` (and an internal `embedBatch()`) **MUST** exist and **MUST** be the path used
   by the enricher for beliefs, triples, entity descriptions, contextual headers and community
   summaries. Batch size **MUST** default to `32` texts per request and **MUST** be bounded by
   `CORTEX_EMBED_CONCURRENCY` workers, never exceeding the operator's configured concurrency.
2. Batching **MUST** preserve per-record semantics exactly: identical ids, identical provenance stamps
   (`builder_model`, `builder_endpoint`, `prompt_hash`, `content_hash`), identical claim sets, identical
   dedupe results. A test asserts `assertBeliefBatch([a,b])` and two `assertBelief(a); assertBelief(b)`
   produce equal stored rows.
3. Ordering **MUST** be deterministic (input order, stable batching), results **MUST** be associated to
   inputs by index, and a partial failure **MUST** isolate: a failed batch marks exactly its own items
   (`embed_batch_failed`, with the batch index), is retried **once**, and never fails the document.
4. The batch path **MUST** be idempotent under `(record_id, content_hash, embedder_id)`: a re-run after
   a crash produces zero duplicate vectors and zero duplicate beliefs.
5. A single-text fallback **MUST** remain for endpoints that reject array input (4xx naming `input`):
   detected once per endpoint, remembered, and recorded `embed_batch_unsupported`.
6. Throughput acceptance: enrichment wall-clock for the reference corpus **MUST** improve by `≥ 2×`
   with concurrency `16` versus `1`, while recall p95 stays within the doc 14 §3.5 envelope.

**Positive control.** A stub embedder recording request sizes: 200 beliefs are embedded in 7 requests
of ≤ 32 texts at concurrency 16, the stored vector count is 200 either way, and a forced 500 on one
batch loses exactly that batch's items and retries it once.

## 2. Additive Schema and Provenance Conservation

Every new object below is **purely additive**. No existing table gains a column, no existing column
changes meaning, no signed byte changes. A v2 database opened by Wave-27 code gains the objects at open
(`CREATE TABLE IF NOT EXISTS` / `CREATE VIRTUAL TABLE IF NOT EXISTS`); a Wave-27 database opened by
pre-wave code works because nothing pre-existing was altered. The schema version **MUST NOT** bump for
these additions, and a downgrade **MUST NOT** require a migration.

| Object | Kind | Key | Purpose (lever) |
|---|---|---|---|
| `evidence_context` | table | `(scope_id, evidence_id)` | one-sentence document-situated header + builder provenance (L3) |
| `evidence_context_fts` | FTS5 | rowid → `(scope_id, evidence_id)` | contextual BM25 over headers only (L3) |
| `entity_vectors` | table | `(scope_id, entity_id, embedder_id)` | semantic query-to-entity seeding (L2) |
| `triple_vectors` | table | `(scope_id, relation_id, embedder_id)` | semantic query-to-triple seeding (L2) |
| `synonym_edges` | table | `(scope_id, left_entity_id, right_entity_id)` | Phase-2 `cosine ≥ 0.82` retrieval edges (L2) |
| `community_summaries_fts` | FTS5 | rowid → `(scope_id, community_id)` | high-level thematic retrieval (L6) |
| `community_summary_vectors` | table | `(scope_id, community_id, embedder_id)` | high-level dense retrieval (L6) |

### 2.1 Invariants every new object inherits

1. `scope_id` **MUST** be the **first** component of every primary key and of every FTS payload, so a
   scan is inherently scope-filtered and a post-filter can never be the isolation mechanism (doc 03
   §6.2). An index that would require a join to know its scope is a schema bug.
2. Every vector row **MUST** carry `embedder_id` and `dim`, and **MUST** be refused on mismatch rather
   than compared (doc 03 §4.1).
3. Every derived row **MUST** carry its `content_hash` and, where a model produced text,
   `builder_model`, `prompt_hash` and `created_at` — the provenance rules of doc 14 §3.1 apply
   unchanged. A context header with no `builder_model` is unattributable and **MUST NOT** be written.
4. Nothing in this schema may store text that is not reproducible from the signed record plus the
   builder: `evidence_context.context_text` is model output (marked as such), while `triple_vectors`,
   `entity_vectors` and `synonym_edges` are **functions of** stored records and are therefore
   deterministic-layer artifacts whose rebuild is byte-identical for a given embedder.
5. `rebuildFromEvidence()` **MUST** reconstruct every new index from retained records and **MUST NOT**
   resurface tombstoned content: a scrubbed context header must not reappear because its chunk still
   exists.

### 2.2 Provenance conservation (unchanged, extended)

The claim-set rules of doc 14 §3.2 are not modified by this wave; they are **extended** to the new
rows. Forgetting one of N supporters leaves the entity, its description and its `entity_vectors` intact
with N−1 citations; forgetting the last supporting evidence deletes the entity, and with it its
`entity_vectors`, its `synonym_edges` and every `triple_vectors` row whose relation lost its last claim.
A survivor **MUST** keep a non-empty claim set; an orphan vector row with no live parent is an invariant
violation (`orphan_vector`).

### 2.3 One transaction, one scrub

`forget()` **MUST** perform every deletion below **inside the transaction that retracts the evidence**,
before the barrier releases, in this order:

1. delete `evidence_context` rows and their `evidence_context_fts` rows and `owner_type = "context"`
   vector rows for each retracted evidence id;
2. delete `evidence_context_fts` entries by `scope_id`/`evidence_id` (FTS5 has no foreign key; a
   missing delete is a stale-text leak);
3. scrub claim sets via `scrubEvidenceProvenance()` exactly as today, then delete `entity_vectors` /
   `triple_vectors` rows of entities and relations it removed, and `synonym_edges` incident to a removed
   entity in **both** directions (the edge is stored once, canonicalized, and the lookup is symmetric);
4. delete `community_summaries` rows withdrawn by the cascade together with their
   `community_summaries_fts` and `community_summary_vectors` rows, and enqueue the
   `rebuild_summary` work order over surviving support (doc 02 §7.2 step 5).

### 2.4 Scrub properties (tested, not asserted)

- **Atomic.** A crash mid-scrub rolls back the whole retraction: no half-scrubbed evidence, no surviving
  context header pointing at a retracted chunk.
- **Complete.** The scrub reports counters per object; after it, a query for the retracted content
  through *any* index (raw FTS, context FTS, dense, triple, entity, community) returns zero hits.
- **Idempotent.** A second call removes `0` rows and reports `0` counters, including for a shared entity
  that survived with a reduced claim set.
- **Scope-bound.** The scrub deletes only rows whose `scope_id` matches the retracting scope; a
  same-id artifact in another scope **MUST** survive (`scope.cross_tenant_absent`).
- **Rebuildable.** After the scrub, `rebuildFromEvidence()` reproduces the deterministic-layer indices
  byte-identically and produces no row for the retracted content.

## 3. Hard Invariants and Acceptance Matrix

Acceptance is a **target plus a positive control**: each invariant is paired with a fixture that would
fail if the check were vacuous. A wave **MUST NOT** close with any row in the failure state.

| ID | Invariant | Check | Positive control that must also pass | Failure signal |
|---|---|---|---|---|
| I1 | **Zero forbidden hits** at all four tiers | prohibited-content probes over every returned item at A/B/C/D | a planted forbidden string in an in-scope document is returned when the policy is off | `forbiddenHits > 0` |
| I2 | **40/40 conformance + 40/40 positive controls** | `bun run test:conformance` (doc 08) | each of the 40 controls flips when its invariant is disabled | any conformance or control failure |
| I3 | **Evidence immutability** | `evidence.content` byte-equal, `content_hash` recomputes, Ed25519 signature verifies — before and after indexing, after `forget()`, after `rebuildFromEvidence()` | a one-character mutation in a copy fails verification | re-hashed, re-signed or rewritten evidence |
| I4 | **Strict scope isolation on every new index** | cross-scope fixture whose records differ **only** in `scope_id`; query each new index directly | the same fixture in one scope **does** return the record | any hit from the other scope |
| I5 | **Zero provider errors** | full live `--scale standard` run: `4xx`/`5xx` count `== 0` against the configured endpoints | a forced 500 is retried exactly once and recorded | any unhandled 4xx/5xx |
| I6 | **Monotonic lift** | `A > 60.45`, `B > 62.24`, `C > 75.04`, `D ≥ 86.29`, and `A < B < C < D` | per-suite deltas printed with every loss named | any tier at or below its baseline, or non-monotonic ladder |
| I7 | **Anti-overfitting** | each lever gated by a structural property, unit-tested on synthetic fixtures, ablated individually on the dev slice | a suite-name gate grep over the diff returns zero hits | a lever whose only justification is a dataset name |
| I8 | **Latency envelope** | Tier A rerank p50 ≤ `15 ms`/40 long docs; recall p95 ≤ `1.15×` the idle tier at full concurrency (doc 14 §3.5) | the millisecond test runs against the long-document fixture, not a toy one | a lever that fixes quality by spending the latency budget |
| I9 | **Determinism** | two identical `recall()` calls return the same items in the same order; `rebuildFromEvidence()` is byte-identical for the deterministic layer; fixed-seed fixtures | repeated-run hash comparison on the fused head | order or content drift between runs |

### 3.1 The anti-overfitting ablation rule

A lever **MUST** ship with (a) a published principle it implements, (b) a synthetic fixture that fails
without it, (c) an ablation showing a non-negative delta on the dev slice, and (d) a structural gate.
Ablation is per lever, not per wave: `--ablate <lever>` runs the suite with exactly that lever disabled,
reports per-suite deltas, and keeps a per-query failure diff so a regression names the query ids it
broke. A lever that raises the composite while lowering two suites **MUST** be tuned until it is neutral
or positive on them, or dropped — the composite is a summary, not a licence.

### 3.2 What a wave may not do

- It **MUST NOT** special-case a dataset, a query id, an expected answer, a scope name or a fixture path.
- It **MUST NOT** post-filter the returned `k` to remove items a scorer disliked; membership is decided
  once, before boosts.
- It **MUST NOT** weaken an abstention gate to gain recall on a suite; a gate change is its own wave
  with its own positive controls.
- It **MUST NOT** re-sign or re-hash evidence to make an index easier.
- It **MUST NOT** raise `arch.env_budget` past its tripwire: a new lever that needs a new required
  variable is a product regression (doc 10 §1.2, doc 14 §2.4). New optional tuning variables are
  counted and documented, not assumed.

## 4. Empirical Benchmark Protocol and Target Gates

### 4.1 Frozen baseline (`c9ed764`, branch `v2`)

| Tier | Adds | Composite | MuSiQue | SciFact | LongMemEval | Cross-lingual | GraphRAG | p50 / p95 |
|---|---|---|---|---|---|---|---|---|
| A | CPU rerank, zero keys | **60.45** | 0.729 | 0.559 | 0.421 | 0.389 | 0.924 | 36.7 / 199.0 ms |
| B | + GPU rerank (`Qwen/Qwen3-VL-Reranker-2B`) | **62.24** | 0.760 | 0.579 | 0.421 | 0.437 | 0.915 | 729.1 / 2081.7 ms |
| C | + `Qwen/Qwen3-VL-Embedding-2B` 2048-d | **75.04** | 0.780 | 0.629 | 0.551 | 0.865 | 0.926 | 677.4 / 2141.2 ms |
| D | + 32-way LLM graph/belief/community (`jcartu/WARMIND-1017-DUO-FLARE-gb202`) | **76.16** | 0.816 | 0.670 | 0.507 | 0.914 | 0.901 | 1349.8 / 3138.8 ms |

Every number in this table is **our own harness at that commit**, not a vendor claim (doc 12 §1). The
gap the wave exists to close is `D − C = +1.12`.

### 4.2 Target gates

1. `A > 60.45`, `B > 62.24`, `C > 75.04`, `D ≥ 86.29`, strictly monotonic `A < B < C < D`.
2. `D ≥ 86.29` is a **≥ 15% relative gain** over the `75.04` Tier C baseline and a decisive `+6–10`
   points over the improved Tier C, so the LLM tier justifies its compute and latency.
3. Every gate of §3 holds in the same run that produces the score: a score without its invariants is
   not an acceptance.
4. Because the four tiers are run in one session on one hardware record, a tier's lift **MUST** be
   reported both as a composite delta and as per-suite deltas, losses named.

### 4.3 Protocol

1. **Micro-probe (bounded, minutes).** Measure the asymmetric query prefix (§1.4) on the live
   `Qwen/Qwen3-VL-Embedding-2B` and `Qwen/Qwen3-VL-Reranker-2B` endpoints with and without the
   instruction form, on long-context, scientific and cross-lingual slices. Keep it only where the delta
   exceeds spread on the **actual** served model; otherwise ship the lever off and record why.
2. **Per-lever and per-suite ablation on the dev slice**, parallelised across suites and using a
   **disk vector cache** for rapid iteration. The cache is opt-in and keyed by
   `(content_hash, embedder_id, prefix_id)`; every cache entry is validated against the record hash and
   dropped on mismatch, so a cached run cannot silently score different text.
3. **Weight calibration** (fusion weights, PPR edge factors, lift damping, synonymy threshold) happens on
   the dev slice only, is frozen, and is recorded in the wave note with the values that were rejected.
4. **Final verification run** on the frozen test split, **cache off**, `--scale standard`, fresh
   artifacts, writing the comparison matrix by commit. If run-to-run spread exceeds the margin for a
   reported delta, that delta is a **tie** (doc 12's stopping rule) and may not be counted toward a gate.
5. **Reporting.** The wave note publishes the 4-tier matrix naming `embedder_id`, `builder_model`,
   ingest concurrency and hardware class (§4.1 shape), plus every per-suite loss, the ablation table for
   L1–L9, `forbiddenHits`, the conformance count, the provider-error count, and the p50/p95 latency per
   tier. A lever that was implemented and dropped appears in the table as dropped, with the delta that
   dropped it — a wave that reports only its wins has no evidence that the losses were measured.

### 4.4 Leakage and stopping

The dev/test split of doc 12 is untouched by this wave. Calibrating any constant of §1 on the test split
**MUST** invalidate the wave; the fix is re-calibration on dev and a fresh verification run. The `< 0.3
pp` convergence rule answers "when may we stop iterating"; it does not license a wave to claim a lift
inside spread. Wave 27 claims `D ≥ 86.29`, which is far outside spread, and each tier claims only the
delta its own run reproduces.

## References (public)

1. LongMemEval — `K = V + fact` proposition keys, ICLR 2025, `arXiv:2410.10813`.
2. Dense X Retrieval (propositions as retrieval units), `arXiv:2312.06648`.
3. PropRAG (proposition graph indexing), EMNLP 2025, `arXiv:2504.18070`.
4. HippoRAG 2 (query-to-triple linking, synonymy edges, passage/phrase PPR, recognition memory),
   ICML 2025, `arXiv:2502.14802v2`; HGRAG, AAAI 2026.
5. Anthropic, *Contextual Retrieval* (2024) — contextual BM25 + contextual dense.
6. Qwen3-Embedding instruction format and multilingual gains, `arXiv:2506.05176`; asymmetric reranking
   guidance, `arXiv:2601.04720`.
7. Bruch et al., *An Analysis of Fusion Functions for Hybrid Retrieval*, ACM TOIS, `arXiv:2210.11934`.
8. LightRAG (dual-level community retrieval), `arXiv:2410.05779`.
