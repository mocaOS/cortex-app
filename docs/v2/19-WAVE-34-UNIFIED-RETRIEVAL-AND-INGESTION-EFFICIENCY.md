# 19 — Wave 34: Unified Retrieval & Ingestion Efficiency Across Waves 34–36

**Status:** normative specification for the Waves 34, 35 and 36 ladder campaign (self-hosted
open-source Cortex v2), grounded in the committed Wave 33 receipt at `6dc0767` / `0dc56ec`.
Descriptive where it restates [`12`](./12-BENCHMARKS-AND-CONVERGENCE.md) (judge-free suites, the
`< 0.3`-point stopping rule), [`14`](./14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md) (the tier ladder,
`arch.env_budget`), [`15`](./15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md) (L1–L9),
[`16`](./16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md) (I1–I11) or
[`18`](./18-WAVE-33-FAST-TIER-D-LIVE-CORPUS-AND-LAUNCH.md) (the unified Tier D pipeline). Keywords
MUST / MUST NOT / SHOULD / MAY follow RFC 2119.

**Depends on:** [`02`](./02-RECORD-AND-DERIVATION-MODEL.md) (`WriteGateway`, tombstones, barrier-first
cascade), [`03`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md) (five arms, scope-as-predicate, recall
telemetry), [`09`](./09-MODELS-AND-MULTIMODAL.md) (the four optional model roles),
[`10`](./10-PRODUCT-SHAPE-AND-KG-STACK.md) (`arch.env_budget`, anti-scope),
[`12`](./12-BENCHMARKS-AND-CONVERGENCE.md) (frozen splits, paired statistics, stopping rule),
[`14`](./14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md) (Tier A–D, three-phase enrichment, `/health`),
[`15`](./15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md) (additive indices),
[`16`](./16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md) (invariants I1–I11, PPR weights),
[`18`](./18-WAVE-33-FAST-TIER-D-LIVE-CORPUS-AND-LAUNCH.md) (one compact Tier D, `skipped_low_signal`,
wire abort).

---

## 0. Baseline & Stopping Criteria

Wave 33 closed the four gaps it named and shipped one canonical Tier D. It did not close the
*separation* gap, and it left a deficit register that is now the only honest starting line. Waves 34,
35 and 36 run as **one campaign with one receipt ledger**: each wave is measured on the identical
frozen 7-suite ladder, appended to §5, and judged against §0.3. No wave inherits a number it did not
measure.

### 0.1 Frozen ladder baseline (Wave 33 integrated receipt, `6dc0767` / `0dc56ec`)

1,776 documents / 280 queries across seven frozen slices, **0 forbidden hits**, **0 provider errors**.
`Composite` is the 5-core mean; `all-suite` adds `multihop_hidden_bridge` and `crossdoc_synthesis`.

| Tier | Composite | All-suite | Query p50 / p95 | What the tier runs |
|---|---|---|---|---|
| **A** | `71.32` | `67.33` | `42.1 / 155.6 ms` | FTS + embedded n-gram vectors + CPU cross-encoder, zero keys |
| **B** | `76.13` | `70.03` | `677.7 / 2124.2 ms` | Tier A + dedicated GPU reranker |
| **C** | `89.26` | `80.91` | `584.8 / 1430.1 ms` | Tier B + dense neural embeddings |
| **D** | `90.97` | `85.40` | `1063.5 / 3862.6 ms` | Tier C + parallel LLM graph, belief and community enrichment |

Seven-suite matrix (the only numbers a later wave may regress against):

| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance | multihop_hidden_bridge | crossdoc_synthesis |
|---|---|---|---|---|---|---|---|
| **A** | 0.769 | 0.729 | 0.748 | 0.383 | 0.936 | 0.292 | 0.855 |
| **B** | 0.774 | 0.769 | 0.805 | 0.524 | 0.936 | 0.308 | 0.787 |
| **C** | 0.837 | 0.857 | 0.895 | 0.938 | 0.936 | 0.368 | 0.833 |
| **D** | 0.888 | 0.862 | 0.912 | 0.951 | 0.936 | 0.551 | 0.878 |

**Multi-Hop & Synthesis separation block** (`musique_2wiki`, `multihop_hidden_bridge`,
`crossdoc_synthesis`):

| Tier | Block composite | Δ vs C | Ratio vs C |
|---|---|---|---|
| **A** | `63.89` | `−4.02 pp` | `0.941×` |
| **B** | `62.32` | `−5.59 pp` | `0.918×` |
| **C** | `67.91` | `0.00 pp` | `1.000×` |
| **D** | `77.24` | **`+9.34 pp`** | **`1.137×`** |

Tier D enrichment cost on the same run: **`814.1 s`**, **`1,252` LLM calls**, `406.3` output tokens
per chunk, `13` `skipped_low_signal`, `graphComplete = true`. Of those 1,252 calls, **`836`
(`66.8 %`) are SG²RAG semantic-gain calls** whose coverage is capped at
`MAX_SEMANTIC_GAIN_CHUNKS = 600` `ORDER BY e.id ASC` — that is `34 %` of the ladder corpus and, on a
production corpus, a sampling by row id rather than by importance. Two thirds of the ingestion bill
went to a phase whose only measured contribution is `crossdoc_synthesis` non-redundancy (§0.2, D9).

### 0.2 Deficit register (exact, per slice)

Every row is a measured deficit with a numerator, a denominator and an owning slice. A slice that
does not move its row does not pass, whatever the composite does.

