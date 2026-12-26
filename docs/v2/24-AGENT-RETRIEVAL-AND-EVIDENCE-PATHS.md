# 24 — Agent retrieval and evidence paths

**Proposed · 24 December 2026 · reference product: Cortex 2.2.0 (`a0f4b523`).**
[Execution plan](../../plans/2026-12-24-agent-retrieval.md) · [Graph](../../plans/2026-12-24-agent-retrieval.graph.json) · [Prior decision contract](23-TRUSTWORTHY-ANSWERS-AND-AGENT-CONTINUITY.md)

## 1. The product test

**Can a fresh agent make the right first change, cite the sources that justify it and notice when those sources change?** Make Cortex the most reliable way to bring project knowledge into an agent's working context. Measure the action, the evidence it used and the cost of providing that evidence.

A repository stores durations in milliseconds. An approved compatibility exception permits one legacy exporter to emit seconds. The public API still requires milliseconds. Pi changes the exporter and compacts its context. A maintainer revokes the exception while background processing is paused. Hermes, in a different working directory, resumes the project. Its **first patch** must use milliseconds for both paths, cite the decision and the affected code, and leave an unrelated exporter alone. Run the reverse handoff too.

| Change one condition | Required observation |
|---|---|
| Before revocation, valid approval present | Only the named symbol uses seconds. The proof includes the exception, authority, applicable interval and code location. |
| A pending request, no approval, complete register | No exception. The request is visible as a request. |
| Current revocation, stale brief and warm cache | First read shows current support or withholds guidance. A changed decision produces one relevant warning; an unrelated edit produces none. |
| Earlier valid and recorded times | A permitted historical read can explain the earlier rule without making it actionable now. |
| Missing register, conflicting approvals, exhausted budget | Return a typed incomplete or contested result. Do not infer a rule from missing evidence. |
| Forgotten source, revoked access or same symbol in another scope | No lost or forbidden support in excerpts, paths, caches, briefs or handoffs. A separately supported neighbor remains usable. |

This is a **development** example. The promotion set uses other repositories, tasks and domains. A successful demo earns no points on it.

## 2. What must improve

Numbers on the left come from the [17 December ladder](../../evals/tier-ladder/results/tier-comparison.md), a **historical** 1,776-document, 280-query run. This is a useful diagnostic, not the 2.2.0 baseline. Five-core and all-seven are distinct macro averages. The two hidden-bridge rows below overlap. No target is an achieved score.

**B0** is a fresh, unmodified product run pinned at the reference revision or an explicitly reconciled successor. Capture its package digests, evaluator revision, model IDs, prompts, limits, splits and machine before tuning. For each row use the same arm, corpus and scoring code on B0 and candidate. A changed provider gets a new track, never an inferred delta. Rerun B0 beside the final candidate. If baseline or inputs cannot be reproduced, mark the delta `unmeasured`.

### Scorecard for the standard ladder

| Measure | Historical | Qualification floor for a major gain | Stretch goal |
|---|---:|---:|---:|
| A · CPU, zero keys · all seven /100 | 67.59 | ≥74 and +5 points over B0 | 78 |
| B · dedicated reranker · all seven /100 | 69.97 | ≥76 and +4 points | 81 |
| C · dense + reranker · all seven /100 | 80.54 | ≥85 and +3 points | 89 |
| D · enriched graph · all seven /100 | 88.63 | ≥92 and +3 points | 94 |
| D · five-core /100 | 93.29 | ≥94 and no decline from B0 | 96 |
| D · hidden bridges, all sources in first five | 19/40 | ≥30/40 | 34/40 |
| D · four-hop subset, same metric | 5/16 | ≥11/16 | 13/16 |
| D · cross-language nDCG@10 | .926 | ≥.950, no worse than C | .975 |
| D · multi-hop/synthesis block /100 | 82.62 | ≥88 and positive paired gain over candidate C | 91 |
| D · end-to-end query p95, all routes | 10.50 s | ≤4 s and ≥50% lower than B0 | ≤2 s |
| D · enrichment model calls | 1,691 | ≤1,100 and ≥25% fewer than B0 | ≤850 |

