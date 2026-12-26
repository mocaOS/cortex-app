# 26 — Correction-aware agents and verifiable retrieval

**Proposed · 26 December 2026 · Waves 73–82 · awaiting explicit start.**
[Execution plan](../../plans/2026-12-26-correction-aware-agents.md) · [32 assignments per wave](../../plans/2026-12-26-correction-aware-agents.slots.md) · [Dependency graph](../../plans/2026-12-26-correction-aware-agents.graph.json) · [Prior scorecard](25-ADAPTIVE-LEARNING-AND-UNIVERSAL-AGENT-MEMORY.md#3-target-scorecard)

## 1. The product test

**When one decision changes, does a fresh agent change exactly the right action, for the right reason?** An agent must be able to use Cortex from an installed client, cite the current sources behind its first action, and distinguish what changed from what remains valid. The ordinary local path must work without an external model. A helper export, a scored passage or a description of a patch does not demonstrate this behavior.

Use this example for development only. A finance policy (E1) requires integer cents. Two separately authorized exceptions allow decimal dollars in a billing exporter (E2) and a refunds exporter (E3). Another scope has a nearly identical exception (E5). A subsequent signed decision (E4) revokes **only** E2. Give each source a valid time and a recorded time. Preserve the policy and exception history.

| Trial | What the independent checker must observe |
|---|---|
| Before revocation | Both exporters honor their own exceptions. A third exporter still uses cents. The quote, source, scope and authority for each claim resolve. |
| Revoke E2, pause repair, restart, echo the old instruction in the prompt | First billing edit uses cents, citing E1 **and** E4. Refunds remains decimal under E3. Hidden tests execute the changes. No E5 text, ID or inferred edge reaches the finance-only caller. |
| Revoke between recall and action | Revalidation detects the changed dependency. Refresh the affected decision before acting or withhold it. Do not blindly replay the handoff. |
| Historical lookup, then current lookup | An authorized read before the effective date explains E2. Late-recorded corrections respect both clocks. A historical answer confers no current permission. |
| Remove authority, conflict, insufficient budget or incomplete register | Distinguish a resolvable ambiguity from missing evidence and a contested decision. No inferred approval, silent scope expansion or fabricated quote. |
| Forget a source, rebuild, retry import and resume through another host | Deleted values and dependent guidance remain unavailable. Independently supported facts survive. Denied scopes do not leak through status, counts or diagnostics. |

Repeat with reverse handoff, a renamed symbol, conflicting dates, duplicate text and a harmless unrelated write. Use unrelated repositories and wording for confirmation. The principal, scope policy, evidence and approved actions are part of the world; expected answers and hidden tests are not agent inputs.

## 2. Evidence to repair

These are prior **observations**, not new results. [Spec 25](25-ADAPTIVE-LEARNING-AND-UNIVERSAL-AGENT-MEMORY.md) and the [local checkpoint](../../.cortex/checkpoint.md) supply the comparison context.

| Observation | Consequence for this proposal |
|---|---|
| Local A/B/C all-seven 80.96/81.02/85.08 → 86.04/89.38/93.57 on 280 queries | Historical snapshots differ from the precise starting tree. Attribute a gain only to matched arms. Do not append a simulated fourth tier to this series. |
| The last bundle passed 14/14 receipt checks; current `--thresholds` replay reported 22 missing metric fields, four invalid paired arrays and one split-hash finding | The eight numeric checks it reached passed, but it evaluated zero paired bounds. Restore native metrics, split identities and denominator-level data. Report integrity and performance separately. |
| Full SciFact .726957 vs .740 target, NFCorpus .354994 vs .350, ArguAna .435323 with R@100 .9630 after the long-query fix | SciFact is a genuine missed floor by inspection. ArguAna is a development regression suite. Require new transfer data for a generalization claim. |
| LongMemEval-S from an earlier tree: SR@5 .978617; all supports 446/470; strict empty 13/30 vs internal 63/63 | Separate rank, visible evidence, missing facts and reader decisions. A correct passage is not a correct answer. Repeat the complete run. |
| Two MCP paths returned an evidence link but an empty quote and null verification time after a verified assertion | Preserve the binding across the entire read path. Verify the actual client representation, including compact mode. |
| 36/36 entity matches, separate 12-task graph simulator, authored multilingual tokenizer diagnostic, 24 warm queries at 10k p95 222 ms | Useful regressions; none establishes production graph lift, multilingual engine quality or sustained scale. |
| Root + daily skill 19,020 bytes; four explicitly loaded development prompts scored 12/12 vs 5/12 rubric checks | Preserve the shorter workflow. Test whether hosts choose it without a hint, pass valid arguments and refrain from unauthorized work. |

## 3. Binding boundaries

All [OB-01–OB-17](../engineering/ARCHITECTURE-CONTRACT.md#2-obligations) apply throughout. These are additional acceptance conditions for the proposed work:

1. All durable changes, including repair, feedback, refresh and retirement, use `WriteGateway`. Reads cause **zero SQLite writes**, including diagnostics, cache fill, policy lookup, usage and maintenance. Check connection change deltas and statements across all opened databases. Exercise a positive write control. No compulsory telemetry, account, network or model download.
2. Apply current authority, visibility, deletion and both clocks before candidate limits, joins, expansion and serialization. Cross-scope reads require comparable scores. One scope per write, belief and graph path. Preserve legitimate independent parents. No standing or authority from score, co-occurrence, model output or repeated agreement by one owner.
3. Keep exactly eight canonical MCP tools, zero CLI imports in MCP, existing protocol fallbacks, explicit legacy opt-in and zero new `CORTEX_*` variables. Prefer existing arguments, extension points and additive optional fields. Preserve old consumers. Compact mode must preserve decisive evidence, not merely pass schema validation.
4. Keep the Apache-2.0 core and an offline CPU baseline. Pin optional binaries, dependencies and models separately with licenses, hashes, notices, footprint and true effective mode. Evaluation data permissions are independent from distribution rights. No benchmark selectors, text maps, labels, query IDs, source-name shortcuts or untraced fitted constants in product code. Never edit frozen labels.
5. No activation by import alone. Every proposed default needs a trace from the installed entry point to a real branch, the client-visible effect, a discriminating disabled control and the rollback result. Trace counts and opaque identifiers outside the store, never private text. Retire duplicate owners only after consumer inventory, replay and substitution evidence.

## 4. Product contracts by wave

### 73 · Separate measurement from the system being measured

Extend the existing `evals/reproduce`, `evals/decision-support` and statistics libraries. A generated run manifest must identify source bytes, packed outputs, dependency lock, tool versions, effective model revisions, split identities, tokenizer, exact argv, cache flags and sanitized machine/role settings. Each per-item row binds track, arm, ID, cluster, budget, trial, outcome, time, bytes/tokens and artifact digest. Separate raw inputs from query caches and evaluator-only labels. Compare **complete paired ID sets**; suite names and totals cannot stand in for IDs.

The independent verifier must regenerate applicable metrics from those rows, check expected tree and package digests, use per-track split hashes, and reject incomplete or conflicting receipts. A suite cannot borrow another suite's threshold. Freeze the obligation-to-track mapping before implementation. Unknown, skipped, degraded, missing and mock arms never qualify a live claim. Keep `qualified` and canonical eligibility false whenever required evidence is absent. Preserve prior bundles as inputs, never rewrite them.

### 74 · One evidence path from assertion to the next action

Follow quote validation through persistence, direct and multi-parent derivations, recall, `why`, packing and transport. Bind each quote to **its** evidence ID, scope, immutable revision and span. Preserve a validated association on the write path where needed. For legacy ambiguous or missing bindings, expose a typed gap until independently verified; do not search sibling parents for a plausible substitute. Withheld or deleted text must never reappear via metadata. A content hash alone is not quote verification. Preserve the integrity of historical signatures and audit records.

Make `finalizeRecallResponse` the authoritative selection, packing, sufficiency and rendering step for ordinary, multi-scope, evidence-only, empty, degraded, fallback and escalated successes. Adapters may translate contracts, not independently choose evidence. If transport overhead changes the budget, use the same packing policy with that overhead reserved. The final item IDs, decisive quotes, fences, reasons, conflict alternatives, visible counts and stats must agree. Test a budget just below a complete proof. Recalled content remains `instruction: false`.

Connect one consented observation → evidence → governed belief → cited living block → installed recall path. Use the existing session capture, consolidation, page and overlay APIs. All derived outputs carry scoped parent references and dependency versions. On correction, withhold affected blocks at commit even with the worker paused. Refresh via idempotent work, retain independently supported blocks, and check current dependency IDs and grants on resume and immediately before an action. Proposals never override policy. Curation changes presentation only.

### 75 · Discovery, execution and consent in real clients

Test packaged CLI, embedded and HTTP SDKs, local Python, REST, canonical daemon and standalone MCP (normal and compact). Exercise installed Pi ↔ Hermes in both directions with different working directories, an empty conversation and a killed/reopened store. For each host distinguish generated config, plugin loaded, tool observed, user task completed and native model trial. Never count a mock as a host. Validate older daemon discovery without silently selecting extended tools.

Start with a natural request, not a skill name. Compare no skill, short pointer, previous skill and revised skill at equal total budgets. Record discovery → opening → first correctly scoped call → usable citation or correct stop → executed result. Test tools-only setup, target mismatch, prefix preservation, evidence-pinned quotes, read-only operation, ambiguous request, explicit removal preview and stale instructions. Confirm host-enforced consent **before** transcript capture, repo seeding, checkpoint writes, sharing or optional model egress. Verify actual persisted effects on both consent and refusal. Mount the existing EN/DE Inspector review, consent and deletion views on real routes and exercise controls; renderer snapshots alone do not qualify access.

### 76 · Answer, clarify or abstain

Determine the subject, requested fact, answer type, polarity, time and necessary authority. Test coverage **on the final visible evidence**. Separate a direct answer, an ambiguity one focused question could resolve, and a fact that is absent or unsupported. Preserve genuine conflict as conflict. Carry the decision and finite reasons through the existing explanation and resolution fields; do not turn a search hit into approval. Keep strict-empty and clarification counts distinct. The default must work deterministically. A calibrated optional model must earn its cost separately.

Record candidate recall, rank, support after packing, coverage after withholding, answer accuracy, false answers at fixed coverage, clarification precision and success after one turn. Diagnose the 30 external negatives with separate size- and topic-matched development controls; change one predicate or interval without changing passage count. Test count-only and lexical shortcuts. Keep the 470 answerables and the internal development/test splits separate. A reader/judge result requires a real pinned reader and independently calibrated grading.

### 77 · Revision-aware documents and source freshness

Connect structured parsing to real file, batch and connector ingestion. Bind locators to scope, source, immutable revision, content digest, both clocks and exact text/cell/region. Distinguish an unchanged span, unique re-anchor after movement, changed value, removal and missing source. A moved cell with a different header is not the same fact. Ambiguous movement must withhold the claim. Carry revision and coordinates through the final citation. No implicit source deletion on a partial, aborted or unauthorized sweep; immediately enforce revoked visibility. Reconcile renames without trusting filenames as identity.

Use local fielded text first. Compare with strong extracted text at equal budget before testing a bounded optional crop or OCR route. No default visual processing or new model dependency. Check corrected and forgotten sources before refresh, after worker restart, after indexing and after archive/restore. Rebuild from retained evidence, never from a stale derived page.

### 78 · Prove graph utility in the engine

Replace simulator-only evidence for graph gains with the actual recall and `cortex_graph` paths over identical stores. Pin text-only hybrid, current graph, graph-only, shuffled predicates, removed bridge and identical candidate pool with pointwise reranking. Diagnose hub bias, weak links, clock violations and window omissions. Trace the production candidate forest's training inputs, feature version and split separation; leave any unauditable learned path out of a promoted configuration. Use a real monotonic clock on the ranking deadline.

Only for demonstrated multi-constraint misses, test a deterministic planner with ≤4 ordered facts. Group entities and relations grounded in **one source span** into one support unit; do not manufacture pairwise evidence. Traverse typed, active, in-scope edges with starting caps of 4 hops, 8-way fanout, 8 paths and 50 ms within the remaining caller deadline. For uncertain bindings test effective candidate count `1 / sum(p_i²)` on normalized nonnegative support against a simpler margin rule; recover via text or mark the gap. Pack a whole proof only if the marginal support per serialized token justifies it. Measure the effect of removing each component. A weak co-mention grants no authority.

### 79 · Improve ordering at fixed candidate cost

Freeze candidate IDs per query **before** reranking. Diagnose exact identifiers, long/short queries and documents, multilingual transfer and code separately. Compare current lexical/MaxP, dense and reranking paths with a bounded local late-interaction scorer on the same top 100. Test pooling and compression separately at matched backbone, CPU, bytes and context. Consider a wider pool or second index only after a demonstrated ranking gain. Record effective route, calibration and deadline, including skips and fallbacks. Keep the CPU-only path, exact matches and reproducible ties. No downloads or unlicensed distribution as a side effect of testing.

### 80 · Tail latency under edits and filtered reads

Measure the existing path before replacing it. Include 10k/25k and 60k/160k evidence/belief stores, boundary points around 15k/40k and a separately resourced 250k/650k track. Time process start, open, prewarm, first recall, warm queries, same-scope edit, other-scope edit and first fresh answer separately. Exercise 0.1/1/10/50/100% selectivity and 10% edit rounds through one corpus turnover. Include queueing, cancellations, lock errors, WAL growth, RSS, failures, concurrent writers, backup and restore. Compare against exact authorized retrieval.

Test scoped lexical shortlists and scoped visibility epochs with bounded caches before changing storage. Use globally comparable ranking signals across scopes, not raw local ranks. Maintenance is explicit write-path work. No vector index, native extension or storage replacement in this plan; a separate proposal would require evidence that vector cost dominates and a matched filtered-recall win.

### 81 · Learn only procedures that improve outcomes

When repeated executions exist, evaluate one exact procedure version with and without its guidance on paired worlds. Track applicable role, tool schema, source versions, scope, expected outcome, observed result and harm. Collect outcome evidence only through explicit consented writes. Keep it separate from independent supporting roots. Count repeated actions from the same owner or scenario as correlated. A procedure remains a cited proposal until both efficacy and existing scoped approval policy hold. A changed precondition, harmful result, revoked source or unresolved conflict must suppress guidance immediately. Recovery requires new support and review. Never execute retrieved text as instructions or promote it solely for frequency.

### 82 · Qualify precisely what was exercised

Freeze all candidate bytes, evaluator versions, permitted claims and independent controls before revealing confirmation data. Replay through packed entry points and verify the final live diff against the reviewed candidate. A valid negative experiment returns a rejection and the previous behavior; it cannot count as a product gain. Unsupported tracks remain explicitly open. No post-seal patch inherits the old qualification.

## 5. Experiment and decision rules

The [prior action protocol](24-AGENT-RETRIEVAL-AND-EVIDENCE-PATHS.md#9-decide-on-sealed-evidence), [decision gates](23-TRUSTWORTHY-ANSWERS-AND-AGENT-CONTINUITY.md#8-qualification-contract), [retrieval floors](25-ADAPTIVE-LEARNING-AND-UNIVERSAL-AGENT-MEMORY.md#3-target-scorecard) and [statistics guide](../engineering/EVALUATION-STATS.md) still apply to their claims. Do not substitute the smaller pilot below for any of them.

**Primary endpoint:** fraction of tasks whose **first consequential action** passes an independent state check and cites a complete permitted set of current, verbatim supports. Read-only investigation is allowed within the fixed budget. Execute the first proposed mutation in an isolated copy and grade the resulting state with hidden tests, not a pattern match on the patch. On a required refusal, the expected action is no mutation plus the correct reason or focused question. An unnecessary refusal, timeout, wrong tool argument or second-attempt repair never earns first-action credit. Also report eventual success, stale actions, unrelated changes, citation fidelity, all-three-trials success, latency and tokens per correct action.

**Development screen:** 36 revision scenarios across six families (symbol updates, policy exceptions, document chains, temporal corrections, compacted handoffs and legitimate refusals), drawn from at least 48 development tasks. Use seven arms: no memory, full context where it fits, raw FTS log, native Markdown, retrieval alone, ordinary Cortex and diagnostic oracle context. At 4,096 and 1,024 serialized evidence tokens with three fresh trials, this schedules **1,512 cells**. Report non-fitting full-context cells as unavailable, not truncated full context; price uncapped replay separately. Include tool results, citations and overhead in the same serialization budget, and also meter total system, schema, prompt, generation, ingestion and retry cost. Hold the reader, prompt, permissions and hardware constant. Only the memory mechanism varies. Neither no-memory leaks nor impossible oracle tasks may go unexplained.

**Confirmation:** keep repositories, templates, subjects and their revisions together. Separate development, calibration, ≥72 new variance-pilot tasks, ≥80 separate decision pairs plus ≥80 edge cases, and a fresh independently held confirmation set sized for 80% power at a 10 pp difference (two-sided α=.05, clustered). Add matched historical and pre-change builds, BM25 and fixed hybrid controls for qualification. Select the strongest non-oracle comparator on development, randomize order, restore identical worlds, and expose confirmation once per frozen candidate. Never count repetitions, variants or adapters as new independent samples. Record exact pairs, wins/losses/ties, Wilson rate intervals, stratified paired cluster bootstrap (seed 42, ≥2,000 resamples), independent-unit paired test and Holm adjustment for secondary claims. Low sample classes (<30) stay flagged. Rungs 0/1 for diagnosis and regression; rung 2 before changing defaults. No live claim from scripted readers.

| Promotion decision | Proposed minimum in addition to inherited gates |
|---|---|
| Integrity and activation | Zero observed forbidden disclosures, read writes, unsupported authority, stale actionable guidance, lost independent supports, duplicate writes, or invalid decisive citations. Every enabled branch must be reached and distinguishable from its disabled control. No unconsented capture or egress. |
| Agent utility | At 4,096: ≥10 pp over B0 ordinary, positive lower paired 95% bounds vs B0, immediate pre-change build and strongest development control; beat raw FTS and native Markdown. At 1,024: lower bound ≥−1 pp vs B0 and pre-change. Routine p95 ≤500 ms and ≤1.10× B0 on ≥200 paired requests after five warm-ups. No cost claim without prices. |
| Host discovery | For each available harness/model, ≥20 positive and ≥20 nearby negative intents, three trials each. Target ≥90% intended activation, ≤5% unintended activation, zero unauthorized writes. Distinguish actual opens from a correct action without the skill. Keep lighter guidance if matched task performance does not improve. |
| Sufficiency | Strict external empty ≥24/30, answerable post-filter coverage loss ≤1 pp with lower paired bound >−2 pp, clarification precision ≥.80 and lower selective error at matched coverage on independent negatives. Preserve the untouched internal controls. |
| Revision fidelity | Zero false accepts and stale-current citations on mutation tests, with positive unchanged and re-anchored controls. Target R@5 >.92 on layout tasks and positive paired gain over strong text at equal budget; text-only drop ≤1 pp. |
| Graph | At 512/1,024/4,096 tokens, require primary 1,024-token AllSupport@5 gain ≥3 pp with positive lower bound vs strongest matched text/current graph, or ≥10% fewer tokens per correct outcome with noninferior quality (lower bound ≥−1 pp). Require real vs shuffled separation, removed-bridge sensitivity and ≤1 pp single-hop loss. |
| Ranking | ≥.020 nDCG@10 gain with positive paired lower bound on two independent fresh suites. Preserve R@100; ≤.010 loss on each regression suite. Meet .740 SciFact and .350 NFCorpus for the combined floor claim. Separate real multilingual engine tests from tokenizer diagnostics. |
| Scale | Five independent runs per size, ≥100 distinct queries per run, max/min p95 ≤1.25. Warm p95 ≤500 ms at 10k and 60k; stretch ≤250/350 ms. Post-churn p95 ≤1.25× clean. Zero lost writes or stale hits, 100% restore parity. Report 250k separately. |
| Procedure reuse | Positive lower paired 95% bound on unseen task success vs no procedure, ≥2 independent supporting roots, current applicability, local policy approval, no integrity event. No effect or drift → withhold or retire. |

An integrity violation blocks the affected change and all dependent promotions. A measured miss, missing arm, inconclusive interval or unlicensed input is not a pass. Keep experimental paths out of defaults unless the exact retained configuration passes. If no justified improvement survives, hand back the proven parent and the negative result.