| # | Deficit (measured) | Evidence | Owner |
|---|---|---|---|
| **A1** | A dense-only queries abstain on correct answers: an **uncalibrated** vector hit scores `RRF_WEIGHT_VECTOR / (RRF_K + 1) = 0.2 / 61 = 0.00328`, **below `RRF_MIN_RELEVANCE = 0.01`**, so the only correct candidate is filtered and the query returns `nothing_known` — the floor silently requires a calibrated embedder (`RRF_WEIGHT_VECTOR_CALIBRATED = 1`) that Tiers A/B do not have | `packages/core/src/engine.ts:248–288`; Tier A `crosslingual_semantic 0.383` | 34A |
| **A2** | Tier B `crossdoc_synthesis` **regresses `−6.8 pp` below Tier A**: `0.855 → 0.787`; `temporal_evolution` `1.000 → 0.708` — a GPU reranker makes synthesis worse than no reranker at all | receipt, per-synthesis breakdown | 34A |
| **A3** | Tier B's blend is an **uncalibrated min–max convex mix** with a fixed `TIER_B_CPU_RERANK_SHARE = 0.35` share for the CPU feature score on every query and every language. On German queries the English-trained n-gram CPU feature is uninformative, so a third of the fused signal is noise: `crosslingual_semantic` A `0.383` / B `0.524` vs C `0.938` | `packages/core/src/fusion.ts`, `minMaxNormalize`, `blendPostRerank` | 34A |
| **A4** | Tier C `crossdoc_synthesis` is **worse than Tier A** (`0.833 < 0.855`) with `redundancy@8 = 23.1 %`: the packer returns near-duplicates and never dedupes-with-backfill | receipt, `nonRedundancy8 76.9 %` | 34A |
| **A5** | The multi-hop candidate window is capped at `RERANK_CALIBRATED_WINDOW_MAX = 32` documents; a 4-hop chain whose four supports are spread across the corpus cannot fit an exhaustive set | `packages/core/src/engine.ts:804` | 34A |
| **A6** | Auto-KG bridge promotion selects by `AUTO_BRIDGE_DOC_FREQ_FLOOR = 20 … AUTO_BRIDGE_MAX_DOC_FREQ = 64` with `ORDER BY doc_freq DESC`, which promotes **mega-hubs**, not the `df 2..16` bridges that join documents; on a 96-document authored suite a floor of 20 is 21 % of the corpus | `packages/core/src/engine.ts:343–349`, `graph-queries.ts` | 34A |
| **A7** | LongMemEval dates live in prose and are never parsed into `validAt`, so every as-of query is answered from an unordered bag | receipt `longmemeval` A `0.748` | 34A |
| **D1** | The traversal ceiling is hardcoded: `MAX_POLICY_DEPTH = 3` graph hops, `MAX_HEAVY_ROUNDS = 3` refinement rounds, `MAX_HEAVY_LLM_CALLS = 3` — the third call is the *final* answer, so an escalated query gets **only two evidence-conditioned rounds** and cannot express a 4-hop chain | `packages/core/src/traversal-policy.ts:53–57` | 34B |
| **D2** | `decompose.followUp()` gathers up to eight hop-1 snippets and puts only **three** × `FOLLOWUP_SNIPPET_CHARS = 360` on the wire (`FOLLOWUP_SNIPPET_HITS = 3`, `HOP1_SNIPPET_LIMIT = 3`) — five to six gathered snippets are discarded before the model can read the bridge | `packages/core/src/decompose.ts:602–613`, `engine.ts:539–543` | 34B |
| **D3** | Evidence-link BFS depth is `≤ min(2, policy.maxDepth)` and `endpoint_alignment` links are hard-capped at `MAX_ENDPOINT_ALIGNMENT_LINKS = 240` **per scope**, with a two-bridge cap per query — a regional limit, not a demand-shaped one | `engine.ts:7552`, `enricher.ts:302` | 34B |
| **D4** | `choosePolicy()` lets the explicit `isGlobal` flag claim the branch before the comparative cue, so `crossdoc/comparative` is answered by a global-synthesis policy: D `0.810` with `EvidenceRecall@8 = 76.7 %` **below C's `83.3 %`** — Tier D wins the suite on non-redundancy, not evidence | `packages/core/src/traversal-policy.ts:367–525` | 34B |
| **D5** | `denseSingleHopGrounded` raises confidence on dense grounding alone and thereby hides the LLM alias cue on **two-document institutional queries**, which is exactly the shape where the alias is the bridge | `packages/core/src/confidence-router.ts:996–1017` | 34B |
| **D6** | 4-hop `multihop_hidden_bridge` `allSupport@5 = 6.3 %` (`1/16` queries) while `nDCG@10 = 0.759`: the tier ranks the chain it can see and cannot retrieve the support it cannot join | receipt, per-hop breakdown | 34B + 35 |
| **D7** | `musique_2wiki` dips `0.912 → 0.888` between the mid-wave fast receipt and the integrated receipt while beliefs fall `7,597 → 3,475` (**`−54 %`**). A belief loss of that size in the chain that also lost multi-hop support is a defect to explain, not a spread to accept | receipt chain (`a99ef07` → `6dc0767`) | 34B + 34C |
| **D8** | `graphrag_governance` is `0.936` at **all four tiers**: `aliasResolution@5 = 85.0 %` at D (Tier **B**, zero LLM, scores `95.0 %`), `communitySummaryQuality = 52.5 %` for `126` summary calls the composite does not weight | receipt, sub-metrics | 34C |
| **D9** | Enrichment efficiency: `836 / 1,252 = 66.8 %` of calls are pairwise semantic gain, `~59 %` of tokens, for a 600-chunk coverage cap; `4,096` `maxOutputTokens` truncation triggers batch bisection that re-sends the same text | receipt, `enricher.ts` | 34C |
| **D10** | Wave 33's 12-chunk cross-document packing hits the hard `4,096`-token cap (~`48 %` truncation on dense batches) and drops mis-indexed quotes — the suspected mechanism behind D7's `−54 %` beliefs | `enricher.ts:1565`, 33B packing | 34C |

### 0.3 Multi-wave convergence & separation goals

The campaign continues wave by wave across Tiers A, B, C and D until **either** condition holds, and
then it stops and says so:

- **(a) Convergence.** In one wave, the *largest* wave-over-wave composite gain among Tiers A, B and C
  is **`< 0.3` points** (doc 12 §7), with `hardRegressions === 0` on the frozen test split. A/B/C are
  then converged; further work on them **MUST** be abandoned rather than polished.
- **(b) Separation.** Tier D reaches **`≥ 20 %` relative improvement over Tier C (`D / C ≥ 1.20×`)**
  on the Multi-Hop & Synthesis block **while raising overall performance across all suites** — i.e.
  no suite at any tier falls below its §0.1 value.

Both conditions are evaluated on one clean, uncached, live 7-suite run per wave. Reaching (b) by
lowering C **MUST NOT** count: only the ratio and the block delta are read, and the no-regression
floor is checked in the same run. `67.91 × 1.20 = 81.49`, so the Wave 34–36 block target is
**`≥ 81.5`** with `musique_2wiki` and `crossdoc_synthesis` held at or above their §0.1 values.

### 0.4 Non-negotiable invariants (`NORC`)

These hold in every run of every wave. A wave that trades one for a composite point has failed.