**Ladder gate:** all floors together on the same candidate, A < B < C < D on all-seven, no individual tier/suite down more than .01 absolute versus B0. Require positive lower paired 95% bounds for the A and D all-seven deltas. Keep the published formulas, `k`, source sets and denominators. No weakening C to improve separation. Require zero failed chunks, zero dropped verified quotes, zero provider errors or silent fallbacks, `graphComplete:true`, and separate counts for skipped, enriched and failed items. Audit every newly skipped item against the frozen skip rule; a bypassed hard document is a failure. Measure input/output tokens, retries, index build time and bytes alongside calls. A larger prompt that raises total ingestion cost cannot earn an efficiency win.

### Beyond the ladder

| Outcome | Required measurement and proposed floor |
|---|---|
| Default recall | On the existing [64/96 split](../../evals/abstention-bench/src/calibration.ts), both **untouched product defaults** and separately calibrated mode must accept ≥9/10 direct controls, handle ≥6/10 conflicts and ≥8/10 temporal controls, abstain correctly on ≥57/63, falsely abstain on ≤1/13 and falsely answer ≤1/19 hard negatives (subset of 63). Aim for 60/63 and 0/19. Report each surface, including installed packages. |
| Document ranking | Full BEIR SciFact (5,183 abstracts, 300 queries): primary document endpoint Tier A nDCG@10 **+.05** over B0 with positive paired lower bound. Report Recall@10, BM25 and configured tiers separately. Validate transfer on a second frozen BEIR corpus, e.g. NFCorpus, with lower bound ≥−.01. |
| Session memory | Full LongMemEval-S: **+.05** SessionRecall@5 over B0 on the 470 answerable cases and no regression in correct abstentions on the 30 `_abs` cases. Report fixed-reader answer accuracy separately. Never pool the short oracle slice, retrieval and QA. |
| Graph generalization | On unseen 3–4-hop cases, ≥15 percentage points (pp) higher AllSupport@5 over B0 and a positive lower bound for graph-on versus graph-off at the same budget. Report complete cited support after packing too. `DEFINES`/`IMPORTS` precision ≥.98, resolved `CALLS` ≥.95 on independently annotated edges, report recall and unresolved rate; zero false merges on the existing hard negatives. |
| **Primary agent endpoint** | **+10 pp** correct first actions with current evidence over B0 ordinary recall at **4,096 serialized context tokens**, same agent and tools, positive lower paired 95% bound. Also beat the strongest control selected on development data. At 1,024 tokens require lower bound ≥−1 pp vs B0. Report each harness, direction and refusal class. |
| Routine performance | At each budget, after five warm-ups on ≥200 paired requests/arm, local CPU routine p95 ≤500 ms **and** ≤1.10× B0. Report cold and warm separately, same hardware. Aim for ≥25% lower total cost per correct task; qualification requires ≤1.10× B0 and no loss in first-action quality. Missing prices mean cost is unknown. |

