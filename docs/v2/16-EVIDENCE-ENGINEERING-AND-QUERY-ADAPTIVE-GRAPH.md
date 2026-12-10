# 16 — Evidence Engineering, Query-Adaptive Graph Control and Decisive Tier D Separation

**Status:** normative for the eight levers of Wave 28 (L1–L8), the additive evidence-engineering index
schema, the frozen leaf-module interface contract, the two honesty suites that measure multi-hop and
synthesis separation, and the acceptance matrix that decides whether a lever ships. Descriptive where
it restates [`14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`](./14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md)
(the 4-tier ladder) or [`15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md`](./15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md)
(the Wave 27 levers and additive indices this wave extends).

**Depends on:** [`02-RECORD-AND-DERIVATION-MODEL.md`](./02-RECORD-AND-DERIVATION-MODEL.md) (evidence
immutability, Ed25519 provenance, `derived_from`, barrier-first cascade, `forget()`),
[`03-RETRIEVAL-AND-GRAPH-ENGINE.md`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md) (five arms, RRF, PPR reset
vector, abstention gates G1–G3, `embedder_id`/`dim` space discipline, scope-as-predicate),
[`08-ROADMAP-AND-BENCHMARKS.md`](./08-ROADMAP-AND-BENCHMARKS.md) (40-test conformance gate, poison
containment suite), [`09-MODELS-AND-MULTIMODAL.md`](./09-MODELS-AND-MULTIMODAL.md) (the four roles; a
model's maximum authority is **demotion**), [`12-BENCHMARKS-AND-CONVERGENCE.md`](./12-BENCHMARKS-AND-CONVERGENCE.md)
(judge-free suite, paired statistics, the `< 0.3 pp` stopping rule),
[`14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`](./14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md) (4-tier
ladder, three-phase enrichment, `arch.env_budget`), and
[`15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md`](./15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md)
(Wave 27 levers L1–L9, the additive index schema and its provenance rules). Keywords MUST / MUST NOT /
SHOULD / MAY follow RFC 2119.

## 0. One paragraph

Wave 27 moved the ladder and, for the first time, made the fourth tier more than run-to-run noise: at
`W27F` the frozen `--scale standard` run scored **A `68.10` → B `72.81` → C `85.85` → D `88.04`**, with
Tier D winning on multi-hop and cross-lingual suites and tying the single-hop suites inside spread — but
Tier D paid **2.4×** the latency for **+2.19** composite (`p50 1750 ms` versus Tier C's `735 ms`), and
`+2.19` is not the **+10 pp** separation a graph tier has to earn. Wave 28 does two different jobs at
once. **Phase 1 (zero-LLM evidence engineering)** makes the graph *structurally correct*: sentence-scoped
primary/explicit/incidental subject mentions, acronym and demonym canonicalisation, residual-gated
hop-2/3 expansion, provenance-conditioned two-hop passage-chain reranking, a deterministic write path
with explicit `supersedes` chains, and conformal evidence-set sizing — lifting **A, B and C** without one
LLM call in the read path. **Phase 2 (query-adaptive graph control)** makes Tier D **decisive where graphs
actually pay** (hidden bridges, multi-hop chains, cross-document synthesis) and **byte-identical to Tier C
where they do not** (single-hop lookup, memory recall, cross-lingual paraphrase), through a deterministic
zero-oracle confidence router, a bounded exploration policy, a semantic-gain edge class, coreference-first
schema-guided extraction and accountable abstention. The two properties that make the number mean
anything are unchanged from Wave 27 and are restated as invariants here: **signed, immutable evidence**
(`evidence.content`, `content_hash` and the Ed25519 signature are untouched by every lever) and
**scope-as-partition** (every new index takes `scope_id` as its first key component, never a post-filter).
A lever that cannot be unit-tested on synthetic fixtures, ablated to a non-negative delta and justified
by a published principle MUST be dropped rather than gated by a dataset name.

## 1. The Eight Levers

Each lever is stated as the published principle, the measured deficit at `W27F`, the normative rules,
a positive control that must fail without the lever, and the gate that decides whether it ships. Reason
codes are lower-snake-case and appear in `stats`, so an operator can distinguish "lever skipped" from
"lever fired and lost".

Two cross-cutting rules apply to **all eight** levers, verbatim from Wave 27:

1. A lever **MUST** be gated by a *general structural property* of the request or the record — item
   type, hop count, mention class, score margin, provenance availability, facet count, connector
   presence, reachability depth. A lever **MUST NOT** be gated by dataset name, suite name, query id,
   expected answer, fixture path or scope naming convention.
2. A lever that lowers any suite by more than the wave spread **MUST** be tuned to neutral-or-positive
   or dropped before the wave closes. The composite is a summary, not a licence; a delta inside spread
   is a **tie** and may not be counted toward a gate (doc 12 §7).

Phase 1 levers (L1–L4) are **zero-LLM** on the read path and, where they touch the write path, are
zero-generative by construction. Phase 2 levers (L5–L8) may call a model, but only inside the bounds
of §1.5 and only on queries the router escalates; the cost is reported, never hidden behind the
composite.

### 1.1 L1 — Sentence-Scoped Subject Mentions and Acronym/Demonym Canonicalisation

**Principle.** Ontology-RAG (`arXiv:2612.05414`) compiles a raw repository into a normalised
subject–document ontology whose definition vocabulary is fixed at twelve kinds, and records
**sentence-scoped `SubjectMention` incidences**, which raise complete gold-chain connectivity to
**88.1% (MuSiQue) / 69.1% (2Wiki) / 88.9% (HotpotQA)** with **zero offline LLM calls**; its light mode
then evaluates one fixed `VirtualSet` expression per corpus with zero query-time LLM calls. The load-bearing distinction is that a sentence which merely *contains* an
entity is not the same evidence as a sentence which *asserts* something about it, and that a canonical
subject can be reached through an acronym or a demonym without a generative resolver.

**Deficit.** At `W27F` `packages/core/src/auto-graph.ts` normalises names and emits surname aliases but
carries no mention class and no sentence incidence: a passing mention and an asserted claim are
indistinguishable at retrieval time, so a hop that lands on an incidental occurrence is scored exactly
like a hop that lands on the assertion. Acronyms ("the Fed") and demonyms ("Keynesian", "Berliner")
never resolve to the canonical subject unless an alias belief happened to encode them, and gold-chain
connectivity is not instrumented at all, so the deficit is invisible rather than small.

**Rules.**

1. Every mention **MUST** carry `mentionClass: "primary" | "explicit" | "incidental"`, assigned by the
   highest applicable class: `primary` = the grammatical subject or patient of the clause, or the named
   argument of a typed relation; `explicit` = a full canonical-name occurrence that is not `primary`;
   `incidental` = any other surface occurrence. A span is never both `primary` and `explicit` — the
   higher class wins, and the classification is total (every mention has exactly one class).
2. Canonicalisation **MUST** be attempted in exactly this order, resolving at the first success: exact
   normalised match (`entities.name_norm`) → alias match (`entity_aliases.normalized_alias`) → NFC +
   casefold acronym match against an alias with **≥ 2 tokens** → demonym/gentilic suffix rules (`-er`,
   `-ian`, `-ese`, `-i`) applied **only** when the base form resolves to exactly one entity in scope.
   Ambiguity (two or more candidates after the applicable step) **MUST** leave the mention unresolved
   (`resolution = "unresolved"`, `entityId = null`); guessing is forbidden, and a resolved-by-demonym
   mention **MUST** record `resolution = "demonym"` so the inference is auditable.
3. An incidence **MUST** be stored for `(scope_id, evidence_id, sentence_index, start_offset,
   end_offset, entity_id, mention_class)` with offsets in **original-document coordinates**, a copy of
   the evidence `content_hash` at derivation time, and the deterministic resolution path. Offsets **MUST
   NOT** be recomputed against an excerpt: an excerpt is a presentation artefact.
4. Incidences **MUST** be additive and **MUST** be scrubbed inside `forget()` (§2.5). A mention whose
   stored `content_hash` no longer matches the live evidence row **MUST** be treated as absent and
   recomputed, never inherited: a changed passage cannot keep a stale mention table.
5. Hop expansion **MUST** prefer `primary` and `explicit` incidences as seeds and **MUST** treat
   `incidental` incidences as a fallback only after primary/explicit seeds are exhausted. An incidental
   mention **MUST NOT** enter the PPR reset vector while any primary or explicit seed exists in scope.
6. Sentence segmentation **MUST** be deterministic (stable indices, no locale-dependent break
   heuristics), and the compile **MUST** be a pure function of stored text plus the entity/alias tables:
   no network, no clock, no model, in keeping with L4.
7. A mention table **MUST NOT** be used as a citation source. Mentions locate evidence; citations still
   resolve to signed evidence (doc 02).

**Positive control.** A three-sentence fixture where sentence 1 asserts "*Acme acquired Beta in 2019*",
sentence 2 mentions Acme only in a list, and sentence 3 says "*the Berliner subsidiary*": the compile
yields `primary` for the sentence-1 subject, `incidental` for the sentence-2 occurrence, and a
`demonym`-resolved mention in sentence 3 **only** when exactly one Berlin-based entity exists in scope;
adding a second such entity flips sentence 3 to `unresolved`. Hop expansion from the query reaches the
sentence-1 assertion before the sentence-2 list, and a rebuild reproduces the incidence table
byte-identically.

**Gate.** `evals/tier-ladder/src/connectivity.ts` reports complete gold-chain connectivity per suite and
per hop depth; the `W28F` target is **≥ 0.85** on the MuSiQue 2-hop slice (paper: 88.1%), measured
before and after in the same harness. The lever ships only if it is non-negative on all five frozen
suites and opens zero sockets.

### 1.2 L2 — Orthogonal Vector and Lexical Residual Gating for Hop 2/3

**Principle.** Ontology-RAG's light mode gates multi-hop expansion with `nearest_residual` and
`fts_residual` operators: each hop is searched for what the query has **not yet covered**, instead of
re-running the same query in the same space, which is how a bipartite expansion avoids re-spending its
budget on tokens the seeds already matched.

**Deficit.** `packages/core/src/engine.ts` `multiHopExpansionHits()` chains IRCoT-style bridge names into
hops 2/3, but the **chained hops run FTS-only** — the dense leg is skipped whenever `chained` is true —
so a bridge related semantically but not lexically is unreachable. No hop subtracts what the query has
already covered, so an unchained hop spends its `MULTIHOP_HITS_PER_LEG = 8` budget on tokens the seeds
already matched. The existing bounds are `MULTIHOP_MAX_SUB_QUERIES = 3` and `MULTIHOP_MAX_HITS = 14`.

**Rules.**

1. With hop-1 seeds `S0` (top **≤ 5** typed, visible, in-scope seeds) and their unit vectors `v_i`, a
   **chained hop MUST gain a residual vector leg**: `r_i = normalize(q − 0.55 · ⟨q, v_i⟩ · v_i)`. The
   gate exposes `nearest_residual(r_i, k ≤ 8)` per seed, unions the per-seed result lists with
   reciprocal-rank fusion (`k_rrf = 60`), and applies the **same** visibility, scope, temporal and
   standing filters as the existing legs. Residual hits are candidates, never an exemption from a gate.
2. An **unchained hop's** FTS leg **MUST** use the lexical residual `Q_rem = Tokens(q) \ Tokens(S0)`
   when that set is non-empty, and the full token set otherwise. `fts_residual(Q_rem)` **MUST** dedupe
   against every hop already visited in the request, and the dedupe **MUST** be by record id, not by
   query string, so a reworded sub-query cannot resurrect a visited record.
3. The damping constant `0.55` **MUST** be a frozen calibrated constant recorded in the wave note with
   the values rejected on the dev slice. It is a global constant, **MUST NOT** be a per-suite knob, and
   a change to it **MUST** be its own wave with its own positive controls.
4. If `|S0| = 0`, the gate **MUST** be a no-op and the existing expansion **MUST** run unchanged
   (SHREK's "missing seed entities can produce empty retrievals" is a real failure mode; fail open here,
   fail closed on ambiguity in L1). An embedding error **MUST** degrade to the existing dense-leg
   behaviour and record `residual.embedding_error`, never fail the request.
5. The residual leg **MUST NOT** replace the hop-1 dense leg, and it **MUST NOT** raise a hop-2/3 hit
   above a hop-1 exact match: it is an expansion gate, not a re-ranking of the first hop.
6. Per-seed residual lists **MUST** be deterministic: seeds sorted by `(weight desc, id asc)`, ties in
   fusion broken by `(score desc, id asc)`, so the same seeds produce the same hop-2 list across runs.

**Positive control.** A two-hop fixture where the hop-2 passage shares **no token** with the query but
sits close to the residual direction: the FTS-only baseline misses it, the residual gate retrieves it,
and a decoy passage that repeats hop-1 tokens without adding coverage is excluded by `Q_rem`. With
`|S0| = 0` the gate is a no-op and the request returns the pre-lever list unchanged.

**Gate.** MuSiQue/2Wiki `allSupport5 ≥ 0.62` at Tier C (from `0.525`) with SciFact and LongMemEval
`Δ ≥ −0.002`; hop latency p95 **MUST NOT** rise by more than 15%.

### 1.3 L3 — Provenance-Conditioned Cross-Encoder Reranking and Two-Hop Passage-Chain Scoring

**Principle.** SHREK (`arXiv:2611.35414`) stays local: it walks out from the entities the question names
over a relation-labelled graph and scores **passage chains jointly** with a pretrained cross-encoder,
matching HippoRAG 2 within 1.1 Token F1 on average with **no retrieval-time LLM**, and its own failure
analysis localises the supported regime at **two hops** and the failure mode at **missing seeds**.
Ontology-RAG Lemma 1 supplies the cheap bridge signal: a bridging sentence `π(p2)` gives a second-hop
passage the context it lost when it was indexed alone.

**Deficit.** `packages/core/src/reranker.ts` scores each candidate passage in isolation, so a bridge
passage that is only relevant *given* its predecessor is demoted by construction — the published
"standard cross-encoders demote unstated second-hop passages" inversion. The entity-scoped `claim_key`
fix has removed the *single-hop* drop (`scifact −0.1`, `longmemeval −0.1`, `crosslingual +1.2` at
`W27F`), but the structural inversion remains for genuinely unstated second hops, measured as
`musique_2wiki` `allSupport5 = 67.5%`.

**Rules.**

1. A **chain** is `p1 → e → p2` backed by **either** (a) a zero-LLM L1 `SubjectMention` bridge available
   at every tier: `p1 → SubjectMention(explicit, sentence_index) → Subject → SubjectMention(primary) →
   p2`, carrying the exact bridging sentence `π(p2) = "Title(p1): <sentence mentioning Subject>"`, **or**
   (b) a Tier D relation-grounded evidence link (`evidence_links.kind = "relation_grounded"`, §1.7):
   `p1 → relation_grounded(predicate, sentence_offset) → p2`. Both kinds are scored by the same chain
   scorer; the tier decides which provenance exists, not which scorer runs.
2. Only chains with **provenance on both endpoints** may be scored. A bare `co_occurs` edge **MUST NOT**
   form a chain, and a chain with missing provenance **MUST** fall back to single-passage scoring. An
   invented bridge is worse than a missed one.
3. Provenance-conditioned reranking **MUST** score
   `max(CE(q, p2), 0.95 · CE(q + " [Bridge context — " + π(p2) + "]", p2))` (Ontology-RAG Lemma 1),
   and/or the joint chain score `CE(q, excerpt(p1) ⊕ excerpt(p2))` (SHREK), batched on the configured
   reranker (`mode: "gpu" | "onnx"`). On a CPU-only tier the identical gate **MUST** be evaluated by
   `CpuCrossFeatureReranker`, so Tier A gets the bridge fix with zero sockets.
4. Chain enumeration **MUST** be bounded: `chain_candidates ≤ 2 × k`, chains built only from typed edges
   incident to a seed, chain depth **exactly 2**. Depth 1 uses the plain path; depth ≥ 3 belongs to L5/L8
   because two hops is the supported regime.
5. The chain score **MUST** be combined with the best single-passage score by the provenance-conditioned
   lift `chain_weight = 0.60 · chain + 0.40 · max(single)`, recorded per item
   (`score.arms.chain`), and ablatable as a single unit. The lift **MUST NOT** change membership: the
   abstention gates G1–G3 and the `k` bound are evaluated before it, exactly as in doc 03 §7.2.
6. Enumeration and scoring **MUST** be deterministic: chains sorted by `(score desc, chain_id asc)`,
   `chain_id = sha256("cortex/chain/v1\n" ⊕ canonical({scope, p1, entity, p2}))[0..32]`; the same seeds
   produce the same chains in the same order, and two runs return identical item order.
7. A chain **MUST NOT** cross a scope boundary, and a chain whose `content_hash` no longer matches either
   endpoint **MUST** be discarded rather than scored.

**Positive control.** A fixture where `p1` mentions the bridge entity, `p2` names only the target, and a
fluent decoy names both target and query terms: the single-passage scorer ranks the decoy first, the
chain scorer promotes `p2`, the co-occurrence-only variant scores no chain at all, and a chain whose
`p1` hash is stale is discarded. The CPU path returns the same ordering as the GPU path on the same
fixture.

**Gate.** `beir_scifact` and `crosslingual_semantic` at B/C **≥ `W27F`** (this lever exists to stop the
inversion, so a drop is a direct fail); `musique_2wiki` `nDCG@10 +≥ 2.0` points at Tier C; Tier D
`allSupport5 ≥ 0.68`. Chain enumeration and scoring are reported per tier
(`stats.rerank.chains`).

### 1.4 L4 — Deterministic Write-Path Invariant and Explicit `supersedes` Chains

**Principle.** MGMem (`arXiv:2611.33174`) is a deterministic discriminative-parser pipeline with **no
generative indexing calls**: recurring mentions become an incidence graph, a subject-conditioned
three-stage resolver names the subject, and raw episodes are returned to the reader. LongMemOS
(`arXiv:2612.04831`) is a **zero-LLM, zero-learned-embedding write path** with an append-only store,
SHA-256 verification, an embedded graph index and **explicit `supersedes` chains**, decoupling conflict
tracking from writes.

**Deficit.** Today the *write* path is LLM-free only for Tiers A–C; Tier D extraction is generative, and
belief contradictions are resolved by similarity heuristics rather than an explicit supersedes edge.
Wave 28 must not turn L1 or L7 into new write-time LLM calls, and must not make contradiction handling
depend on embedding similarity — a cosine threshold is a tunable that silently changes which claim wins.

**Rules.**

1. The deterministic layer (mentions, residual gates, chains, router, evidence-set sizing, facets derived from
   stored claims) **MUST** consume only stored text, stored vectors, stored typed edges and stored
   mention incidences. It **MUST** issue no generative call and open no socket. The rule is enforced by a
   socket-counting test that constructs each module with a throwing embedder and a throwing LLM client
   and asserts **zero** calls; a module that needs a model is by definition not in this layer.
2. Every belief or claim that replaces a standing one **MUST** carry `supersedes: <claim_id>` and a typed
   `beliefs.supersedes_belief_id` written **in the same transaction** as the replacement. A transaction
   that writes the replacement without the pointer, or the pointer without the replacement, **MUST**
   roll back.
3. A replayed extraction pass with identical input **MUST** produce an identical supersedes chain; the
   replay key is `(scope_id, claim_key, content_hash)` and a second pass is a no-op. Supersedes chains
   **MUST** be acyclic, same-scope and backward in recorded time; a cycle is rejected
   (`supersedes_cycle`), a cross-scope target is rejected (`supersedes_cross_scope`), and a missing
   parent is rejected (`supersedes_missing_parent`).
4. Conflict resolution **MUST** be structural — the explicit chain — and **MUST NOT** depend on
   embedding similarity, score margin or model judgement at read time.
5. Optional consolidation is asynchronous and **MUST NOT** block a write. `rebuildFromEvidence()` **MUST**
   reproduce the deterministic layer — mention incidences, evidence links, chain order, facets — byte
   identically, and **MUST NOT** resurface tombstoned content.
6. Tier D generative outputs remain model-output and are marked as such (`builder_model`, `prompt_hash`,
   `content_hash`); the deterministic invariant constrains what may be *computed without a model*, not
   what a model may be asked to extract.

**Positive control.** Every Phase-1 module constructed with a throwing embedder and a throwing LLM client
runs to completion with zero calls. A replacement belief writes its supersedes pointer in the same
transaction; a crash before commit leaves neither row. A replayed pass produces the same chain hash; a
cycle attempt is rejected with `supersedes_cycle`; `rebuildFromEvidence()` on the 1,223-document corpus
returns a byte-identical deterministic-layer snapshot.

**Gate.** The determinism suite (I9), the zero-call assertion for every Phase-1 module, and
`rebuildFromEvidence` byte-equality on the deterministic layer of the 1,223-document corpus.

### 1.5 L5 — Zero-Oracle Confidence Router, Bounded Exploration Policy and Heavy Mode

**Principle.** MOSAIC (`arXiv:2609.11065`) frames GraphRAG retrieval as a **per-query control problem**:
an analyzer maps query-specific evidence requirements to a bounded policy over seed selection,
traversal, stopping and evidence selection while graph, index, scoring and reader stay shared; on its
benchmark it reports **+9.96** over the strongest fixed policy with **81.9% fewer paths** and **47.2%
fewer evidence items** than Fixed Wide. Ontology-RAG's mode discipline is the cheap-first half: evaluate
the zero-query-LLM light expression first and escalate to multi-round heavy mode only when the
requirement is not met. Oracle (`arXiv:2610.22734`) adds the serialisation half: a compact typed
edge-list representation of the retrieved subgraph beats prose triples by a wide margin across formats,
so Heavy Mode prompts and the fenced context **MUST** use it.

**Deficit.** The pipeline is **tier-fixed**: the tier decides traversal depth, never the query. There is
no confidence computation after the fast pass and no policy object at all, so Tier D always pays the
graph price — p50 `1750 ms` versus Tier C's `735 ms`, with 104 decomposer calls across 200 queries — and
a Tier D run that would have been served perfectly by the Tier C path still pays for it.

**Rules.**

1. After the fast Tier C pass, the router **MUST** compute a deterministic zero-oracle confidence score
   from stored results only — no gold labels, no LLM, no sampling:

   ```
   cov_score = (0.45·cov2 + 0.35·cov5 + 0.20·doc_diversity5) · length_factor(|Q0|)
   c_conf    = clamp01(0.45·cov_score + 0.30·cal_top1 + 0.25·margin(top1,top5)
                       − 0.30·is_multihop_or_global − 0.25·ambiguous_seed_ratio)
   ```

   where `cov2` / `cov5` measure the fraction of uncovered non-stopword query tokens absent from the
   top-2 / top-5 passages (this is what catches a hidden-bridge query even when Hop-1 scores high on
   `cal_top1`), `doc_diversity5` is the distinct-document share of the top-5, `length_factor` is a
   monotone clamp for long queries, `cal_top1` is the calibrated rerank score, `margin(top1,top5)` is the
   clamp01-normalised gap between the first and fifth fused scores, `is_multihop_or_global = 1` when
   `decomposeQuery().kind !== "simple"` or the query is global, and `ambiguous_seed_ratio` is the
   fraction of named seeds resolving to more than one entity in scope.
2. `τ` **MUST** be calibrated on the dev slice, frozen before the verification run, and recorded with
   the rejected values; it is exposed as `routerTau` on `CortexEngineOptions` with the calibrated value
   as default and a per-request override on `RecallRequest.routing.tau`. `routerTau = 0` **MUST** mean
   "always fast" and reproduce the pre-wave list exactly; it is the ablation switch.
3. If `c_conf ≥ τ`, the request **MUST** return the fast result **unchanged**: identical item ids,
   identical order, identical excerpt spans and byte-identical `fencedContext` to the Tier C response.
   Only `stats.routing` may be added. This is the zero-single-hop-regression mechanism; an item list
   that differs from Tier C on a routed-fast query is a bug, not a quality trade.
4. When `c_conf < τ`, the router **MUST** choose the **smallest** policy that satisfies the request's
   structural requirements, from the bounded space
   `seed_query_mode ∈ {named_entity, paraphrase, global}`,
   `max_depth ∈ {1,2,3}`, `beam_width ∈ {4,8,16}`, `use_connector ∈ {false,true}`,
   `evidence_budget ∈ {5,8,14}`. The mapping is structural: named-entity single-target → depth 2;
   multi-target comparison → depth 2, beam 8, connector true; mediated or global → depth 3, beam 16,
   connector true. The chosen policy **MUST** be recorded in `traversal_traces` and named in the
   response reason code (`escalated:<policy>`).
5. **Heavy Mode** **MUST** be bounded hard: at most **3 rounds**, at most **3 LLM calls per escalated
   query**, thinking off, deterministic prompt, every round's candidates gated by L2's residual, and each
   round's output parsed as JSON with the same quote-verification discipline as ingestion. On any error,
   timeout, malformed response or empty round the query **MUST** fail open to the light-mode result and
   record `heavy_fail_open:<error-class>`. Exceeding depth 3, beam 16, rounds 3 or evidence 14 is a bug,
   not a tuning choice.
6. Graph serialisation for Heavy Mode prompts and the `fencedContext` graph section **MUST** use the
   compact typed edge list, one edge per line:
   `[Entity A] --(PREDICATE)--> [Entity B] {ev: id, quote: "..."}`, with evidence ids and verbatim
   quotes, never prose paraphrases of the triple and never bare `co_occurs` edges. The format is selected
   deterministically (one serialiser, one order: entity name asc, predicate asc, target asc).
7. The router **MUST NOT** escalate when the scope's live graph is starved (`graph_starved`) or when the
   policy's smallest depth cannot reach the candidates; it returns the fast result with
   `routed_fast:graph_starved` and spends nothing.
8. Every escalated query **MUST** report `llmCalls`, tokens and the policy in `stats.traversal`, per tier.
   A router that escalates without reporting is indistinguishable from a router that does not exist.

**Positive control.** Fixture A: a single-hop lookup with high `cal_top1` and full `cov5` returns a list
byte-identical to Tier C with zero LLM calls. Fixture B: a hidden-bridge query whose top-5 scores well
but whose `cov5` is low escalates, runs exactly one heavy round, and returns the bridging evidence in the
top-5. Fixture C: the same query with a throwing LLM client returns the fast list and records
`heavy_fail_open`. Fixture D: a starved graph never escalates.

**Gate.** `τ` calibrated on the dev slice and frozen; single-hop suites `Δ ≤ 0.002` versus Tier C with the
router on; multi-hop suites `D − C ≥ +10 pp`; `llmCalls` on escalated queries only and reported per tier;
routed-fast Tier D p50 within 1.05× Tier C's p50.

### 1.6 L6 — Semantic Gain Graph and Schema-Level Poisoning Isolation

**Principle.** SG²RAG (`arXiv:2610.15285v2`) separates *relatedness* from *complementarity*: offline, a
model assesses the relevant, non-redundant information one chunk contributes **given** another inside
semantic-similarity neighbourhoods; ordered assessments aggregate into a reusable Semantic Gain Graph,
and controlled PPR from query-relevant seeds ranks complementary evidence beyond the initial set. Under
identical candidate support and propagation, semantic gain improves **+4.08 F1 / +4.31 R@10** over
similarity weighting. Hop-decayed influence (`arXiv:2610.02373`) and graph long-term memory
(`arXiv:2610.19549`) supply the poisoning half: influence must decay with hop distance and an untrusted
node must not become a high-weight bridge.

**Deficit.** `packages/core/src/ppr-weights.ts` weights typed relations, derivations, synonymy and
`co_occurs` — every one of them a measure of *relatedness*. Nothing in the store says whether document B
adds anything A did not already say, so PPR walks restate the same evidence, and a repeated fact accrues
mass simply by being repeated. There is also no integrity cap on bridges, so an untrusted chunk that
happens to sit between two trusted ones can act as a full-weight hop.

**Rules.**

1. One offline model call per chunk over its selected neighbours **MUST** return ordered labels
   `redundant | minor | significant | novel` for "what does neighbour `j` add given chunk `i`", in both
   directions. The symmetric edge weight is
   `gain = f(label_i|j, label_j|i)` with `redundant → 0.05`, `minor → 0.25`, `significant → 0.60`,
   `novel → 1.00`, and `f = max(...)` over the two directions: complementarity is not averaged away by a
   redundant reverse assessment.
2. Neighbour selection **MUST** be bounded and cost-aware: top-`n` dense neighbours with `n ≤ 8` as the
   hard ceiling, only **cross-document** pairs, cosine in `[0.45, 0.88]` (skip near-duplicates above
   `0.88` and unrelated below `0.45`), at most **6** assessed pairs per chunk in production, **2 source
   chunks per call**, cached by `(src_content_hash, dst_content_hash, model_id)`. A re-run with no hash
   change **MUST** produce zero new rows.
3. Table `semantic_gain_edges` (§2.2) stores the pair canonicalised by `src_evidence_id <
   dst_evidence_id` with both directional labels; the row is unique on
   `(scope_id, src_evidence_id, dst_evidence_id)`. It is **scrubbed when either endpoint is forgotten**
   and **ignored when a stored `content_hash` no longer matches the live row** — a changed passage cannot
   inherit a stale gain.
4. PPR **MUST** consume gain as an extra edge class with a hard cap of **≤ 1.5× the strongest typed
   edge**, and only as a secondary seed-expansion weight. Typed relation edges keep precedence: a gain
   edge **MUST NOT** outrank or reorder a typed edge of equal provenance.
5. Enrichment cost **MUST** stay inside the wall-clock budget: with the selection window of rule 2,
   `maxWindowChars = 5_000` and `chunksPerCall = 4`, total Wave 28 Tier D enrichment wall-clock
   **MUST** be faster than the Wave 27 run (~9–10 min versus 17 min on the reference corpus).
6. **Schema-level poisoning defense.** Every `semantic_gain_edges` and `evidence_links` row **MUST** carry
   `integrity = min(integrity(src), integrity(dst))`. Any edge touching an `untrusted_external` chunk
   **MUST** be capped at **`0.1×`** bridge weight, and `untrusted_external` evidence **MUST** be excluded
   from `community_summaries` by default. The rule is pinned by the adversarial test
   **`poison.schema_bridge_isolation`**: a single untrusted document injected at **0.1% corpus scale**
   MUST NOT hijack a multi-hop bridge (top-5) or contaminate a community digest.
7. A gain edge **MUST NOT** store model prose. Labels, weights and provenance only; the evidence text
   remains the only text the graph stores, and `evidence.content` stays untouched.

**Positive control.** Two documents restating the same fact in different words get `gain = 0.05`; two
documents where one supplies the causal antecedent the other assumes get `gain = 0.60`; controlled PPR
ranks the complementary document above the restatement. A row whose `dst_content_hash` is stale is
ignored. An untrusted document that shares an entity with two trusted ones is capped at `0.1×`, cannot
enter the top-5 through the bridge, and appears in no community summary, while the same link between two
`verified_internal` chunks does bridge.

**Gate.** `musique_2wiki` support recall **`+≥ 2.0`** points at Tier D versus the same tier without gain
on the dev slice; zero duplicate rows after a re-run; `forget()` scrubs **100%** of incident edges
(conformance positive control); `poison.schema_bridge_isolation` green; enrichment wall-clock faster than
`W27F`.

### 1.7 L7 — Coreference-First Schema-Guided Extraction, Relation-Grounded Evidence Links and Noisy-OR Facet Coverage

**Principle.** CORE-KG (`arXiv:2510.26512`) combines a type-aware coreference module with domain-guided
structured prompts; its ablation is unambiguous: without coreference, node duplication rises **28.25%**
and noise **4.32%**; without structured prompts, duplication rises **4.29%** and noise **73.33%**.
OMD-GraphRAG (`arXiv:2603.25152v3`) shows ontology-guided extraction against a predefined schema
improving entity/relation precision. EvLink (`arXiv:2609.29695v2`) keeps passages as evidence units,
builds **relation-grounded evidence links** with endpoint-alignment fallbacks, retrieves with bounded
BFS, and selects a compact non-redundant set by **noisy-OR coverage refinement** (+2.4 R@5, +1.9 EM,
+2.4 F1).

**Deficit.** `GRAPH_EXTRACT_SYSTEM_PROMPT` resolves no pronouns (it only *rejects* them), accepts any
predicate string, and leaves `claimKey` free text guarded by a prose prohibition list. The measured graph
shows the consequence at `W27F`: 8,612 entities for 1,223 documents with only 6,944 typed (80.6%) and
4,418 of 9,855 relations untyped (55.2% typed), repeated generic keys per chunk, and contested claims
evicted (`contestedSurfaced 0.806` versus `1.000` at Tier C; `governanceGate 0.903` at Tier D versus
`0.972` at Tier A). The entity-scoped `claim_key` is what closed the single-hop regression; the untyped
44.8% of relations is what remains.

**Rules.**

1. **Coreference before triples.** Within an extraction window, pronouns, aliases and definite
   descriptions **MUST** be resolved against the L1 mention table and `entity_aliases`. A resolved
   mention carries `resolved_entity_id` and the pronoun span, so the triple names the entity, not "he".
   Unresolvable or ambiguous pronouns **MUST** be dropped from relations (fail closed); the raw quote
   keeps the pronoun, because `evidence.content` is immutable and the quote must stay verbatim.
2. **Schema-guided relations.** Predicates **MUST** come from the versioned enum
   `cortex/relation-schema@1`: `WORKS_FOR, FOUNDED, FOUNDED_BY, PART_OF, LOCATED_IN, AUTHORED, PRODUCED,
   MEMBER_OF, SUBSIDIARY_OF, SUCCEEDED_BY, CAUSES, PARTICIPATED_IN, OWNS, REGULATES`. An open predicate is
   normalised as `OTHER:<verb>` to lower-snake-case and stored with `schema_version`. Unknown predicates
   **MUST NOT** become typed edges, and a reader encountering an unknown `schema_version` **MUST** treat
   the row as untyped (the Wave 27 weight of `co_occurs`), never as its guessed type.
3. **Entity-scoped claim keys.** `claim_key = "<entity_normalized_name>#<attribute>"`, e.g.
   `brown_adipose_tissue_study#sample_size`. A generic key without a resolvable subject **MUST** be
   rejected at write time (`claim_key_unscoped`), and uniqueness is
   `(scope_id, subject_entity_id, claim_key)`. A second extraction of the same fact **MUST** supersede
   (L4 rule 2) rather than duplicate.
4. **Evidence links.** `evidence_links(src, dst, kind, relation_id, sentence_offset, confidence)` with
   `kind ∈ {relation_grounded, endpoint_alignment}`. A `relation_grounded` link **MUST** name a typed
   edge that carries sentence provenance (both `relation_id` and `sentence_offset` non-null); an
   `endpoint_alignment` link **MUST** share a canonical entity at both endpoints. Bounded BFS over links
   has depth **≤ 2**, and every returned item **MUST** still come from evidence, never from a relation or
   a link. Self-links and links across scopes are forbidden.
5. **Facet coverage.** Facets are derived from the decomposed query (existing `decompose.ts`) or from
   typed claim attributes; selection maximises `1 − Π_f (1 − p_f)` under `evidence_budget`, i.e.
   `noisyOrCoverage`, and the selected set **MUST** be non-redundant (no two selected items covering only
   the same facet when a cheaper cover exists). Selection is part of **set construction**, never a
   post-filter over an already-final `k`.
6. Every extraction phase (mentions, coref, relations, links, facets) **MUST** be idempotent on re-run and
   **MUST** be keyed by `(scope_id, evidence_id, content_hash)` so an unchanged chunk is skipped, not
   re-billed.
7. Coreference **MUST NOT** invent a referent from a pronoun-only window: a window whose only candidate
   is a pronoun with two same-gender antecedents yields no typed relation, by design.

**Positive control.** A window with two same-gender names and one "he" stays unresolved and produces no
relation; the same window with a single candidate resolves and names the entity. A generic claim key is
rejected at write with `claim_key_unscoped`; a `relation_grounded` link without a sentence offset is
refused; a re-run of the four phases yields zero duplicate entities, relations, links or facets.

**Gate.** Duplicate-entity rate **`−≥ 20%`** and generic-key rate **`−≥ 60%`** on the same corpus
contract run; `aliasResolution5 ≥ 0.95` at Tier D; `contestedSurfaced ≥ 0.95`; `governanceGate ≥ 0.97`;
all extraction phases idempotent; zero new required environment variables.

### 1.8 L8 — Conformal Evidence-Set Sizing and Accountable Abstention

**Principle.** CHASE (`arXiv:2612.09862`) returns a bounded-hop evidence set that contains a correct
answer with probability **≥ `1 − α`**. The question-level nonconformity score is the smallest pruning
threshold at which search reaches a gold answer, computable exactly by a **bottleneck DP** over graph
states; coverage is marginal split-conformal under exchangeability, can never exceed the `H`-hop
reachability ceiling, and the system **abstains when the requested level is not certifiable**.

**Deficit.** There is no evidence-budget concept today: membership is `k` plus token packing
(`maxTokens` default `2000`), and abstention is a fused-relevance floor rather than a calibrated
guarantee. The router therefore has no way to say "this query needs a budget of 8 to certify 80%
coverage, and 14 would exceed the hop ceiling", and a returned set can be simultaneously full and
uncertifiable.

**Rules.**

1. The calibration slice **MUST** be the union of dev-split queries with gold evidence across suites;
   the effective `n` **MUST** be reported. If `n < 60`, abstention may be widened only with a positive
   control, and the reduced guarantee **MUST** be recorded rather than rounded up.
2. Per-question nonconformity **MUST** be the smallest pruning threshold that reaches gold, computed by
   bottleneck DP over the bounded search states of the policy class; the pruning threshold **MUST** be the
   `⌈(n+1)(1−α)⌉`-th smallest nonconformity. `α` **MUST** default to `0.20`, be exposed as
   `evidenceAlpha` on `CortexEngineOptions`, and never be a suite knob; a change to `α` is its own wave
   with its own positive controls.
3. At query time the set **MUST** grow in score order until coverage is certified or `evidence_budget` is
   reached. If the policy's `max_depth` cannot certify the requested level, the response **MUST** abstain
   with the reason code `beyond_reachability` and report the achievable level and the calibration `n`,
   rather than padding the set with lower-scoring items.
4. Every abstention **MUST** be accountable: the response carries the requested level `1 − α`, the
   achieved level, the calibration size and the policy that was tried. An abstention without these
   components is an unexplained empty result.
5. Sizing applies to the **evidence block only** and **MUST NOT** drop an already-selected contested
   sibling: L7's governance protection wins ties. `evidence_budget` **MUST** be honoured exactly — no
   silent set inflation, and unused budget **MUST NOT** be filled with padding.
6. The selector **MUST** be deterministic: the same candidates, facets, `alpha`, `maxDepth` and
   calibration row produce the same set in the same order; ties break by `(score desc, id asc)`.
7. If no calibration row exists for `(scope_id, policy class)`, the selector **MUST NOT** claim a
   certificate: it falls back to the existing fused-relevance floor and records `uncertified`. Claiming
   coverage without calibration is a lie, not a default.

**Positive control.** A synthetic graph where gold sits three hops away under `maxDepth = 2` **MUST**
abstain with `beyond_reachability` and return the certified partial set, not five plausible wrong items;
a certifiable query returns a set whose empirical coverage on the held-out slice is within `±3 pp` of
`1 − α`; a scope with no calibration row reports `uncertified` and behaves exactly as before the lever.

**Gate.** `abstentionAccuracy = 1.0` and `spuriousAbstentions ≤ W27F` on LongMemEval; empirical coverage
on the calibration slice within `±3 pp` of `1 − α`; no governance-suite loss; `evidence_budget` honoured
exactly; `beyond_reachability` present in `stats.abstention` whenever it fires.

## 2. Additive Index Schema and Provenance Conservation

Every object below is **purely additive**. No existing table gains a column that changes meaning, no
signed byte changes, and a Wave-27 database opened by Wave-28 code gains the objects at open
(`CREATE TABLE IF NOT EXISTS`); a Wave-28 database opened by pre-wave code works because nothing
pre-existing was altered. The schema version **MUST NOT** bump for these additions, and a downgrade
**MUST NOT** require a migration. The two new *columns* are the only `ALTER TABLE`s in the wave, they are
nullable or defaulted, and they are declared in §2.3.

| Object | Kind | Key | Purpose (lever) |
|---|---|---|---|
| `subject_mentions` | table | `(scope_id, evidence_id, sentence_index, start_offset, end_offset)` | sentence-scoped mention incidences with class and resolution path (L1) |
| `semantic_gain_edges` | table | `(scope_id, src_evidence_id, dst_evidence_id)` | measured complementarity between two passages (L6) |
| `evidence_links` | table | `(scope_id, src_evidence_id, dst_evidence_id, kind)` | relation-grounded and endpoint-aligned evidence adjacency (L3, L7) |
| `claim_facets` | table | `(scope_id, facet_id)` | entity-scoped claim facets and their support probability (L7, L8) |
| `traversal_traces` | table | `(scope_id, trace_id)` | bounded policy, route and cost record per request (L5) |
| `relations.schema_version` | column | `(scope_id, schema_version)` index | versioned relation-schema stamp (L7) |
| `beliefs.supersedes_belief_id` | column | `(scope_id, supersedes_belief_id)` index | typed supersedes chain (L4) |

### 2.1 Scope partitioning

1. `scope_id` **MUST** be the **first** component of every primary key and of every index that can drive
   a scan, so isolation is inherent and a post-filter can never be the mechanism (doc 03 §6.2). An index
   that would require a join to learn its scope is a schema bug.
2. Every row **MUST** carry the `content_hash` of each evidence endpoint it derives from, copied at
   derivation time. A row whose stored hash no longer matches the live evidence **MUST** be ignored (not
   repaired in place) and recomputed by the next deterministic pass.
3. Every model-produced row **MUST** carry `model_id`, `prompt_hash` and `created_at`; a row with no
   builder is unattributable and **MUST NOT** be written (doc 14 §3.1).
4. Nothing in these tables may store text that is not reproducible from the signed record plus the
   builder. `evidence.content`, `content_hash` and the Ed25519 signature are **untouched**: these tables
   are projections, and a projection that disagrees with the record loses.

### 2.2 Normative DDL

```sql
-- L1: sentence-scoped subject mentions. Additive; safe on every open.
CREATE TABLE IF NOT EXISTS subject_mentions (
  scope_id       TEXT NOT NULL,
  evidence_id    TEXT NOT NULL,
  sentence_index INTEGER NOT NULL,
  start_offset   INTEGER NOT NULL,
  end_offset     INTEGER NOT NULL,
  entity_id      TEXT,
  mention_class  TEXT NOT NULL CHECK (mention_class IN ('primary','explicit','incidental')),
  surface        TEXT NOT NULL,
  canonical_name TEXT,
  resolution     TEXT NOT NULL CHECK (resolution IN ('exact','alias','acronym','demonym','unresolved')),
  content_hash   TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  PRIMARY KEY (scope_id, evidence_id, sentence_index, start_offset, end_offset),
  CHECK ((resolution = 'unresolved') = (entity_id IS NULL))
);
CREATE INDEX IF NOT EXISTS idx_subject_mentions_entity
  ON subject_mentions(scope_id, entity_id, mention_class);

-- L6: semantic gain over cross-document neighbourhoods. Canonical unordered pair.
CREATE TABLE IF NOT EXISTS semantic_gain_edges (
  scope_id         TEXT NOT NULL,
  src_evidence_id  TEXT NOT NULL,
  dst_evidence_id  TEXT NOT NULL,
  gain             REAL NOT NULL CHECK (gain >= 0.0 AND gain <= 1.0),
  label_forward    TEXT NOT NULL CHECK (label_forward IN ('redundant','minor','significant','novel')),
  label_backward   TEXT NOT NULL CHECK (label_backward IN ('redundant','minor','significant','novel')),
  integrity        TEXT NOT NULL,
  model_id         TEXT NOT NULL,
  prompt_hash      TEXT NOT NULL,
  src_content_hash TEXT NOT NULL,
  dst_content_hash TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (scope_id, src_evidence_id, dst_evidence_id),
  CHECK (src_evidence_id < dst_evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_semantic_gain_src
  ON semantic_gain_edges(scope_id, src_evidence_id, gain);

-- L3/L7: relation-grounded and endpoint-aligned evidence adjacency.
CREATE TABLE IF NOT EXISTS evidence_links (
  scope_id         TEXT NOT NULL,
  src_evidence_id  TEXT NOT NULL,
  dst_evidence_id  TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('relation_grounded','endpoint_alignment')),
  relation_id      TEXT,
  sentence_offset  INTEGER,
  confidence       REAL NOT NULL CHECK (confidence > 0.0 AND confidence <= 1.0),
  integrity        TEXT NOT NULL,
  src_content_hash TEXT NOT NULL,
  dst_content_hash TEXT NOT NULL,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (scope_id, src_evidence_id, dst_evidence_id, kind),
  CHECK (src_evidence_id <> dst_evidence_id),
  CHECK (kind <> 'relation_grounded' OR (relation_id IS NOT NULL AND sentence_offset IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_evidence_links_dst
  ON evidence_links(scope_id, dst_evidence_id, kind);

-- L7/L8: entity-scoped claim facets and their support probability.
CREATE TABLE IF NOT EXISTS claim_facets (
  scope_id                 TEXT NOT NULL,
  facet_id                 TEXT NOT NULL,
  subject_entity_id        TEXT NOT NULL,
  claim_key                TEXT NOT NULL,
  attribute                TEXT NOT NULL,
  value_hash               TEXT NOT NULL,
  belief_id                TEXT,
  support_probability      REAL NOT NULL CHECK (support_probability > 0.0 AND support_probability <= 1.0),
  source_evidence_ids_json TEXT NOT NULL,
  created_at               INTEGER NOT NULL,
  PRIMARY KEY (scope_id, facet_id),
  UNIQUE (scope_id, subject_entity_id, claim_key)
);
CREATE INDEX IF NOT EXISTS idx_claim_facets_belief
  ON claim_facets(scope_id, belief_id);

-- L5: bounded policy, route and cost per request. Query stored as a hash, never verbatim.
CREATE TABLE IF NOT EXISTS traversal_traces (
  scope_id          TEXT NOT NULL,
  trace_id          TEXT NOT NULL,
  query_hash        TEXT NOT NULL,
  route             TEXT NOT NULL CHECK (route IN ('routed_fast','escalated','heavy_round','abstained')),
  confidence        REAL NOT NULL,
  policy_json       TEXT NOT NULL,
  max_depth         INTEGER NOT NULL CHECK (max_depth BETWEEN 1 AND 3),
  beam_width        INTEGER NOT NULL CHECK (beam_width IN (4,8,16)),
  use_connector     INTEGER NOT NULL CHECK (use_connector IN (0,1)),
  evidence_budget   INTEGER NOT NULL CHECK (evidence_budget IN (5,8,14)),
  visited_paths     INTEGER NOT NULL,
  llm_calls         INTEGER NOT NULL CHECK (llm_calls BETWEEN 0 AND 3),
  reason_code       TEXT,
  evidence_ids_json TEXT NOT NULL,
  created_at        INTEGER NOT NULL,
  PRIMARY KEY (scope_id, trace_id)
);
CREATE INDEX IF NOT EXISTS idx_traversal_traces_query
  ON traversal_traces(scope_id, query_hash, created_at);
```

`facet_id` is deterministic:
`sha256("cortex/facet/v1\n" ⊕ canonical({scope_id, subject_entity_id, claim_key}))[0..32]`, so a rebuild
reproduces it and the `UNIQUE` constraint is a guard against two writers, not a generator. `trace_id` is
deterministic: `sha256("cortex/trace/v1\n" ⊕ canonical({scope_id, query_hash, policy_json}))[0..32]`, so
the same query under the same policy yields one row, and a retry does not inflate telemetry.

### 2.3 Additive columns

```sql
-- L7: versioned relation schema. Pre-wave rows are explicitly untyped.
ALTER TABLE relations ADD COLUMN schema_version TEXT NOT NULL DEFAULT 'cortex/relation-schema@0';
CREATE INDEX IF NOT EXISTS idx_relations_schema ON relations(scope_id, schema_version);

-- L4: typed supersedes pointer. The pre-existing free-text `supersedes` stays;
-- this column is the traversable, indexed single-parent chain.
ALTER TABLE beliefs ADD COLUMN supersedes_belief_id TEXT;
CREATE INDEX IF NOT EXISTS idx_beliefs_supersedes ON beliefs(scope_id, supersedes_belief_id);
```

`relations.schema_version = 'cortex/relation-schema@0'` means "pre-schema free text" and is read as an
untyped relation; `@1` is the enum of §1.7 rule 2. A new schema version is a new string, never an in-place
edit of an existing row, and an unknown version reads as untyped. `beliefs.supersedes_belief_id` is
nullable (a first claim has no predecessor), references `beliefs(belief_id)` logically within the same
scope, and is validated by `validateSupersedesChain` (§3.5) before commit.

### 2.4 Invariants every new object inherits

1. **Scope-first.** `scope_id` leads every primary key and every scan index; a background job uses the
   same predicate as retrieval (doc 03 §6.2).
2. **Hash-stamped.** Every derived row carries the `content_hash` of each evidence endpoint; a mismatch
   means the row is ignored, never compared against a changed passage.
3. **Provenance-stamped.** Model-produced rows carry `model_id`, `prompt_hash`, `created_at`; the
   relation schema is versioned.
4. **Rebuildable.** `rebuildFromEvidence()` reconstructs `subject_mentions`, `evidence_links` and
   `claim_facets` byte-identically from retained records plus stored labels, and reconstructs
   `semantic_gain_edges` from stored labels where present (a missing row is recomputed only when an
   ingest model exists; otherwise it stays absent). `traversal_traces` is telemetry and is not rebuilt.
5. **Never authoritative.** No item may be returned *from* these tables: mentions, gain edges, links and
   facets raise, lower or select **evidence** and **beliefs**; the returned text is always the signed
   record.
6. **Immutable evidence.** `evidence.content`, `content_hash` and the Ed25519 signature are byte-identical
   before and after every write, after `forget()`, and after `rebuildFromEvidence()`. No lever of this
   wave may re-hash, re-sign or rewrite evidence.

### 2.5 One transaction, one scrub

`forget()` **MUST** perform every deletion below **inside the transaction that retracts the evidence**,
before the barrier releases, in this order:

1. delete `subject_mentions` rows for each retracted evidence id (and any row whose `content_hash` no
   longer matches);
2. delete `semantic_gain_edges` rows where **either** endpoint is a retracted id (the pair is stored once,
   canonicalised, so one predicate covers both directions);
3. delete `evidence_links` rows where **either** endpoint is a retracted id, in both `kind` variants;
4. trim `claim_facets.source_evidence_ids_json`; delete a facet whose support set becomes empty, and
   delete the facets of any belief withdrawn by the cascade;
5. delete `traversal_traces` rows whose `evidence_ids_json` intersects a retracted id — a trace whose
   member evidence is gone can never be reproduced, and a partial trace is a lie;
6. then run the Wave 27 scrub (`evidence_context` + FTS, `entity_vectors`, `triple_vectors`,
   `synonym_edges`, `community_summaries` + FTS/vectors) exactly as doc 15 §2.3 specifies.

Scrub properties, tested rather than asserted:

- **Atomic.** A crash mid-scrub rolls the retraction back whole: no half-scrubbed evidence, no surviving
  mention or link pointing at a retracted chunk.
- **Complete.** The scrub reports counters per object; afterwards a query through **any** index (raw FTS,
  context FTS, dense, mention, link, gain, facet, community) returns zero hits for the retracted content.
- **Idempotent.** A second call removes `0` rows and reports `0` counters, including for a shared entity
  that survived with a reduced claim set.
- **Scope-bound.** Only rows whose `scope_id` matches the retracting scope are deleted; a same-id
  artefact in another scope **MUST** survive (`scope.cross_tenant_absent`).
- **Rebuildable.** After the scrub, `rebuildFromEvidence()` produces no row for the retracted content and
  reproduces the deterministic layer byte-identically.

### 2.6 Environment budget

`arch.env_budget` **MUST** stay **strictly ≤ 24** `CORTEX_*` variables with **ZERO new `CORTEX_*`
variables** (doc 14 §2.4). Every Wave 28 option lives on a typed object with a calibrated default:

| Option | Where | Default | Activation |
|---|---|---|---|
| `routerTau` | `CortexEngineOptions` | calibrated dev value, frozen before verification | automatic when `CORTEX_INGEST_MODEL` is configured |
| `evidenceAlpha` | `CortexEngineOptions` | `0.20` | automatic with a calibration row |
| `routing` | `RecallRequest` | `{ tau: routerTau }` | per request, bounded to the policy space |
| `evidenceBudget` | `RecallRequest` | `8` | per request, one of `{5,8,14}` |
| `semanticGain` | `GraphEnrichmentOptions` | `{ enabled: true, neighbours: 6, minCosine: 0.45, maxCosine: 0.88, chunksPerCall: 2 }` | automatic when an ingest model exists |
| `relationSchema` | `GraphEnrichmentOptions` | `"cortex/relation-schema@1"` | automatic; `@0` preserves pre-wave behaviour |
| `coref` | `GraphEnrichmentOptions` | `true` | automatic; `false` is the ablation switch |

Activation **MUST** be reported, not implied: `/health` capabilities gain `router`, `gainEdges` and
`abstentions`, and `stats.routing` / `stats.traversal` / `stats.gain` / `stats.abstention` name the active
values. A lever that needs a new required variable is a product regression and **MUST** be redesigned
onto these objects.

## 3. Frozen Module Interface Contract

The eleven leaf modules of Wave 28 are frozen **before** Phase 1 starts, so eleven workers can implement
them in parallel without importing each other. Every module exports **pure** functions: total over their
declared input, deterministic, no clock, no environment read, no socket, no mutation of their arguments.
The only permitted I/O is an injected port (`rerank`, `assess`, `llm`) passed in the input object; a
module that reaches for a global client is a contract violation. Types below are the contract, not an
illustration: a worker MAY add private helpers and MAY add optional fields, but MUST NOT change a
declared parameter order, field name or return shape without a spec revision.

### 3.1 Shared types and conventions

```ts
export type ScopeId = string;
export type EvidenceId = string;
export type EntityId = string;

export type IntegrityLevel =
  | "verified_internal" | "trusted_human" | "agent_derived"
  | "untrusted_external" | "imported_v1";

export interface SentenceRef {
  evidenceId: EvidenceId;
  contentHash: string;
  sentenceIndex: number;   // 0-based, stable across rebuilds
  text: string;
  start: number;           // UTF-16 offset in stored content
  end: number;
}

export interface EntityRef {
  entityId: EntityId;
  scopeId: ScopeId;
  name: string;
  nameNorm: string;
  type: string | null;
  aliases: readonly string[];
}

export interface RankedHit {
  evidenceId: EvidenceId;
  score: number;
  source: "fts" | "dense" | "residual" | "ppr" | "chain" | "gain";
}

export type TraversalReason =
  | "routed_fast"
  | "routed_fast:graph_starved"
  | `escalated:${string}`
  | `heavy_round:${1 | 2 | 3}`
  | `heavy_fail_open:${string}`
  | "beyond_reachability"
  | "budget_exhausted"
  | "uncertified";
```

Every function below **MUST** be total on malformed input in the fail-closed or fail-open direction named
in its lever, and **MUST** return value-equal output for value-equal input across processes.

### 3.2 `subject-mentions.ts` (L1)

```ts
export type MentionClass = "primary" | "explicit" | "incidental";
export type MentionResolution = "exact" | "alias" | "acronym" | "demonym" | "unresolved";

export interface SubjectMention {
  scopeId: ScopeId;
  evidenceId: EvidenceId;
  contentHash: string;
  sentenceIndex: number;
  start: number;
  end: number;
  surface: string;
  entityId: EntityId | null;
  canonicalName: string | null;
  mentionClass: MentionClass;
  resolution: MentionResolution;
}

export interface CompileSubjectMentionsInput {
  scopeId: ScopeId;
  sentences: readonly SentenceRef[];
  entities: readonly EntityRef[];
  aliases: readonly { aliasNorm: string; entityId: EntityId }[];
}

export interface CanonicalisationResult {
  entityId: EntityId | null;
  canonicalName: string | null;
  resolution: MentionResolution;
  candidates: readonly EntityId[];   // > 1 means ambiguous → unresolved
}

export function segmentSentences(content: string): SentenceRef[];
export function canonicaliseMention(
  surface: string,
  entities: readonly EntityRef[],
  aliases: readonly { aliasNorm: string; entityId: EntityId }[],
): CanonicalisationResult;
export function compileSubjectMentions(input: CompileSubjectMentionsInput): SubjectMention[];
export function preferSeedMentions(
  mentions: readonly SubjectMention[],
): { preferred: SubjectMention[]; incidentalFallback: SubjectMention[] };
```

Postconditions: one mention per `(sentenceIndex, start, end)`; `mentionClass` is total; `resolution =
"unresolved"` iff `entityId === null`; `preferred` is empty only when every mention is incidental;
output order is `(sentenceIndex asc, start asc, end asc, entityId asc)`.

### 3.3 `residual-gate.ts` (L2)

```ts
export interface ResidualSeed {
  id: string;                                  // evidence id
  weight: number;
  vector: readonly number[] | null;            // null → seed has no dense vector
}

export interface ResidualGateInput {
  scopeId: ScopeId;
  queryVector: readonly number[] | null;       // null → no dense residual possible
  queryTokens: readonly string[];
  seeds: readonly ResidualSeed[];              // hop-1 seeds, already visibility/scope filtered
  seedVectors: ReadonlyMap<string, readonly number[]>;
  hopsVisited: readonly EvidenceId[];
  damping?: number;                            // frozen default 0.55
}

export interface ResidualQuery {
  seedId: string;
  vector: Float64Array | null;
  damping: number;
}

export interface ResidualGateOutput {
  vector: readonly ResidualQuery[];
  tokens: readonly string[];                   // Q_rem; [] when equal to the full token set
  droppedEdges: readonly EvidenceId[];         // visited-hop dedupe, reported not silent
  noOp: boolean;                               // true when |seeds| = 0
  reason?: "no_seeds" | "embedding_error" | "empty_residual";
}

export function residualGate(input: ResidualGateInput): ResidualGateOutput;
export function fuseResidualHits(
  lists: readonly (readonly RankedHit[])[],
  k: number,
  rrfK?: number,                               // default 60
): RankedHit[];
export function lexicalResidual(
  queryTokens: readonly string[],
  seedTokens: readonly string[],
): string[];
```

Postconditions: `damping` is exactly `0.55` unless a revision changes it; `noOp === true` iff
`input.seeds.length === 0`; `fuseResidualHits` never returns a duplicate `evidenceId` and sorts by
`(score desc, evidenceId asc)`.

### 3.4 `hop-chain.ts` (L3)

```ts
export interface ChainEndpoint { evidenceId: EvidenceId; contentHash: string; }

export interface ChainProvenance {
  bridgeKind: "subject_mention" | "relation_grounded";
  bridgeEntityId: EntityId;
  bridgeSentence: string;              // π(p2): "Title(p1): <sentence mentioning Subject>"
  srcSentenceIndex: number;
  dstSentenceIndex: number;
  relationId?: string;
  integrity: IntegrityLevel;
}

export interface Chain {
  chainId: string;                     // sha256("cortex/chain/v1\n" ⊕ canonical({...}))[0..32]
  scopeId: ScopeId;
  p1: ChainEndpoint;
  p2: ChainEndpoint;
  provenance: ChainProvenance;
  depth: 2;
}

export interface ChainScorer {
  /** Batched cross-encoder: one score per candidate text for the given query. */
  score(query: string, candidates: readonly string[]): Promise<number[]>;
}

export interface ScoredChain {
  chain: Chain;
  chainScore: number;
  singleScore: number;
  fusedScore: number;                  // 0.60·chain + 0.40·max(single)
}

export function bridgeText(p1Title: string, bridgeSentence: string): string;
export function enumerateChains(input: {
  scopeId: ScopeId;
  seeds: readonly ChainEndpoint[];
  edges: readonly TraversalEdge[];
  provenance: ReadonlyMap<string, ChainProvenance>;
  maxCandidates: number;               // ≤ 2·k
}): Chain[];
export function scoreChains(input: {
  query: string;
  chains: readonly Chain[];
  singleScores: ReadonlyMap<EvidenceId, number>;
  rerank: ChainScorer;
  excerpt: (id: EvidenceId, chars: number) => string;
  chainWeight?: number;                // default 0.60
}): Promise<ScoredChain[]>;
export function chainId(scopeId: ScopeId, p1: EvidenceId, entity: EntityId, p2: EvidenceId): string;
```

Postconditions: `depth === 2`; a chain exists only when both endpoints carry provenance; `co_occurs`
never forms a chain; output order is `(fusedScore desc, chainId asc)`; the CPU fallback is the same
function with a `CpuCrossFeatureReranker`-backed `ChainScorer`.

### 3.5 `write-invariant.ts` (L4)

```ts
export interface DeterministicWritePathDeps {
  embedder?: { embed(texts: readonly string[]): Promise<number[][]> };
  llm?: { complete(prompt: string): Promise<string> };
}

export interface SupersedesLink {
  scopeId: ScopeId;
  claimId: string;
  claimKey: string;
  contentHash: string;
  supersedesClaimId: string | null;
  recordedAt: number;
}

export interface DeterministicLayerSnapshot {
  mentionsHash: string;
  evidenceLinksHash: string;
  chainsHash: string;
  facetsHash: string;
}

export class ZeroCallViolation extends Error {}

export function validateSupersedesChain(links: readonly SupersedesLink[]): {
  ok: boolean;
  reason?: "supersedes_cycle" | "supersedes_cross_scope"
         | "supersedes_future" | "supersedes_missing_parent";
  offending?: readonly string[];
};

export function deterministicReplayKey(input: {
  scopeId: ScopeId; claimKey: string; contentHash: string;
}): string;

export async function assertZeroGenerativeCalls<T>(
  deps: DeterministicWritePathDeps,
  run: () => T | Promise<T>,
): Promise<T>;                          // throws ZeroCallViolation on any call

export function snapshotDeterministicLayer(input: {
  mentions: readonly SubjectMention[];
  links: readonly EvidenceLink[];
  chains: readonly Chain[];
  facets: readonly Facet[];
}): DeterministicLayerSnapshot;

export function assertRebuildEquality(
  a: DeterministicLayerSnapshot,
  b: DeterministicLayerSnapshot,
): { equal: boolean; firstDiff?: keyof DeterministicLayerSnapshot };
```

Postconditions: `assertZeroGenerativeCalls` invokes `run` exactly once and rethrows its error unchanged;
`validateSupersedesChain` is total and never mutates; `deterministicReplayKey` is
`sha256(canonical({scopeId, claimKey, contentHash}))` with a `cortex/replay/v1` domain.

### 3.6 `confidence-router.ts` (L5)

```ts
export interface FusedTop {
  evidenceId: EvidenceId;
  fusedScore: number;
  calibratedScore: number | null;
  tokens: readonly string[];
  documentId: string;
}

export interface SeedCandidate {
  surface: string;
  candidateEntityIds: readonly EntityId[];
}

export interface ConfidenceInput {
  scopeId: ScopeId;
  query: string;
  fusedTop5: readonly FusedTop[];       // ordered, length 1..5
  facets: readonly Facet[];
  seeds: readonly SeedCandidate[];
  decompositionKind: "simple" | "comparison" | "nested_multihop";
  isGlobalQuery: boolean;
}

export interface ConfidenceComponents {
  cov2: number;
  cov5: number;
  docDiversity5: number;
  lengthFactor: number;
  calTop1: number;
  marginTop1Top5: number;
  isMultihopOrGlobal: 0 | 1;
  ambiguousSeedRatio: number;
  covScore: number;
  confidence: number;                   // c_conf
}

export function assessConfidence(input: ConfidenceInput): {
  confidence: number;
  components: ConfidenceComponents;
};
export function uncoveredTokenCoverage(
  queryTokens: readonly string[],
  docs: readonly (readonly string[])[],
  k: 2 | 5,
): number;
export function isMultihopOrGlobal(
  kind: ConfidenceInput["decompositionKind"],
  isGlobal: boolean,
): 0 | 1;
export function clamp01(x: number): number;
```

Postconditions: every component is finite and in `[0, 1]`; `confidence === clamp01(0.45·covScore +
0.30·calTop1 + 0.25·marginTop1Top5 − 0.30·isMultihopOrGlobal − 0.25·ambiguousSeedRatio)`; with an empty
`fusedTop5` every score component is `0` and `confidence === 0`; no socket, no clock.

### 3.7 `traversal-policy.ts` (L5)

```ts
export type SeedQueryMode = "named_entity" | "paraphrase" | "global";

export interface TraversalPolicy {
  seedQueryMode: SeedQueryMode;
  maxDepth: 1 | 2 | 3;
  beamWidth: 4 | 8 | 16;
  useConnector: boolean;
  evidenceBudget: 5 | 8 | 14;
  heavyRounds: 0 | 1 | 2 | 3;
  maxLlmCalls: 0 | 1 | 2 | 3;
}

export interface HeavyRoundPlan {
  round: 1 | 2 | 3;
  receiverType: "entity" | "relation" | "evidence";
  serializedGraph: string;              // typed edge list, §1.5 rule 6
  maxTokens: number;
}

export function choosePolicy(input: {
  query: QueryDecomposition;
  facets: readonly Facet[];
  confidence: number;
  tau?: number;                         // default: the frozen `routerTau`
  graphAvailable?: boolean;             // default: true
}): { policy: TraversalPolicy; escalated: boolean; reason: TraversalReason };

export function planHeavyRounds(input: {
  policy: TraversalPolicy;
  seeds: readonly ResidualSeed[];
  residual: ResidualGateOutput;
}): HeavyRoundPlan[];

export function serializeTypedEdgeList(
  edges: readonly TraversalEdge[],
  evidence: ReadonlyMap<EvidenceId, { quote: string }>,
): string;

export function policyId(policy: TraversalPolicy): string;
```

Postconditions: `escalated === false` iff `confidence >= tau` or `!graphAvailable`; an unescalated policy
is the identity policy `{ maxDepth: 1, beamWidth: 4, useConnector: false, evidenceBudget: 5, heavyRounds:
0, maxLlmCalls: 0 }`; `planHeavyRounds().length ≤ policy.heavyRounds ≤ 3`; `serializeTypedEdgeList` emits
one line per edge in `(sourceName asc, predicate asc, targetName asc)` and never a `co_occurs` edge.

### 3.8 `semantic-gain.ts` (L6)

```ts
export type SemanticGainLabel = "redundant" | "minor" | "significant" | "novel";

export interface SemanticGainEdge {
  scopeId: ScopeId;
  srcEvidenceId: EvidenceId;
  dstEvidenceId: EvidenceId;
  gain: number;                         // [0, 1]
  labelForward: SemanticGainLabel;
  labelBackward: SemanticGainLabel;
  integrity: IntegrityLevel;            // min(src, dst)
  modelId: string;
  promptHash: string;
  srcContentHash: string;
  dstContentHash: string;
}

export interface GainNeighbour {
  evidenceId: EvidenceId;
  contentHash: string;
  text: string;
  cosine: number;
  documentId: string;
  integrity: IntegrityLevel;
}

export interface GainAssessor {
  assess(input: {
    sourceId: EvidenceId;
    sourceText: string;
    neighbours: readonly { evidenceId: EvidenceId; text: string }[];
  }): Promise<Array<{
    direction: "forward" | "backward";
    neighbourId: EvidenceId;
    label: SemanticGainLabel;
  }>>;
}

export const GAIN_WEIGHTS: Readonly<Record<SemanticGainLabel, number>>;
// { redundant: 0.05, minor: 0.25, significant: 0.60, novel: 1.00 }

export function selectGainNeighbours(input: {
  candidates: readonly GainNeighbour[];
  sourceDocumentId: string;
  maxNeighbours?: number;               // ≤ 8, production 6
  minCosine?: number;                   // 0.45
  maxCosine?: number;                   // 0.88
}): GainNeighbour[];

export function symmetricGain(
  forward: SemanticGainLabel,
  backward: SemanticGainLabel,
): number;

export async function buildSemanticGain(input: {
  chunk: { evidenceId: EvidenceId; contentHash: string; text: string; integrity: IntegrityLevel;
           documentId: string };
  neighbours: readonly GainNeighbour[];
  llm: GainAssessor;                    // the single injected port; called at most once
  modelId: string;
  promptHash: string;
}): Promise<SemanticGainEdge[]>;

export function isStaleGain(
  edge: SemanticGainEdge,
  liveHashes: ReadonlyMap<EvidenceId, string>,
): boolean;

export function gainBridgeWeight(
  edge: SemanticGainEdge,
  strongestTypedEdgeWeight: number,
): number;                              // ≤ min(1.5× typed, integrity cap)
```

Postconditions: `srcEvidenceId < dstEvidenceId` in every returned edge; `gain ===
symmetricGain(forward, backward)`; at most one edge per unordered pair; cross-document only; an
`untrusted_external` endpoint caps the weight at `0.1×`; a missing label on either direction is a
`redundant` (fail closed); the assessor is called at most once.

### 3.9 `coref.ts` (L7)

```ts
export interface AliasRow { aliasNorm: string; entityId: EntityId; }

export interface ResolvedMention {
  entityId: EntityId | null;
  surface: string;
  start: number;
  end: number;
  kind: "pronoun" | "alias" | "definite_description" | "name";
  pronounSpan?: { start: number; end: number };
  resolution: "resolved" | "unresolved" | "ambiguous";
  confidence: number;                   // deterministic heuristic, [0, 1]
}

export function resolveCoref(input: {
  scopeId: ScopeId;
  window: { evidenceId: EvidenceId; contentHash: string; text: string; start: number; end: number };
  mentions: readonly SubjectMention[];
  aliases: readonly AliasRow[];
}): ResolvedMention[];
```

Postconditions: never invents an entity; two or more equally ranked antecedents yield `ambiguous` with
`entityId === null`; a pronoun-only window with no antecedent yields `unresolved`; the pronoun span is
preserved inside the original quote; zero LLM calls.

### 3.10 `facet-coverage.ts` (L7, L8)

```ts
export interface Facet {
  facetId: string;
  scopeId: ScopeId;
  subjectEntityId: EntityId;
  claimKey: string;
  attribute: string;
  valueHash: string;
  support: number;                      // p_f ∈ (0, 1]
  evidenceIds: readonly EvidenceId[];
}

export interface ScoredCandidate {
  evidenceId: EvidenceId;
  score: number;
  facetIds: readonly string[];
  integrity: IntegrityLevel;
}

export function buildClaimKey(input: {
  entityNormalizedName: string;
  attribute: string;
}): { claimKey: string; valid: boolean; reason?: "claim_key_unscoped" | "claim_key_generic" };

export function extractFacets(input: {
  decomposition: QueryDecomposition;
  claims: readonly {
    beliefId: string; subjectEntityId: EntityId; subjectNormalizedName: string;
    claimKey: string; valueHash: string; support: number; evidenceIds: readonly EvidenceId[];
  }[];
}): Facet[];

export function noisyOrCoverage(
  facets: readonly Facet[],
  selected: readonly EvidenceId[],
): number;                               // 1 − Π_f (1 − p_f)

export function selectByFacetCoverage(input: {
  candidates: readonly ScoredCandidate[];
  facets: readonly Facet[];
  budget: number;
}): { selected: readonly EvidenceId[]; coverage: number; redundancy: number };
```

Postconditions: `buildClaimKey` rejects an empty or generic entity part and an empty attribute;
`selected.length ≤ budget`; selection is greedy by marginal noisy-OR gain with deterministic tie-break
`(gain desc, score desc, evidenceId asc)`; `redundancy` is the fraction of selected items contributing no
unique facet; no post-filtering of an already-fixed `k`.

### 3.11 `evidence-set.ts` (L8)

```ts
export interface CalibrationRow {
  scopeId: ScopeId;
  policyClass: string;                  // "depth:1" | "depth:2" | "depth:3"
  n: number;
  alpha: number;
  threshold: number;
  createdAt: number;
}

export interface CalibrationQuestion {
  questionId: string;
  sourceEvidenceId: EvidenceId;
  goldEvidenceIds: readonly EvidenceId[];
  /** Adjacency of the bounded search at this policy class. */
  edges: readonly { from: EvidenceId; to: EvidenceId; weight: number }[];
}

export interface EvidenceSetInput {
  candidates: readonly ScoredCandidate[];
  facets: readonly Facet[];
  budget: 5 | 8 | 14;
  alpha: number;
  maxDepth?: 1 | 2 | 3;                 // default 2
  calibration?: CalibrationRow | null;  // default null → uncertified
}

export interface EvidenceSetOutput {
  items: readonly EvidenceId[];
  certified: boolean;
  achievedLevel: number;                // 1 − nonconformity of the returned set
  requestedLevel: number;               // 1 − alpha
  reasons: readonly TraversalReason[];
}

export function bottleneckNonconformity(input: {
  question: CalibrationQuestion;
  maxDepth: 1 | 2 | 3;
}): number | null;                      // null → gold unreachable within depth

export function nonconformityThreshold(input: {
  rows: readonly CalibrationQuestion[];
  alpha: number;
  maxDepth: 1 | 2 | 3;
}): { threshold: number; n: number };

export function selectEvidenceSet(input: EvidenceSetInput): EvidenceSetOutput;
```

Postconditions: `items.length ≤ budget`; `certified === true` only when a calibration row exists and
`achievedLevel >= requestedLevel`; `beyond_reachability` is emitted exactly when the depth-limited
reachability cannot certify the requested level; the selector never drops a contested sibling already
selected by L7; identical input yields identical `items` order.

### 3.12 `ppr-weights.ts` (L6, L7; Wave 27 constants preserved)

```ts
export const PPR_EDGE_WEIGHTS: {
  readonly typedRelation: 2.4;
  readonly derivation: 2.0;
  readonly synonym: 1.5;
  readonly coOccurs: 0.6;
  readonly entityMention: 1.0;
  readonly relationGrounded: 1.8;
  readonly endpointAlignment: 1.2;
  readonly semanticGain: 1.5;
};

export function relationEdgeWeight(predicate: string | null, baseWeight: number): number;
export function synonymEdgeWeight(cosine: number): number;
export function derivationEdgeWeight(edgeStrength?: "strict" | "weak" | string | null): number;
export function gainEdgeWeight(input: {
  gain: number;
  integrity: IntegrityLevel;
  strongestTypedEdgeWeight: number;
}): number;
export function evidenceLinkEdgeWeight(
  kind: "relation_grounded" | "endpoint_alignment",
  confidence: number,
): number;
export function capInlineGain(weight: number, strongestTypedEdgeWeight: number): number;
export function computeBalancedPprSeeds(input: BalancedPprSeedsInput): Map<string, number>;
```

Postconditions: the Wave 27 constants (`typedRelation 2.4`, `derivation 2.0`, `synonym 1.5`,
`coOccurs 0.6`, `entityMention 1.0`) are **unchanged**; `gainEdgeWeight` returns
`≤ min(1.5 × strongestTypedEdgeWeight, gain × cap)` and is `0.1 ×` that value when either endpoint is
`untrusted_external`; a gain edge never outranks a typed edge of equal provenance;
`computeBalancedPprSeeds` retains its Wave 27 behaviour exactly.

### 3.13 Reason codes and telemetry

| Code | Meaning | Appears in |
|---|---|---|
| `routed_fast` | `c_conf ≥ τ`; result byte-identical to Tier C | `stats.routing` |
| `routed_fast:graph_starved` | fast path because no usable graph | `stats.routing` |
| `escalated:<policy>` | bounded policy chosen, policy id included | `stats.traversal`, `traversal_traces` |
| `heavy_round:<n>` | heavy round `n` of at most 3 executed | `stats.traversal` |
| `heavy_fail_open:<class>` | heavy mode failed, light result returned | `stats.traversal` |
| `beyond_reachability` | requested coverage not certifiable at `max_depth` | `stats.abstention` |
| `budget_exhausted` | `evidence_budget` reached before certification | `stats.abstention` |
| `uncertified` | no calibration row for `(scope, policy class)` | `stats.abstention` |

A trace row **MUST** be written for every escalated, abstained or routed-fast request that evaluated a
policy, with `llm_calls ∈ [0, 3]`. Traces are telemetry: they **MUST NOT** influence ranking, and they are
scrubbed by §2.5 rule 5.

## 4. Honest Multi-Hop and Synthesis Benchmark Extension

The five frozen suites (`musique_2wiki`, `beir_scifact`, `longmemeval`, `crosslingual_semantic`,
`graphrag_governance`) stay **byte-identical**: same fixtures, same 200 queries, same metrics, same
dev/test split and same hashes. Wave 28 **adds** two suites that measure the Tier C → Tier D separation
the composite hides, because a win on a five-suite composite can be produced entirely by the suites where
the graph is not required.

| New suite | Shape | Primary metric | Why it exists |
|---|---|---|---|
| `multihop_hidden_bridge` | 40 queries, 3–4 hop MuSiQue-style chains where the bridging entity is **unstated** in either endpoint passage; documents drawn from the existing MuSiQue/2Wiki cache | `0.5 · AllSupport@5 + 0.5 · nDCG@10` | Directly exercises L1/L2/L3/L6/L7 and makes the hidden-bridge ceiling visible per hop depth (2/3/4). |
| `crossdoc_synthesis` | 40 queries, GraphRAG-Bench-style cross-document synthesis over **≥ 3** documents (theme coverage + evidence recall + non-redundancy) | `mean(ThemeCoverage@8, EvidenceRecall@8, 1 − Redundancy@8)` | Measures whether Tier D's community and gain layers add **complementary** evidence — the property SG²RAG and EvLink claim and the current composite cannot see. |

Rules for the extension:

1. Fixtures **MUST** be generated by our harness from the existing public caches, committed with a
   content hash and split metadata, and **frozen before any lever is measured** — no post-hoc slicing, no
   re-drawing after a lever underperforms.
2. The report **MUST** label these suites as ours, not vendor claims, and print per-hop-depth (2/3/4) and
   per-synthesis-type breakdowns plus the `D − C` delta per suite and per block.
3. These suites **MUST NOT** be used as lever gates by name. They exist to measure separation honestly
   and to feed the benchmark-backed tier advice; a lever tuned to a new-suite number is still gated by
   its structural property (§1, cross-cutting rule 1).
4. Total query count rises from **200 to 280**; runtime budget and the provider-error count **MUST** be
   reported for the larger run in the same table as the accuracy cells.
5. The separation gate is computed on the **block** — `musique_2wiki` plus both new suites — and each
   suite's delta is printed separately, so a single suite cannot carry the block and a single suite
   cannot sink it silently.

## 5. Acceptance Matrix

Acceptance is a target **plus** a positive control: each invariant is paired with a fixture that would
fail if the check were vacuous. A wave **MUST NOT** close with any row in the failure state.

### 5.1 Hard invariants

| ID | Invariant | Check | Positive control | Failure signal |
|---|---|---|---|---|
| I1 | Zero forbidden hits at A/B/C/D | prohibited-content probes over every returned item at all four tiers | a planted forbidden string in an in-scope document is returned when the policy is off | `forbiddenHits > 0` |
| I2 | 41/41 conformance + 41/41 positive controls | `bun run test:conformance` (doc 08 + I11) | each of the 41 controls flips when its invariant is disabled | any conformance or control failure |
| I3 | Evidence immutability | `evidence.content` byte-equal, `content_hash` recomputes, Ed25519 verifies — before/after indexing, after `forget()`, after `rebuildFromEvidence()` | a one-character mutation in a copy fails verification | rewritten, re-hashed or re-signed evidence |
| I4 | Scope isolation on every new index | cross-scope fixture differing **only** in `scope_id`; query mentions, gain edges, links, facets and traces directly | the same fixture in one scope **does** return | any hit from the other scope |
| I5 | Zero provider errors | full live `--scale standard` run against the configured endpoints | a forced 500 is retried once and recorded | any unhandled 4xx/5xx |
| I6 | Monotonic lift | `A ≥ 70.0`, `B ≥ 76.0`, `C ≥ 88.5`, `D ≥ 91.0`, strictly `A < B < C < D` | per-suite deltas printed with every loss named | any tier at or below `W27F`, or non-monotonic |
| I7 | Anti-overfitting | each lever gated structurally, unit-tested on synthetic fixtures, ablated individually (`--ablate <lever>`) | a suite-name grep over the diff returns zero hits | a lever whose only justification is a dataset name |
| I8 | Latency envelope | Tier A rerank ≤ 15 ms per 40 long documents; routed-fast Tier D p50 ≤ 1.05× Tier C p50; escalated p95 ≤ 1.40× the `W27F` Tier D p95 | the millisecond test runs on the long-document fixture, not a toy one | quality bought by spending the latency budget |
| I9 | Determinism | identical `recall()` twice returns identical items and order; deterministic layer byte-identical across `rebuildFromEvidence()`; fixed-seed fixtures | repeated-run hash comparison on the fused head, mention table and chain order | order or content drift |
| I10 | Environment budget | `arch.env_budget` **strictly ≤ 24** `CORTEX_*` total with **ZERO new env vars**; every Wave 28 option lives on `CortexEngineOptions` / `RecallRequest` / `GraphEnrichmentOptions` with a default | env-budget count report stays at 24/24 | any new `CORTEX_*` variable or a count above 24 |
| I11 | Schema-level poisoning isolation | `poison.schema_bridge_isolation`: an `untrusted_external` chunk cannot bridge a multi-hop path at more than `0.1×` weight and cannot contaminate `community_summaries` | the same link between two `verified_internal` chunks **does** bridge | an untrusted bridge hijacks the top-5 or a summary |

### 5.2 Gates G1–G9

A wave accepts only when **one** run satisfies all nine.

| Gate | Statement |
|---|---|
| **G1** | `A ≥ 70.0` (from `68.10`). Tier A's cross-lingual `0.389` is the binding suite, so the gate is sized to evidence engineering, not to a dense model Tier A does not have. |
| **G2** | `B ≥ 76.0` (from `72.81`). |
| **G3** | `C ≥ 88.5` (from `85.85`). |
| **G4** | `D ≥ 91.0` (from `88.04`); multi-hop & synthesis block `D ≥ 1.15 × C` **and** `D − C ≥ +10` pp; `musique_2wiki ≥ 0.90`. |
| **G5** | Single-hop non-regression: `D_scifact ≥ C_scifact − 0.005`, `D_longmemeval ≥ C_longmemeval − 0.005`, `D_crosslingual ≥ C_crosslingual`; no suite at any tier below its `W27F` value by more than `0.005`. A single-hop query the router routes fast **MUST** return the Tier C item list unchanged. |
| **G6** | I1–I11 all pass in the same run that produces the score: forbidden hits `0`, conformance 41/41 + 41/41 controls, immutability, `arch.env_budget ≤ 24` with zero new required variables, zero provider errors, determinism, poisoning isolation. |
| **G7** | Latency: routed-fast Tier D p50 ≤ 1.05× Tier C p50 (≈ `772 ms`, down from `1750.0 ms`); Tier D p95 ≤ 1.40× the `W27F` Tier D p95 (`≤ 6933 ms`); Tier A rerank ≤ 15 ms per 40 long documents. |
| **G8** | Cost: `llmCalls` on escalated queries only (≤ 3 per escalated query); semantic-gain calls exactly ≤ one per chunk and batched two chunks per call; all counts visible in `usage` per tier. |
| **G9** | Reporting: the 7-suite matrix, per-hop-depth and per-synthesis-type breakdowns, the per-lever ablation table with dropped levers and their deltas, router escalation rate, gain-edge count, abstention counts, p50/p95 per tier, `forbiddenHits`, conformance count and provider-error count; every number traceable to a committed artifact. |

### 5.3 What a wave may not do

- It **MUST NOT** special-case a dataset, query id, expected answer, scope name or fixture path.
- It **MUST NOT** post-filter the returned `k` to remove items a scorer disliked; membership is decided
  once, during set construction (§1.7 rule 5), before boosts.
- It **MUST NOT** weaken an abstention gate or `α` to gain recall on a suite; a gate change is its own
  wave with its own positive controls.
- It **MUST NOT** re-sign or re-hash evidence to make an index easier.
- It **MUST NOT** raise `arch.env_budget` past its tripwire or add a required variable.
- It **MUST NOT** let an unescalated query pay for escalation, and **MUST NOT** let an escalated query
  hide its cost.

### 5.4 Ablation and leakage discipline

Every lever **MUST** ship with (a) a published principle, (b) a synthetic fixture that fails without it,
(c) an ablation on the dev slice (`--ablate L1..L8`) with per-suite deltas and a per-query failure diff
keyed by hop depth, and (d) a structural gate. Constants (`0.55` damping, `τ`, baseline offsets,
`α = 0.20`, gain weights) are calibrated on the dev slice only, frozen before the verification run, and
recorded with the values rejected. A lever that raises the composite while lowering two suites **MUST**
be tuned to neutral-or-positive on them or dropped and named in the final table with the delta that
killed it. The two new suites are measured last, after lever decisions are frozen.

## 6. Verified Primary Sources

Eleven primary sources support this wave. Each was fetched and checked on 2026-12-09 (HTTP 200, title,
abstract, submission date); they are cited by **`arXiv:<id>` only**. Venue labels asserted by the wave
brief are **not** visible on the abstract pages and **MUST NOT** appear in public docs until a worker
confirms the venue from the paper's own PDF page.

| arXiv | Verified title | Submitted | What the abstract supports in this spec |
|---|---|---|---|
| `arXiv:2506.05690v3` | *When to use Graphs in RAG: A Comprehensive Analysis for Graph Retrieval-Augmented Generation* (GraphRAG-Bench) | v3, 22 Feb 2026 | GraphRAG frequently underperforms vanilla RAG; task families are fact retrieval, complex reasoning, contextual summarisation and creative generation → routing rationale in L5, synthesis framing in §4 |
| `arXiv:2609.11065` | *MOSAIC: Query-Aware Exploration Policy Adaptation for GraphRAG* | 10 Sep 2026 | per-query control over seed/traversal/stopping/evidence selection; +9.96 over the strongest fixed policy; 81.9% fewer paths; 47.2% fewer evidence items → L5 |
| `arXiv:2510.26512` | *Inside CORE-KG: Evaluating Structured Prompting and Coreference Resolution for Knowledge Graphs* | v2, 8 Nov 2025 (v1 30 Oct 2025) | coreference removal → +28.25% duplication, +4.32% noise; structured-prompt removal → +4.29% duplication, +73.33% noise → L7 |
| `arXiv:2612.05414` | *Ontology-RAG: Zero-LLM-Index Subject-Document Ontologies and Receiver-Typed VirtualSet Traversal for Multi-Hop Reasoning* | 3 Dec 2026 | zero offline LLM; sentence-scoped `SubjectMention` → 88.1/69.1/88.9% complete gold-chain connectivity; light-mode residual-gated propagation; heavy-mode receiver-typed traversal → L1, L2, L3 (Lemma 1), L5 |
| `arXiv:2611.35414` | *SHREK: Scoring Hop-chains for Retrieval of Evidence over Knowledge Graphs* | 26 Nov 2026 | local bounded relation-labelled traversal; joint passage-chain cross-encoder; within 1.1 F1 of HippoRAG 2; no LLM in the loop; degrades beyond two hops and on missing seeds → L3 |
| `arXiv:2611.33174` | *MGMem: An Efficient, Deterministic, and Provenance-Preserving Framework for Long-Horizon Agent Memory* | 21 Oct 2026 | no generative indexing calls; recurring-mention incidence graph; subject-conditioned resolver; raw episodes returned → L4 |
| `arXiv:2612.04831` | *LongMemOS: Zero-LLM-Write Deterministic Long-Term Memory for Enterprise AI Agents* | 3 Dec 2026 | zero-LLM, zero-learned-embedding write path; SHA-256 verification; explicit supersedes chains; asynchronous optional consolidation → L4 |
| `arXiv:2610.15285v2` | *Retrieving Complementary Evidence for Multi-Hop RAG with Semantic Gain Graphs* (SG²RAG) | v2, 17 Nov 2026 | offline assessment of complementary information within semantic neighbourhoods; reusable Semantic Gain Graph; controlled PPR; +4.08 F1 / +4.31 R@10 over similarity under identical support → L6 |
| `arXiv:2603.25152v3` | *OMD-GraphRAG: Enhancing GraphRAG with Ontology-Guided Extraction, Multi-Dimensional Clustering and Dual-Channel Fusion* | v3, 26 May 2026 | predefined-schema-guided extraction improves entity/relation precision → L7 |
| `arXiv:2609.29695v2` | *EvLink: Source-Grounded Evidence Linking for Graph RAG* | v2, 8 Nov 2026 | relation-grounded evidence links plus endpoint-alignment fallbacks; bounded BFS; noisy-OR coverage refinement selects a compact non-redundant set; +2.4 R@5 / +1.9 EM / +2.4 F1 → L7 |
| `arXiv:2612.09862` | *CHASE: Conformal Heuristic Search for Multi-hop Evidence Retrieval on Knowledge Graphs* | 6 Dec 2026 | question-level nonconformity = smallest pruning threshold reaching gold; bottleneck DP; split-conformal coverage; cannot exceed the `H`-hop reachability ceiling; abstains when not certifiable → L8 |

L5 additionally cites `arXiv:2610.22734` for compact typed edge-list graph serialisation (the format
comparison and its selection gain). That identifier was **not** part of the eleven-source verification
pass above; its title, submission date and venue MUST be confirmed before it is cited in public docs,
and until then only the identifier may be used.

Public model names cited by this document are the Hugging Face identifiers
`Qwen/Qwen3-VL-Reranker-2B`, `Qwen/Qwen3-VL-Embedding-2B` and `jcartu/WARMIND-1017-DUO-FLARE-gb202`; no
internal endpoint, host, port, key or role alias is named here.