| ID | Invariant | Check |
|---|---|---|
| `NORC-1` | **SQLite local-first**: one directory, one process, embedded storage; no server-side model required at any tier | fresh `cortex init` + Tier A run with no key |
| `NORC-2` | **Ed25519 immutable signed evidence**: content-addressed, verified before and after indexing and after `forget()` | I3 corpus check |
| `NORC-3` | **Single `WriteGateway`**: enrichment, lazy deepening, cluster writes and claim-key edges all enter through one path | `gateway.no_bypass_path` + every new writer's own fixture |
| `NORC-4` | **Scope is a partition, not a filter**: every new table is `scope_id`-first and every leg carries the predicate | I4 cross-scope fixture per new index |
| `NORC-5` | **Atomic `forget()` scrub**: every new index (join keys, claim-key edges, questions, cluster digests, gain labels) is deleted inside the existing `forget()` transaction and rebuilt byte-identically | scrub positive control per index; `rebuildFromEvidence()` equality |
| `NORC-6` | **`0` new `CORTEX_*` env vars**; `arch.env_budget` stays `24/24` | env-budget count report |
| `NORC-7` | **`0` dataset, suite or query-id gates** anywhere in the diff | `grep` over the diff for suite names |
| `NORC-8` | **`41/41` conformance + `41/41` positive controls**; I1–I11 inherited unchanged — this campaign adds **no** invariant and **no** test id | `bun run test:conformance` |
| `NORC-9` | **Single-hop zero-regression**: every routed-fast query returns the Tier C item list unchanged | I8 + per-suite floor |
| `NORC-10` | **Tier D fast path `≤ 1.05×` Tier C p50**; escalation cost reported, never hidden | receipt row, every wave |
| `NORC-11` | **Anti-bloat**: every lever ships with an ablation; a lever that does not pay is **dropped and named** with its delta | per-lever ablation table |

---

## 1. Unified Research Pool

Three research avenues plus a standing taskforce feed one pool. The pool is not a wish list: a lever
enters a wave only with (i) a named deficit from §0.2 or a falsifiable separation hypothesis, (ii) a
positive control that fails without it, and (iii) an ablation flag. Everything else stays in the pool.

### 1.1 Avenue 1 — competitor repositories (source audits)

Audited at the level of *mechanism*, not marketing. "What we take" is bounded by `NORC-1…11`.

| System | Mechanism audited | Taken into Cortex | Rejected, and why |
|---|---|---|---|
| **Hindsight** | 8-bucket temporal window coverage; per-arm caps with interleaved fusion; IDF-aware BM25 token selection; cheap triage before expensive legs | temporal window coverage as a *coverage* objective (Wave 35 `F5`); per-arm caps with interleaved (not concatenated) fusion; IDF-aware token selection in the CPU arm | their hosted-store assumptions (no local SQLite, no signed evidence) |
| **Zep / Graphiti** | incremental label-propagation communities; deterministic-first entity resolution; combined single-call extraction; greedy MMR | deterministic-first resolution (already L7) extended to a cluster-scoped alias table; combined single-call extraction (Wave 36 compaction); greedy MMR with an **interior λ** — their `λ = 1` collapses to pure relevance and is the bug we fix | their `λ = 1` MMR; unbounded community rebuild |
| **HippoRAG-2** | query-to-triple PPR over a phrase graph | the PPR formulation we already run (doc 15 L2) | its **query-to-node** objective: it optimises per-node query relevance and is blind to **set completeness** — exactly D6's `allSupport@5 = 6.3 %` at `nDCG@10 = 0.759`. Coverage-shaped selection is Wave 35 `F2`/`F4` |
| **LinearRAG** (venue label provisional) | zero-LLM Tri-Graph: sentence↔entity semantic bridging, then **coverage-shaped** passage PPR | zero-LLM sentence↔entity bridge edges as a new PPR edge class; coverage-shaped passage selection as the Wave 35 separation lever | its assumption of a clean sentence split at every tier; Cortex keeps `skipped_low_signal` honesty |
| **LazyGraphRAG** | claim-free noun-phrase partitions; budgeted iterative deepening with a relevance test before any LLM | noun-phrase partitioning as the deterministic clustering substrate before a cluster call; budgeted deepening (extends 33C lazy escalation, Wave 36) | its all-or-nothing indexing: Cortex must remain useful at Tier A with no partitions |
| **PathRAG** | explicit flow-pruned depth-3 paths, pruning by flow rather than by score | explicit depth-3 path enumeration with **flow pruning** for the 4-hop ceiling (Wave 34 `34B`, Wave 35 `F3`) | hard depth-3 truncation — the ceiling is the deficit (D1) |
| **Cognee** | idempotent scoped "memify" passes; degree-canonical union-find | idempotency contract for every new pass (re-run at zero LLM cost when nothing changed); degree-canonical union-find for cluster identity | global (unscoped) memoisation |
| **LightRAG** | no-LLM summary threshold gate: only communities above a size/coverage threshold get an LLM summary | the threshold gate, folded into 34C's grounded community summaries | 126 unconditional summary calls (D8) |

### 1.2 Avenue 2 — 2025–2026 RAG & KG primary sources

Cited by **`arXiv:<id>` only**. Titles, dates and venue labels **MUST** be confirmed from the paper's
own page before public citation (doc 16 §6 discipline); until then only the identifier may appear.

| Ref | Mechanism | Where it lands |
|---|---|---|
| `arXiv:2609.34192` **RidgeRank** | z-score score normalisation with an **interior** rerank weight `w_rerank < 1` | 34A fusion calibration (fixes A2/A3 without letting the reranker dominate) |
| `arXiv:2411.11767` **ReNeuIR** | adaptive retrieval-pool depth instead of a fixed `k` | 34A window policy (A5): depth is a function of query shape, bounded and reported |
| `arXiv:2612.06892` **GBR** | grounded bridge recovery with a `df`-gated corpus NE index | 34A `df 2..16` bridge band (A6); Wave 35 `F1` |
| `arXiv:2612.09466` **WikiSetRisk** | **gold-free** structural fragmentation gate `R_G`: detect a query whose support set is structurally split before answering | Wave 35 `F2` — the only gold-free signal that predicts D6 |
| `arXiv:2612.15038` **ROPE** | separate per-hop layers with explicit **slot reservation** per hop | 34B (4-hop slot reservation) and 34A (per-hop candidate slots) |
| `arXiv:2609.07050` **CEE** | greedy selection under **marginal probe coverage** | Wave 35 `F4` — coverage-shaped packing replaces relevance-only MMR |
| `arXiv:2504.18070` **PropRAG** | proposition hyperedge beam search | Wave 36 `C2` |
| `arXiv:2610.38366` **TCC-RAG**, `arXiv:2410.08815` **StructRAG** | typed-context control; structure-adaptive synthesis | 34B `comparative_dual` policy shape |
| `arXiv:2603.11008` **RM3 PRF** | pseudo-relevance feedback query expansion | 34A expansion budget (bounded, reportable) |
| `arXiv:2502.09891` **ArchRAG** | hierarchical graph compression with attributed communities | 34C grounded community digests |
| `arXiv:2612.14861` **SpreadRAG** | spreading activation with decay over an entity graph | 34B evidence-link BFS budget (D3) |
| **WING-II** (TREC RAG 2025 track; identifier unassigned) | submodular evidence-set selection | Wave 36 `C3` — selection is a submodular objective, not a score cut |

### 1.3 Avenue 3 — Cortex first-principles forensics

The pool above is only admissible because the bottleneck is located in our own code. Every row of
§0.2 is one of these findings; the mapping is the point.