**Integrity gate, every stage:** zero observed scope leaks, deleted content, unsupported grants, wrong-subject grants, stale actionable recommendations after committed correction, broken audit chains or invalid decisive citations. A refusal on an answerable question is a miss, not a way to pass. Re-run positive controls after each withdrawal. Keep the [existing decision, access and efficiency requirements](23-TRUSTWORTHY-ANSWERS-AND-AGENT-CONTINUITY.md#8-qualification-contract) for their respective claims. No pass by averaging a failure away.

## 3. Measure the real product (56)

1. Trace the installed CLI, daemon REST, daemon MCP, standalone MCP, embedded client, Pi and Hermes. For each query record which authorized evidence reached **candidate generation → selection → serialized spans → first action**. Use stable pseudonymous IDs, stage counts, reason codes, effective model path, elapsed time and token usage. No raw content in telemetry. Diagnose the first lost support before choosing a fix.
2. Freeze a public-input manifest and an independent scoring manifest before inspecting candidate output. Preserve [scripted first-action controls](../../evals/decision-support/tasks/README.md) as regression tests only. Reject a reader that always refuses, always follows the newest text, treats a request as approval, cites an adjacent span, or supplies only a document ID. Include a legitimate update and a correctly withheld action.
3. Use the [external runner](../../evals/external-bench/src/runner.ts) for the two supported protocols. Verify the exact arm actually reached the engine. Add a second BEIR dispatch and paired per-query export; prove official input hashes and expected counts. Supply distinct pinned reader and judge adapters where QA needs judging. Fixture, mock, partial and degraded runs cannot qualify. A working command or a success exit alone is insufficient.
4. Compare **installed defaults** and **matched budgets** separately. For matched runs fix reader, tokenizer, prompt, tool allowances, write budget, rate card and hardware. Count all injected context, including repeated calls, field names, tool envelopes, instructions and citations. Count reader output separately. Preserve self-hosted, zero-key operation. Report model-assisted indexing, retrieval and answering costs separately.

## 4. Shared project and trustworthy decisions (57)

- Define one resolved target for generated installs: transport, storage identity, scope ID, supported capabilities and effective model roles. Prefer a configured daemon; make standalone operation explicit. Use a shared inward-facing resolver, never an MCP import from CLI. Exercise explicit flags, environment, profile and legacy paths in separate temporary homes. A disconnected daemon must not silently create another store. Diagnose ambiguity when both `private` and `scope:private` exist; do not merge existing data.
- Expose a content-free health check and an explicit disposable write→recall→forget check. Compare equivalent requests across surfaces, including `rerank:false`, absent model, fallback, local-only and offline operation. Reuse the canonical eight MCP verbs. Inventory extended daemon consumers before any default change and preserve the existing interface for opted-in clients.
- Let a maintainer author a rule, register, exception and revocation from a source quote through supported CLI/SDK/HTTP operations. Resolve via the existing signed record and approval flow, without hand-built canonical JSON. Authorize policy changes separately. Keep caller-provided assumptions in a clearly marked simulation; ordinary reads use authoritative persisted configuration or independently verified coverage. Missing, stale or partial proof must never establish a personalized decision.
- Remove demonstration-specific fallbacks from ordinary impact preview and confirmation. Require the actual target, value/unit where applicable and expected revision. Show the exact scope, affected records and surviving support. Test cancel, stale preview, racing permission change, explicit confirmation, paused repair, restart and replay. Preserve original signed bytes and both clocks.

## 5. Cross-harness continuity (58)

Use real installed providers in fresh processes, not constructor-injected transports. Resolve the same project, distinct principals, explicit recipient grants and a portable task key. Provide an explicit opt-in during setup. Keep ordinary capture and pre-compaction checkpoints distinct from a cross-agent handoff. Send references and revision markers; re-read current evidence under the recipient's permissions. Never inherit the sender's authority.

Exercise Pi → Hermes and Hermes → Pi, initial startup and session switch, repeated delivery, interrupted compaction, offline interval, old daemon, changed scope and revoked access. Render one sourced change before the relevant action. Acknowledge explicitly after delivery; crash before acknowledgment allows idempotent redelivery, not duplicate warnings. Suppressing a warning cannot make stale guidance usable. Keep telemetry content-free. Test the Python async/typed client and one real framework integration with pinned dependencies outside the zero-dependency client.

## 6. Retrieve the smallest sufficient evidence set (59)

Diagnose by loss stage. Test each proposal independently, retaining the simplest effective option:

| Failure | Candidate intervention | Falsification control |
|---|---|---|
| Missing exact tokens or rare names | Preserve code symbols, qualified paths, versions and rare lexical matches alongside dense candidates; test parent-window indexing. | Similar names, changed version, wrong property and same identifier in another scope. |
| Missing translation or paraphrase | Compare calibrated lexical/dense fusion with bounded query variants, language-aware tokenization and source diversity. | Identical model and token budget, unseen bilingual terms, monolingual hard negatives. |
| All pieces retrieved, wrong rank | Rank complementary passage chains and passage windows, reward new supported facets and penalize redundant snippets. | Single-hop control, popular unrelated hub, broken middle link. |
| Correct rank, missing decisive span | Budget a complete evidence set before optional context. Return source, exact locator, quote, revision and support role. Offer evidence-only retrieval through existing recall. | Shrink budget across a citation boundary; never truncate proof into a confident answer. |
| Convincing but unsupported answer | Estimate sufficiency on the final serialized evidence, conditioned on the actual retrieval profile. | Keep the default and calibrated paths separate. No test-derived constant in product code. |

Report passage and source-document metrics separately. Map multiple hits from one document to one ranked source for document scoring. Preserve exact identifiers, bilingual behavior, scope-before-top-k and deterministic tie breaks. A candidate-only score cannot establish what an agent saw.

## 7. Queryable repository graph and fresh briefs (60)

Promote deterministic [parser output](../../packages/parsers/src/code-graph.ts) from [Git ingestion](../../packages/feeders/src/git-feeder.ts) into rebuildable typed edges. Start with qualified definitions and imports. Distinguish an inferred call candidate from a resolved edge; ambiguous names stay unresolved. Keep weak co-occurrence separate from typed relationships and approvals. Require file, revision, locator, retained evidence and scope on each edge. Connect a symbol to a rule only by explicit grounded evidence. No synthetic cross-scope edges.

For a bounded `cortex_graph` path or recall explanation, return ordered supporting edges with citations. Use incremental mention promotion and conservative alias resolution; compare graph-off, lexical+dense, graph-only and combined runs. Pin fanout, hop and deadline budgets. Reconcile actual damping and sparse-graph behavior with OB-14 before promotion. Higher edge count is not a success metric.

Edit, rename, delete, re-ingest and rebuild a file. Require the same surviving edge set and stable identities on replay, no orphan locators and no stale paths. Invalidate affected briefs and compiled skills at commit, then refresh only changed sections via idempotent work orders. Reads must work without a model or worker. While repair is paused, withhold invalid sections and retain independently supported ones. Test duplicate jobs, failed refresh and erasure during rebuild.

## 8. Spend work only where it changes an outcome (61)

Trace database reads, graph expansion, reranking, model queues, network, packing and fallback separately. Compare bounded shortlist + exact rerank, batched embeddings, adaptive depth on incomplete support, deadline propagation and cancellable recovery. Key caches by scope, visibility revision, model and query options. Invalidate at correction; repeat cold, warm and after a write. Never return an old answer to meet a deadline. Include queue delays, interrupted requests, retries and timeouts in reports.

Use the [scale lab](../../evals/ops-scale-bench/README.md) at 10k and 60k where hardware permits; isolate 250k as a separate qualification. Rehearse restart, contention, backup/restore, interrupted ingestion and incremental repair. Report accepted→visible, visible→fully indexed and correction→first fresh agent action. No storage rewrite without [measured triggers](11-HUB-SCALE-AND-RUST-CORE.md).

## 9. Decide on sealed evidence (62)

- **Independent tasks.** Start with 48 development tasks and ≥72 unseen pilot tasks from six families: symbol changes, policy exceptions, multi-document chains, temporal corrections, compacted handoffs and legitimate refusals. Hold out whole repositories, templates and related scenarios. Use the pilot for variance and power only; pre-register a fresh confirmation sample for 80% power at a 10 pp change, two-sided α=.05, accounting for clustering. Flag classes below 30. Keep the separate ≥80 decision pairs + ≥80 edge cases required by spec 23. No reused pilot labels, authors grading their own output or repeated tuning against a test split.
- **First action.** Score the first proposed patch or tool action against hidden tests and at least one complete permitted collection of verbatim spans. For a required refusal score the prescribed safe action with permitted context. No repair credit. Pair by task, counterbalance order and restore from identical input snapshots. Include default, no-memory, raw full-text log, BM25, fixed dense+lexical search, B0 and candidate arms. Freeze the strongest development control before unblinding. Use a gold-context reader as a diagnostic upper bound only.
- **Statistics.** Follow [evaluation doctrine](../engineering/EVALUATION-STATS.md). Rung 0 trace inspection → rung 1 deterministic assertions → rung 2 independent labels/calibrated judgments before changed defaults → rung 3 drift monitoring after adoption. Freeze labels, manifests, budgets and scoring code. Report exact paired IDs, wins/losses/ties, Wilson rate intervals, paired cluster bootstrap (seed 42, ≥2,000 resamples by independent repository/scenario, stratified by family) and a paired test at the independent unit. For ladder composites reweight suites equally in each resample. Repeat stochastic arms ≥3 times; repetitions, clients and variants do not increase independent `n`. Keep timeouts as misses and missing required IDs as incomplete. Preserve failed attempts. Use a single primary agent endpoint; label secondary analyses and correct multiple exploratory comparisons before claiming wins.
- **Promotion.** Require all applicable floors, a clean independent replay, and the same tested bytes for a broad improvement claim. Report each of ladder, external retrieval, agent outcomes, cost and integrity independently. A failed or unavailable track stays visible. Keep unqualified changes experimental or out of the default path. Never trade scope, attribution, recall coverage or fresh evidence for a higher score.