- **Tier A/B/C.** The abstention floor is a **fused** constant applied to a **per-arm** score
  (`0.2 / 61 = 0.00328 < 0.01`, A1). The Tier B blend is min–max normalised and mixes a fixed `0.35`
  CPU share into every language (A3). Tier C has no near-duplicate dedup-with-backfill (A4). The
  multi-hop window is 32 slots (A5). Auto-KG promotes by `doc_freq DESC` from a floor of 20 (A6).
  LongMemEval date text never becomes `validAt` (A7).
- **Tier D.** Three hardcoded ceilings (D1); `followUp()` throws away most of what it gathered (D2);
  evidence-link BFS is depth 2 with a 240-per-scope alignment cap and a 2-bridge cap (D3); `isGlobal`
  hijacks comparative routing (D4); `denseSingleHopGrounded` hides the alias cue (D5); the graph
  cannot express the join that 4-hop needs — no `Date`, `Quantity`, `Identifier`, `Alias`, `BEFORE` or
  `CONTRADICTS` in the extraction schema, and the prompt explicitly rejects "pure dates/numbers" (D6);
  the 12-chunk packing truncates at `4,096` and mis-indexes quotes (D10).

### 1.4 Ingestion Efficiency Taskforce pool

A standing taskforce, not a phase. It meets every wave, proposes against the current receipt, and its
proposals enter a wave only through §1's admission rule. The pool is **pruned** each wave: a proposal
that has been measured flat twice is struck, with the two deltas named.

**Wave 34 — Phase 1 (build now).**

| # | Proposal | Expected effect | Owner |
|---|---|---|---|
| `E-1` | dynamic output-token budget per batch (function of chunk count and chars) instead of a fixed `4,096` | truncation `→ ~0`, bisection `→ ~0` | 34C |
| `E-2` | JSON salvage: keep the well-formed records of a truncated body instead of bisecting the whole batch | call count, `bisectedBatches` as a quality signal | 34C |
| `E-3` | batch-wide **verbatim quote re-attribution**: a quote that exists in any chunk of the batch is re-bound to the chunk that actually contains it (exact substring, deterministic) | restores the belief loss behind D7 | 34C |
| `E-4` | coherent 4-document cross-document packing: same-document adjacency, ≤ 4 documents per call, per-chunk `evidence_id` markers | fill rate up, provenance exact | 34C |
| `E-5` | **deterministic-first hybrid SG²RAG**: novelty from claim-key/join-key set difference; only the ambiguous band goes to a model, with key lists and 8–16 pairs per call; the 600-chunk cap is removed because the deterministic band is free | `836 → < 60` calls, coverage `100 %` | 34C |
| `E-6` | per-phase token / call / wall-clock instrumentation (`stats.enrichment.phases[]`) | cost becomes measured, not reconstructed | 34C |
| `E-7` | extractive, quote-grounded community summaries (no free generation; a digest sentence without a supporting quote is dropped) | `communitySummaryQuality` raised and *honestly* bounded | 34C |

**Waves 35–36 — Phase 2 (build only after Phase 1's receipt).**

| # | Proposal | Expected effect | Wave |
|---|---|---|---|
| `E-8` | zero-LLM `E1`/`E2` entity-ID compact wire encoding: entities get stable short ids in the scope, the call references ids not names | `−50 %` output tokens | 35 |
| `E-9` | **Claim-Key Algebra**: zero-token `CORROBORATES` / `SUPERSEDES` / `CONTRADICTS` / `COMPARES` edges derived from the stored claim keys and value hashes — the retrieval leg already exists and is starved (`RRF_WEIGHT_CLAIM_KEY = 2.2` reads a graph nothing writes) | temporal, comparative and causal synthesis without tokens | 35 |
| `E-10` | **Join-Key Index**: dates, quantities, identifiers, titles and acronyms indexed as `df`-gated bridge keys, admitted as a PPR edge class | the 4-hop join the schema cannot express | 35 |
| `E-11` | **Question-Anticipation Cluster Indexing**: one compact call per deterministic cluster producing 3–5 multi-document questions | the 4-hop vocabulary foothold | 36 |
| `E-12` | delta-only community summaries + an extraction cache scrubbed by `forget()` | re-ingest cost `→ ~0` | 36 |
| `E-13` | cluster-first single-pass synthesis (alias table, bridge triples, contradictions, questions, digest in one call) | `~5×` fewer calls | 36 |

---

## 2. Wave 34 — Foundation & Structural Fixes + Ingestion Efficiency Phase 1

Wave 34 is deliberately unglamorous: fix the leaf bugs that cap A/B/C, lift the Tier D ceiling that
caps 4-hop, and make ingestion cheap enough that Tiers 35–36 can afford to be ambitious. It adds **no
new retrieval paradigm**.

### 2.1 Track 34A — Tier A/B/C leaf and engine fixes

1. **Per-arm abstention floor (A1, MUST).** The relevance floor MUST be evaluated per arm on that
   arm's own scale: an uncalibrated vector contribution (`RRF_WEIGHT_VECTOR = 0.2`) MUST be compared
   against a vector-specific floor, not against the fused `RRF_MIN_RELEVANCE = 0.01` sized for a
   calibrated leg. The floor value MUST be derived from a calibrated score distribution per embedder
   and per scope (the doc 09 §4.4 calibration row), never a global constant. Positive control: an
   in-domain dense-only query returns its answer at Tier A; an out-of-domain query still returns
   `nothing_known` with a reason code.
2. **Tier B fusion calibration (A2, A3, MUST).** `minMaxNormalize` + `blendPostRerank` MUST become a
   **z-score** blend with an **interior** rerank weight (`w_rerank < 1`, RidgeRank) and per-language
   feature weighting. The fixed `TIER_B_CPU_RERANK_SHARE = 0.35` MUST become a measured share: it
   MAY stay `0.35` for English and MUST fall toward zero where the CPU feature set carries no signal
   (non-English queries on the n-gram embedder). Positive control: the fixture where Tier B's
   `temporal_evolution` fell `1.000 → 0.708` recovers; the negative control (a query where the CPU
   arm is the only true signal) does **not** lose its rank.
3. **Tier C dedup-with-backfill (A4, MUST).** Packing MUST dedupe near-duplicates at set
   construction and **backfill to `k`** from the ranked pool, with an interior-λ MMR
   (`λ ∈ (0,1)`, never `1`) and a facet-aware coverage term. `redundancy@8` MUST fall and
   `evidenceRecall@8` MUST not fall with it — both are gates, not one.
4. **Adaptive multi-hop window (A5, MUST).** The 32-slot window becomes a **depth function**: fast
   path keeps `32`; escalated queries reserve per-hop slots (ROPE) and MAY widen to a bounded
   maximum. The widening MUST be reported (`stats.traversal.window`) and MUST NOT apply to routed-fast
   queries (`NORC-9`).
5. **`df`-band bridge promotion (A6, MUST).** Bridge promotion MUST select a corpus-relative band
   (`max(2, ⌊0.02·N⌋) … min(16, ⌊0.05·N⌋)`) instead of `AUTO_BRIDGE_DOC_FREQ_FLOOR = 20` with
   `ORDER BY doc_freq DESC`. Mega-hubs stay eligible for the **visual** graph (`AUTO_BRIDGE_LIMIT =
   16` unchanged) but MUST NOT be promoted as retrieval bridges. The `df` histogram MUST appear in
   `stats`.
6. **Date → `validAt` (A7, MUST).** A deterministic parser extracts asserted dates from prose into
   `validAt`/`invalidAt` at write time, through `WriteGateway`, with an explicit confidence and
   source quote. A date that cannot be resolved to a day MUST be stored as a window, never guessed.
   Positive control: an as-of query at a known date returns the pre-correction belief.
7. **Zero LLM in this track.** 34A MUST add zero model calls: every lever in this track is a
   deterministic function of stored text and stored scores.

**Gate (34A).** `B_crossdoc ≥ 0.855` (A's value: the regression must be erased, not narrowed),
`C_crossdoc ≥ 0.855` **with** `redundancy@8 ≤ 20.0 %`, `B_temporal_evolution ≥ 0.938` (A's value),
`crosslingual_semantic` A `≥ 0.50` / B `≥ 0.60`, `A ≥ 71.32`, `B ≥ 76.13`, `C ≥ 89.26`. A slice that
reaches a floor by lowering its neighbour fails.

### 2.2 Track 34B — Tier D 4-hop ceiling, evidence use and routing honesty

1. **Raise the hardcoded ceilings (D1, MUST).** `MAX_POLICY_DEPTH = 4` (bounded, reported);
   `MAX_HEAVY_ROUNDS ≥ 4` and `MAX_HEAVY_LLM_CALLS ≥ 5`, so an escalated query gets **at least three
   evidence-conditioned rounds** instead of two. The caps stay constants (no new env var, `NORC-6`);
   the *per-query* cost MUST be reported per escalated query.
2. **Five-snippet `followUp` (D2, MUST).** `FOLLOWUP_SNIPPET_HITS = 5`, `HOP1_SNIPPET_LIMIT = 5`, with
   a **total** snippet character budget (`≤ 2,000` chars) rather than a per-snippet cut, deterministic
   dedupe by content hash, and the typed-edge block retained. Snippets are ordered by hop proximity,
   not by retrieval score. Positive control: a 4-hop fixture whose bridge lives in snippet 4 is
   answered only when the 5-snippet window is on.
3. **`comparative_dual` routing (D4, MUST).** `choosePolicy()` MUST evaluate the comparative cue
   **before** the explicit `isGlobal` claim, and MUST route a comparative query to a dual-arm policy
   that retrieves per facet and merges with facet-aware MMR. `isGlobal` remains authoritative for
   genuine global synthesis. Positive control: the comparative fixture that scored `evidenceRecall@8
   = 76.7 %` at D recovers above C's `83.3 %`; the global fixture still routes global.
4. **Multi-support alias cue (D5, MUST).** `denseSingleHopGrounded` MUST NOT mask the LLM alias cue
   when the document set is small and institutional (two documents, one alias bridge). Confidence MAY
   be raised only when dense grounding **and** alias resolution agree, or when the second document is
   genuinely redundant.
5. **Evidence-link budget (D3, MUST).** BFS depth becomes `min(3, policy.maxDepth)` on escalated
   queries only; the `240`-per-scope `endpoint_alignment` cap becomes a **spread-weighted budget**
   (degree-canonical, per-scope, capped) and the 2-bridge cap becomes support-count-aware. Every link
   written MUST carry its provenance and be scrubbed by `forget()` (`NORC-5`).
6. **Hop-layer slot reservation (MUST).** Escalated queries reserve ≥ 1 slot per hop layer so hop 4
   cannot be crowded out by a high-scoring hop-2 cluster; reservation is bounded and reported.
7. **Explicit depth-3 path enumeration with flow pruning (MUST, bounded).** Paths are enumerated to
   depth 3 from escalated seeds and pruned by **flow** (edge weight × endpoint support), not by score
   alone. Path count and prune ratio MUST appear in `stats.traversal`.

**Gate (34B).** 4-hop `multihop_hidden_bridge allSupport@5 ≥ 12.5 %` (2× the `6.3 %` baseline) and 3-hop
`≥ 52 %` (from `45.8 %`), with `multihop_hidden_bridge ≥ 0.551` and `crossdoc/comparative ≥ 0.833` with
`evidenceRecall@8 ≥ 83.3 %`; `musique_2wiki ≥ 0.888` **and the belief count restored** by 34C
(`≥ 6,000` beliefs on the standard corpus, up from `3,475`); escalation cost reported per query.

### 2.3 Track 34C — Ingestion efficiency Phase 1 (the receipt that pays for Waves 35–36)

1. **Dynamic output budget (`E-1`, MUST).** The enricher MUST compute `maxOutputTokens` per batch from
   the chunk count and the batch's character load, with a floor and a ceiling; the fixed `4,096` MAY
   remain as the ceiling only. Every call MUST report `budget`, `usedOutputTokens` and
   `truncated: boolean`.
2. **JSON salvage (`E-2`, MUST).** A truncated or malformed body MUST be salvaged record-by-record
   before any bisection: well-formed records commit with their own provenance, malformed ones are
   counted (`salvagedRecords`, `lineRejected`, `bisectedBatches`). Bisection stays as a safety net and
   MUST NOT be the primary recovery path.
3. **Batch-wide verbatim quote re-attribution (`E-3`, MUST).** For every extracted quote the enricher
   MUST search the **whole batch** for an exact substring match and re-bind the quote to the chunk that
   actually contains it. A quote that matches nowhere is dropped and counted (`quoteDropped`). A quote
   MUST NOT be attributed to a chunk that does not contain it. This is the named repair for `D10`/D7.
4. **Coherent cross-document packing (`E-4`, MUST).** Packing MUST group ≤ 4 documents per call with
   same-document adjacency, per-chunk `<<<CORTEX_CHUNK_i source="…">>>` markers and exact per-chunk
   `evidence_id` provenance. A batch MUST NOT interleave documents when the same token cost buys
   adjacency.
5. **Deterministic-first hybrid SG²RAG (`E-5`, MUST).** Semantic gain MUST resolve the unambiguous
   band deterministically from stored claim-key and join-key sets (set difference and entity delta),
   and send **only** the ambiguous band to a model, with **8–16 pairs per call**, key lists rather than
   passage text, and positional pair ids. `MAX_SEMANTIC_GAIN_CHUNKS = 600` MUST be removed: the
   deterministic band covers the whole corpus at zero token cost, and the model band is bounded by the
   ambiguous fraction, not by row id. Coverage MUST be reported as `gainCoverage = labelled /
   activeChunks`.
6. **Per-phase accounting (`E-6`, MUST).** `stats.enrichment.phases[]` MUST name, per phase
   (extraction, gain-deterministic, gain-model, communities, detail pass), `calls`, `inputTokens`,
   `outputTokens`, `wallMs`; the receipt MUST publish `ingestCommitMs` separately from `enrichWallMs`.
   A blended `out-tok/chunk` without a phase breakdown MUST NOT be published.
7. **Extractive grounded community summaries (`E-7`, MUST).** A digest sentence MUST cite at least one
   supporting quote from a member chunk; an uncited sentence is dropped. The LightRAG/LazyGraphRAG
   threshold gate applies: a community below the size/coverage threshold gets **no** call.
   `communitySummaryQuality` MUST be reported per tier and MUST rise above `52.5 %` *without* the
   composite depending on it.
8. **Idempotency (MUST).** Every Phase-1 pass MUST be a no-op at zero LLM cost when nothing changed
   (Cognee discipline), and MUST be scrubbed inside `forget()` (`NORC-5`).

**Gate (34C).** SG²RAG calls **`< 60`** with `gainCoverage = 100 %` of active chunks; total Tier D LLM
calls **`≤ 500`** (arithmetic: `1,252 − 836 + < 60 ≈ < 480`); enrich wall-clock **`≤ 60 %` of
`814.1 s`** (`≤ 488 s`); `bisectedBatches < 2 %`; `quoteDropped = 0` on the standard corpus; beliefs
restored to **`≥ 6,000`**; `graphComplete` still `true` with `skipped_low_signal` reported.

### 2.4 Wave 34 acceptance gates (pre-registered, one clean uncached run)

All of §0.4 plus:

| Gate | Statement |
|---|---|
| **W34-1** | No-regression floor: `A ≥ 71.32`, `B ≥ 76.13`, `C ≥ 89.26`, `D ≥ 90.97`; no suite below its §0.1 value. |
| **W34-2** | Lift: at least **`+0.3 pp`** on one of A/B/C **and** `D ≥ 90.97`; the A/B/C gain is the number the stopping rule reads next wave. |
| **W34-3** | Separation holds: block `≥ 77.24` **and** `D_block − C_block ≥ +9.34 pp`. The ratio is reported but is not the binding number in this wave: if 34A lifts C, Tier D MUST lift by at least as much, otherwise the tier lost separation to a better Tier C. |
| **W34-4** | Tier D ceiling: 4-hop `allSupport@5 ≥ 12.5 %`, 3-hop `≥ 52 %`. |
| **W34-5** | Redundancy and evidence both: `C redundancy@8 ≤ 20.0 %` **and** `C evidenceRecall@8 ≥ 86.0 %`. |
| **W34-6** | Efficiency: `sg2ragCalls < 60`, `gainCoverage = 100 %`, total calls `≤ 500`, enrich `≤ 488 s`, phases reported. |
| **W34-7** | Invariants: forbidden hits `0`, provider errors `0`, `41/41 + 41/41`, env `24/24`, single-hop zero-regression, fast path `≤ 1.05×` C p50. |
| **W34-8** | Reporting: 7-suite matrix, per-hop-depth and per-synthesis-type breakdowns, per-lever ablation with dropped levers and their deltas, phase cost table. |

A wave **MUST NOT** be declared met on a subset of W34-1…8.

### 2.5 Parallel decomposition (disjoint write scopes)

Designed for parallel `local-agent` slots; a slice that needs another slice's scope is blocked until
that slice lands. `34A` and `34B` share `engine.ts`, so they land **in sequence** and the second
rebases; `34C` is disjoint from both except the packing call site, which it owns.

| Slice | Exclusive write scope | Gate |
|---|---|---|
| **34A — Tier A/B/C leaves** | `packages/core/src/{fusion.ts,subject-mentions.ts,engine.ts}` (abstention, window, `df` band, dedup/backfill), `packages/core/src/temporal-resolve.ts`, `packages/core/test/wave34-{abstention,fusion,dedup,bridge-band,temporal}.test.ts` | A ≥ 71.32, B ≥ 76.13, C ≥ 89.26; `B_crossdoc ≥ 0.833`; `C redundancy@8 ≤ 20 %`; zero LLM added |
| **34B — Tier D ceiling & routing** | `packages/core/src/{traversal-policy.ts,decompose.ts,confidence-router.ts,engine.ts}` (depth/rounds, `followUp`, `comparative_dual`, alias cue, link budget, hop slots), `packages/core/test/wave34-tierd-{ceiling,routing,followup}.test.ts` | 4-hop `allSupport@5 ≥ 12.5 %`, 3-hop `≥ 52 %`; `comparative ≥ 0.833` with `evidenceRecall@8 ≥ 83.3 %`; fast path `≤ 1.05×` |
| **34C — Ingestion Phase 1** | `packages/worker/src/{enricher.ts,llm.ts}`, `packages/core/src/semantic-gain.ts`, `packages/core/src/enrichment-store.ts` (new counters only), `packages/worker/test/wave34-{budget,salvage,quotes,packing,gain,phases}.test.ts` | `sg2rag < 60`, `gainCoverage 100 %`, `≤ 500` calls, `≤ 488 s`, `quoteDropped 0`, beliefs `≥ 6,000` |
| **34D — Receipt & docs** | `evals/tier-ladder/src/{run.ts,report.ts}`, `evals/tier-ladder/results/**`, `docs/v2/19-…` (§5 append), `README.md` | ledger row appended from the committed run; `validate-docs` green |

Each slice is independently reviewed against this brief, its gate re-run, and its positive control
observed **failing without the lever**, before integration.

---

## 3. Wave 35 — Frontier Retrieval & Separation

Wave 35 is **driven by Wave 34's live receipt and per-query error analysis**, not by this document's
priors: the constants below are set on the dev slice after 34 lands and frozen before the verification
run. Its levers exist because 34 is expected to lift 4-hop `allSupport@5` only to the low teens — a
*join* problem, not a tuning problem.

| # | Lever | Principle | Positive control | Ablation |
|---|---|---|---|---|
| **F1** | **GBR grounded bridge recovery** with a `df`-gated corpus NE index | a bridge entity the question never names must be reachable from the question's named entities through a `df`-gated index, not through cosine | a 4-hop fixture whose bridge is absent from both question and hop-1 top-5 becomes reachable | `--ablate gbr` |
| **F2** | **WikiSetRisk `R_G` fragmentation gate** (gold-free) | a query whose support set is structurally fragmented is detectable *before* answering; the router must escalate on `R_G`, not on score | a fragmented-support fixture escalates; a compact-support fixture does not | `--ablate set-risk` |
| **F3** | **PathRAG flow-pruned paths**, depth 3→4 | explicit paths pruned by flow beat implicit PPR diffusion for chains ≥ 3 hops | the chain-scoring fixture degrades monotonically as depth is cut | `--ablate paths` |
| **F4** | **LinearRAG Tri-Graph** zero-LLM sentence↔entity bridging + **coverage-shaped** passage PPR | retrieval must optimise **set completeness**, not per-node relevance (HippoRAG-2's gap) | a fixture where per-node ranking is correct and the set is incomplete scores lower than the coverage-shaped selection | `--ablate trigraph` |
| **F5** | **Temporal window coverage** (8-bucket, Hindsight) | a temporal query needs coverage across the whole asserted window, not the top-scoring bucket | `temporal_evolution` fixture: coverage selection ≥ score selection | `--ablate time-buckets` |
| **F6** | **Ingestion Phase 2 — `E1`/`E2` wire encoding + Claim-Key Algebra (`E-8`, `E-9`)** | identifiers the caller already knows must not be paid for twice; `CORROBORATES`/`SUPERSEDES`/`CONTRADICTS`/`COMPARES` are derivable at zero tokens | a `SUPERSEDES` chain plus `forget()` restores the prior value with `staleAnswers = 0`; `CORROBORATES` increments instead of duplicating | `--ablate wire-ids`, `--ablate claim-algebra` |

**Gate (W35).** Block `≥ max(77.24, W34_block)` with ratio **`≥ 1.18×`** and 4-hop `allSupport@5 ≥
25 %`; no suite below its W34 value; Phase-2 output tokens **`−50 %`** per chunk; `staleAnswers = 0` on
the forgetting fixture. If the largest A/B/C gain is `< 0.3` points in this wave, stopping criterion
(a) fires for A/B/C and Wave 36 spends nothing further on them.

---

## 4. Wave 36 — Convergence, Question Anticipation, Beam & Compaction

Driven by Wave 35's receipt. Wave 36 is allowed to **delete** more than it builds.

| # | Lever | Rule |
|---|---|---|
| **C1** | **Question-Anticipation Cluster Indexing (`E-11`)** | deterministic clusters (join-key components ∪ dense neighbours `cos ∈ [0.45, 0.85]`, cross-document required, fixed-seed tie-breaks); one call per cluster yields 3–5 questions ≤ 120 chars, each containing a join key that exists in **≥ 2** member chunks (checked at write) and `derived_from` its cluster; a hit lifts members **round-robin**, capped. A question is a retrieval key, never a citation. Clusters are formed at ingest, before any query exists, so the eval cannot leak |
| **C2** | **PropRAG proposition hyperedge beam** | bounded beam over proposition hyperedges, width reported; a beam that does not beat the flow-path arm is dropped by name |
| **C3** | **Submodular evidence-set selection** (WING-II / CEE) | selection maximises marginal coverage under a hard `k`; the selection function is reported, not implied |
| **C4** | **Cluster-first compaction (`E-13`)** | alias table, bridge triples, contradictions, questions and digest in **one** call per cluster; targets `≤ 300` calls for the ladder corpus; only after C1 proves the cluster boundary is sound |
| **C5** | **Prune** | every lever measured negative or flat **twice** is removed in this wave with both deltas named; no lever survives on narrative |

**Gate (W36).** Either stopping criterion:
- **(b) Separation met:** block ratio **`≥ 1.20×`** (`≥ 81.5`) with every suite at or above its §0.1
  value; or
- **(a) Converged:** largest A/B/C wave-over-wave gain `< 0.3` points, `hardRegressions === 0`, and the
  campaign closes with the block ratio it actually reached.

Either way the closing receipt MUST state which criterion fired, on which run, and which levers were
dropped with their deltas.

---

## 5. Wave-to-Wave Receipt Ledger

One row per wave, appended only from a **committed, clean, uncached, live** 7-suite run (`--scale
standard --cache-off --rerank-prefix`), with `0` forbidden hits and `0` provider errors. A row that
cannot cite its commit does not exist.

| Wave | Commit | A | B | C | D | Block C → D | 4-hop `allSup@5` | Stopping check |
|---|---|---|---|---|---|---|---|---|
| **33** | `6dc0767` / `0dc56ec` | `71.32` | `76.13` | `89.26` | `90.97` | `67.91 → 77.24` (`+9.34 pp`, `1.137×`) | `6.3 %` (`1/16`) | neither (a) nor (b): A/B/C not converged, `D/C = 1.137 < 1.20` |
| **34** | `64f2484` | `71.04` | `75.13` | `89.04` | `90.44` | `66.54 → 76.04` (`+9.50 pp`, `1.143×`) | `0.0 %` (`0/16`) | continue to Wave 35: huge ingestion win (`-46%` calls, `0` bisections, `+46%` beliefs, `3-hop D 0.660`), but 4 retrieval levers caused regressions caught by ablation (`0.90` dedup on multihop, Tier B `gpuHeadLeads` disabling stabiliser, `promoteAutoGraph` bucket, unverified `hopLayerById` in `reserveHopLayerSlots`) → pruned/tuned in Wave 35 alongside F1–F6 |
| **35** | `8c45899` | `71.29` | `75.01` | `89.44` | `91.41` | `67.70 → 74.97` (`+7.27 pp`, `1.107×`) | `12.5 %` (`2/16`) | continue to Wave 36: new 5-core records on C (`89.44`) & D (`91.41`, `musique 0.908`, 4-hop doubled), `-19%` output tokens (`599k → 486k`), Claim Algebra + Join Keys live; snapshot ablations isolated 5 regressing levers (`rm3-prf`, `selective-bm25`, `time-buckets`, `timeline`, `aspectCoverage`) + PathRAG index-0 prepend + wire string `"0"` rejection (`88` bisections) |
| **36** | `5c4af1d` | `72.24` | `75.92` | `89.36` | `90.85` | `67.54 → 72.16` (`+4.62 pp`, `1.068×`) | `6.3 %` (`1/16`) | continue to Wave 37: Tier A new record `72.24` (`36A1` bilingual anchor `+4.4 pp` crosslingual), enrich wall slashed `2.28×` (`814 s → 356.6 s`, `349` calls, `250k` out, `0` failed, `4` bisections); paired ablations exposed 10-doc attention dilution (`-44%` typed rels), 4-slot `424` dropped quotes, and `36D4 predicate-scan` off-domain bleed |
| **37** | `aa86174` | `72.24` | `75.93` | `89.53` | `91.32` | `67.50 → 76.98` (`+9.48 pp`, `1.140×`) | `0.0 %` (`0/16`) | continue to Wave 38: restored rich 4-doc + 5-slot packs (`6,321` beliefs, `4,206` typed rels, `2` bisections, `2` quotes dropped, `0` failed), Tier C record `89.53`, `musique D 0.920`, `multihop nDCG 80.0%`; fixed PathRAG `auto:`/`ent_*` ID schism + cross-doc bridges; ablations isolated PathRAG unverified `hopLayerById` (`-6.2 pp`) + unvetted `communityIndex`/`gainComplement` |
| **38** | `63440d4` | `72.62` | `75.89` | `89.03` | `90.59` | `67.31 → 80.62` (`+13.31 pp`, `1.198×`) | `43.8 %` (`7/16`) | polish to 38.1: coherent subgraph completion jumped 4-hop `0% → 43.8%` (`multihop 0.646`, `1.198×` block, `86.04` all-suite, Tier A record `72.62`), singleton entity triage cut embeds `-52.5%` (`17.5k → 8.3k`); caught 1-line preamble trim dropping wire `523 → 14` |
| **38.1** | `255fefe` | `72.62` | `76.08` | `89.19` | `91.62` | `67.49 → 77.88` (`+10.39 pp`, `1.154×`) | `12.5 %` (`2/16`) | **campaign checkpoint locked (`v2`):** restored `98.7%` wire compliance (`531/538`), all-time clean records on **Tier A `72.62`**, **Tier D 5-core `91.62`**, **Tier D all-suite `85.69`**, **`graphrag_governance 0.969` (`100%` theme / `95%` alias)**, **`6,527` beliefs (`+88%` vs W33)**, **`4,210` typed rels (`+62%`)**, **`5,590` links (`+303%`)**, `-53%` calls (`589`), `-38%` out tok (`446k`), `0` dropped quotes, `0` failed, + first-class **Venice Mode** (`text-embedding-qwen3-8b@2048d` + `qwen-4-35b-a3b` `$0.055/1k docs` @ `316 ch/m`) |

Efficiency ledger — the same rows, the columns that decide whether Tier D earns its cost:

| Wave | All-suite A / B / C / D | C `redundancy@8` | Enrich wall (s) | LLM calls | SG²RAG calls | `gainCoverage` | Beliefs | `communitySummaryQuality` |
|---|---|---|---|---|---|---|---|---|
| **33** | `67.33 / 70.03 / 80.91 / 85.40` | `23.1 %` | `814.1` | `1,252` | `836` (`66.8 %`) | `≤ 600` chunks (capped) | `3,475` | `52.5 %` |
| **34** | `67.09 / 68.83 / 80.44 / 84.76` | `17.2 %` | `611.5` | `673` | `4` (`0.6 %`) | `≤ 2,500` chunks (`6,483` det pairs → `6,512` edges) | `5,056` | `56.5 %` |
| **35** | `67.26 / 69.15 / 80.92 / 84.45` | `20.3 %` | `586.1` | `849` | `4` (`0.5 %`) | `6,480` det pairs → `6,514` edges | `4,893` | `55.8 %` |
| **36** | `68.08 / 69.45 / 80.91 / 82.81` | `21.6 %` | `356.6` | `349` | `6` (`1.7 %`) | `6,467` det pairs → `6,517` edges | `3,936` | `52.1 %` |
| **37** | `68.08 / 69.76 / 80.86 / 85.08` | `21.6 %` | `519.6` | `580` | `4` (`0.7 %`) | `6,487` det pairs → `6,512` edges | `6,321` | `54.9 %` |
| **38** | `67.54 / 69.70 / 80.69 / 86.04` | `21.6 %` | `534.1` | `583` | `10` (`1.7 %`) | `6,422` det pairs → `6,517` edges | `3,079` | `51.0 %` |
| **38.1** | `67.54 / 69.82 / 80.67 / 85.69` | `21.6 %` | `556.0` | `589` | `6` (`1.0 %`) | `6,488` det pairs → `6,514` edges | `6,527` | `55.3 %` |

Derived checks a rainy-day reader can do in their head: `836 / 1,252 = 66.8 %`; Wave 34's call target
`1,252 − 836 + < 60 ≈ < 480`; the separation target `67.91 × 1.20 = 81.49`.

---

## 6. What a wave in this campaign may not do

- It **MUST NOT** special-case a dataset, suite, query id, expected answer, scope name or fixture path
  (`NORC-7`). A grep for suite names over the diff returns zero hits.
- It **MUST NOT** reach a floor by lowering a neighbour tier; only deltas count when both floors hold.
- It **MUST NOT** add an invariant, a test id or a `CORTEX_*` variable: conformance stays
  `41/41 + 41/41`, `arch.env_budget` stays `24/24`.
- It **MUST NOT** let an unescalated query pay for escalation, or let an escalated query hide its cost.
- It **MUST NOT** report a number without its numerator and denominator in the same table, and **MUST
  NOT** publish a blended per-chunk token figure without the per-phase breakdown.
- It **MUST NOT** keep a lever that was measured negative or flat twice; it **MUST** delete it and name
  the two deltas.
- It **MUST NOT** mutate the graph during the query phase and fold that into the frozen-slice number;
  a demand-driven deepening is reported as its own tier variant (`D-warm`), never as `D`.
- It **MUST NOT** let a derived index — join key, claim-key edge, question, digest, gain label — become
  citable. Every citation resolves to signed evidence.
- It **MUST NOT** weaken an abstention gate to gain recall on a suite; a gate change is its own wave
  with its own positive controls.
- It **MUST NOT** claim a venue, title or date for a cited identifier that a worker has not confirmed
  from the source itself.

---

## References

Cited by identifier only; titles, dates and venue labels for every `arXiv:` entry **MUST** be
confirmed from the paper's own page before public citation (doc 16 §6). Competitor mechanisms in §1.1
refer to public repositories audited at the mechanism level; no internal host, endpoint, port, key,
customer or role alias appears in this document.

- Retrieval and stopping rule: [`12`](./12-BENCHMARKS-AND-CONVERGENCE.md) §7.
- Tier ladder, enrichment phases, `arch.env_budget`: [`14`](./14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md) §2.4.
- L1–L9 and the additive-index invariants: [`15`](./15-HIGH-SIGNAL-RETRIEVAL-AND-PROPOSITION-GRAPH.md) §2–3.
- I1–I11, PPR weights and the module contract: [`16`](./16-EVIDENCE-ENGINEERING-AND-QUERY-ADAPTIVE-GRAPH.md) §2–5.
- The one canonical Tier D, `skipped_low_signal` and wire abort: [`18`](./18-WAVE-33-FAST-TIER-D-LIVE-CORPUS-AND-LAUNCH.md) §1.
- The frozen baseline this document is judged against: `evals/tier-ladder/results/tier-comparison.{md,json}`.
