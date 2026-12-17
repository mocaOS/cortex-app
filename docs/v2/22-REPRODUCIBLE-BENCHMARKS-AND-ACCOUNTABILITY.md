# 22 — Reproducible Benchmarks, Verifiable Accountability & Self-Hosting Proof (Waves 45–49)

**Status:** normative for every requirement marked *MUST*; frozen prior to candidate execution.
**Contract ID:** `cortex/credibility@1` · **Depends on:** [`03-RETRIEVAL-AND-GRAPH-ENGINE.md`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md), [`04-MCP-AND-PROTOCOL-CONTRACT.md`](./04-MCP-AND-PROTOCOL-CONTRACT.md), [`05-SWARM-ACCOUNTABILITY-AND-SECURITY.md`](./05-SWARM-ACCOUNTABILITY-AND-SECURITY.md), [`07-MIGRATION-V1-TO-V2.md`](./07-MIGRATION-V1-TO-V2.md), [`08-ROADMAP-AND-BENCHMARKS.md`](./08-ROADMAP-AND-BENCHMARKS.md), [`12-BENCHMARKS-AND-CONVERGENCE.md`](./12-BENCHMARKS-AND-CONVERGENCE.md), [`14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`](./14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md), [`21-PERFORMANCE-AND-OPERATIONS.md`](./21-PERFORMANCE-AND-OPERATIONS.md).
**Hard invariant:** **Zero new `CORTEX_*` environment variables** (`arch.env_budget` remains strictly at `24/24`). **Zero dataset-, suite- or query-id-gated ranking heuristics (`NORC-7`).**

---

## 0. Objective

Move Cortex v2 from internal benchmark claims to independently reproducible public evidence across five pillars:

1. **Wave 45 — Reproducibility & Benchmark Credibility:** frozen dataset registry, machine-verifiable run manifests, paired statistical reporting (bootstrap CIs, Wilson intervals, sign tests, cluster-aware resampling, wins/losses/ties), one-command reproduction CLI, and matched-snapshot resolution of the Dec 11 (`93.86`) vs Dec 17 (`93.29`) ladder divergence.
2. **Wave 46 — Self-Hosting Excellence & Immediate Fixes:** GitHub Issue #6 (`OnnxLocalReranker` real pair scoring + honest fallback/degraded reporting), Hermes fourth Vision light + list-typed `plugin.yaml` capabilities, unified `GET /v1/jobs` and `GET /v1/jobs/:id`, migration & community-summary diagnostics, bounded serve-start warm-up (`--warmup`), and a reusable 10k / 60k / 250k synthetic self-hosting benchmark laboratory.
3. **Wave 47 — Verifiable Trust & Accountability:** full tamper-detection matrix (including belief integrity signing/verification), explicitly scoped incremental verification design, strengthened offline deletion certificates, verbatim quote coverage & citation conformance reporting, and calibrated abstention risk-coverage curves over held-out hard negatives.
4. **Wave 48 — Full External Benchmark Campaign:** full-protocol external adapters separated cleanly from Cortex-authored suites — starting with Priority 1 (full BEIR SciFact 300/5,183, full LongMemEval-S 500, full MultiHop-RAG 2,556, full BRIGHT 12 datasets / 1,384 queries, ALCE citations) and complete registry + adapters for BEIR-18/public-14, MTEB retrieval, CRAG, RGB, RAGBench/TRACe, TREC 2024 RAG, KILT, STaRK, GraphRAG-Bench, LongMemEval-M, LoCoMo, TimeQA, MQuAKE, PoisonedRAG, BIPIA, and ClashEval.
5. **Wave 49 — Public Benchmark Center & Independent Reproduction:** `/benchmarks` documentation hub with downloadable machine-readable receipts, a prominent Known Limitations ledger, automated README/docs/skills parity, and an independent third-party reproduction package & submission workflow.

---

## 1. Non-Negotiable Reporting & Statistical Contract (`Wave 45`)

### 1.1 Run Manifest (`cortex/benchmark-manifest@1`)

Every published benchmark run MUST emit a public-safe JSON manifest recording:

- `schema`: `"cortex/benchmark-manifest@1"`
- `gitCommit`, `gitDirty`, `cortexVersion`
- `executedAt` (actual UTC ISO-8601 timestamp; never a placeholder date)
- `profile`: `"smoke" | "reproduce" | "external" | "production"`
- `status`: `"complete" | "partial" | "degraded" | "failed"`
- `canonicalEligible`: boolean (`false` if `gitDirty`, `providerErrors > 0`, any suite missing/fallback, or any degraded model role)
- `datasets[]`: `{ id, origin: "external" | "cortex_authored", upstreamRef, license, accessStatus, contentSha256, splitHash, splitRule, nDocuments, nQueries }`
- `models`: `{ embedder, embedderDim, reranker, ingestModel, decomposerModel, readerModel, judgeModel }` (model IDs/revisions only — NEVER URLs, hosts, IPs, or secrets)
- `flags`: full explicit map of retrieval/ablation flags (e.g. `queryPrefix`, `rerankPrefix`, `noDecomposer`, `cacheOff`, `ablation`)
- `environment`: `{ runtime, os, arch, cpuCount, totalMemoryMb }`
- `seeds`: `{ bootstrapSeed, samplingSeed, resamples }`
- `accounting`: `{ wallMs, ingestMs, enrichMs, queryMs, embedTexts, rerankCalls, llmCalls, inputTokens, outputTokens, providerErrors, skippedCases, failedCases }`

### 1.2 Statistical Rules

- Binary pass/abstention/citation rates MUST report `(passed, n)` and exact **Wilson 95% confidence intervals**.
- Continuous per-query retrieval metrics MUST report `n`, mean, and seeded **bootstrap 95% CIs** (`seed = 42`, `resamples >= 2000`).
- Cross-version and cross-tier comparisons MUST pair on exact `(suite, queryId)`, reporting `wins`, `losses`, `ties`, `meanDelta`, exact two-sided `signTestP`, and paired bootstrap 95% CI. Mismatched query sets MUST fail loudly.
- Multi-turn/conversation benchmarks (e.g. LoCoMo) MUST support **cluster-aware bootstrap** resampling by conversation/document cluster.
- Samples with `n < 30` MUST carry `lowSampleWarning: true`.
- Headline tables MUST separate **External** suites from **Cortex-authored** suites in distinct tables or sections, and MUST include every registered suite — never omitting losses or ties.

### 1.3 December Ladder Reconciliation Protocol (`Wave 45D`)

Before any ranking constant changes, compare `2f7e6bd` (Dec 11, 5-core `93.86`) vs `d2bcf9f` / `main` (Dec 17, 5-core `93.29`) using:
1. Exact paired per-query analysis across the archived `w40-bench/standard-queries.json` and `cortex-path-c-w44/tier-ladder-cold/queries.json` dumps (per suite, wins/losses/ties, bootstrap CI, sign test).
2. Same-snapshot cross-code execution on identical SQLite snapshots (testing compatibility explicitly) plus targeted ablations (`--no-decomposer`, `abstentionGate`, cross-lingual ranking trace).
3. Published verdict distinguishing ingestion/graph drift vs query-time regression vs noise.

---

## 2. Self-Hosting & Product Fixes Contract (`Wave 46`)

### 2.1 GitHub Issue #6 — `OnnxLocalReranker` Real Pair Scoring & Honest Fallback

- `OnnxLocalReranker.scoreDocuments()` MUST encode `(query, document)` pairs via `pipe.tokenizer(queries, { text_pair: documents, padding: true, truncation: true, max_length })` and invoke `pipe.model(inputs)` directly, reading `logits.dims = [rows, numLabels]`:
  - `numLabels === 1`: `sigmoid(logit)`
  - `numLabels === 2`: softmax `P(class 1)`
  - bounded batch size (e.g. `16`) and `max_length` (e.g. `512` for BERT / `4096` for ModernBERT or preset-configured) to bound CPU RAM.
- `OnnxLocalReranker` MUST track honest runtime state (`degraded: boolean`, `degradedReason?: string`, `effectiveMode: "onnx" | "cpu"`):
  - When falling back to `CpuCrossFeatureReranker`, log a one-time `console.warn` naming the real error, mark `degraded = true`, and switch `effectiveMode` to `"cpu"`.
  - Distinguish missing optional package (`MODULE_NOT_FOUND` / cannot find `@huggingface/transformers`) from runtime scoring errors in error messages.
- `CortexEngine` MUST inspect effective reranker mode (`reranker.effectiveMode ?? reranker.mode`) so degraded CPU fallback scores NEVER enter neural-calibrated fusion/abstention/pin-floor branches!
- `/health` (`buildReranker` + `capabilities.reranker`) MUST expose `mode: "onnx"` when ONNX is active, `degraded: true` and `degradedReason` when fallen back to CPU.

### 2.2 Hermes Adapter Compatibility

- `format_tier_advice()` MUST parse optional `capabilities.vision` from `/health`, exposing an additive 4th Vision light in `lights` and `lightLine` without altering Tier A–D derivation.
- `packages/adapters/hermes/plugin.yaml` MUST declare `capabilities` as a list of capability IDs matching current Hermes runtime validation (zero `"manifest 'capabilities' must be a list, got dict — ignoring"` warning), and align `plugin-catalog-entry.yaml`, tests, and docs.

### 2.3 Unified Jobs Surface (`GET /v1/jobs` & `GET /v1/jobs/:id`)

- Expose `GET /v1/jobs` (`?kind=&status=&scopeId=&limit=&offset=`) and `GET /v1/jobs/:id` backed by `DaemonJobStore` (`daemon_jobs`) merged with active in-memory progress when available.
- Strictly enforce `requiredRoleForHttp` (`read`) and `callerScopeAllowlist` / `assertAuthAllowsScope` (never reveal existence of another scope's job ID — return `404 not_found`).
- Add CLI (`cortex jobs [list|get]`), TS SDK (`client.jobs()`, `client.job(id)`), Python SDK, OpenAPI 3.1 schemas, and Inspector job history visibility.

### 2.4 Migration & Community Summaries Diagnostics

- Provide a zero-LLM read-only diagnostic (`engine.diagnoseCommunities(scopeId)` + `cortex diagnose communities` + `GET /v1/graph/communities/diagnose`) reporting: v1 import checkpoint state, imported vs worker summaries, detected community count & size distribution vs `minCommunitySize`, untrusted/ineligible evidence counts, last enrich status, and actionable next command (e.g. `POST /v1/enrich { mode: "communities" }`).
- Support explicit v1 checkpoint inspection and `--reset-phase` / `--force-reimport` safely without violating `OB-02` or `OB-09`.

### 2.5 Cold-Start Warm-Up & Scale Lab

- Add `engine.prewarmScope(scopeId, opts)` and `cortex serve --warmup` (opt-in flag, zero new `CORTEX_*` env vars) with bounded scope/memory budgets, non-blocking `/health` (`<= 10 ms` p95), and readiness telemetry (`warmup: { state, scopesWarmed, elapsedMs }`).
- Build `evals/ops-scale-bench` generating reproducible synthetic workloads at `10k`, `60k`, and `250k` evidence records (~25k / 160k / 650k beliefs), measuring cold/warm recall p50/p95 + `stats.phases`, peak RSS, DB/WAL size, `verifyAuditChain` timing, `import-v1` + enrich throughput/ETA error, multi-scope concurrency, crash/restart (`SIGKILL` recovery), and hot `VACUUM INTO` backup/restore via `ops/recovery` (plus exposing `cortex backup` / `cortex restore` CLI commands).

---

## 3. Verifiable Trust & Accountability Contract (`Wave 47`)

- **Belief Integrity Tamper Coverage:** include `integrity` in belief signing/payload verification (with clean backwards-compatible detection for legacy v2 rows vs newly signed rows, documented explicitly) and add negative tamper tests mutating evidence content/hash/signature, belief content/integrity/derivation, partial rows, and audit log links — asserting `verifyAuditChain()` rejects every covered mutation and names the exact violation.
- **Verify Timing & Incremental Design:** add `elapsedMs` and per-phase timing to `VerifyAuditResult`; design and implement explicitly labeled `verifyAuditChain({ mode: "incremental", sinceSeq })` that verifies new audit rows, signatures, and newly written records since a signed checkpoint while clearly returning `coverage: "incremental"` and `fullVerificationRequiredForHistoricalTamper: true` (never masquerading as a full scan).
- **Offline Deletion Certificates:** strengthen `deletion-cert.ts` + offline verifier to bundle and independently verify the tombstone signature, audit entry hash/signature, and key-destruction attestation (and cover belief-only retractions cleanly), with standalone CLI/library negative tamper tests.
- **Citation Conformance:** enforce and measure verbatim quote coverage, `citations_unresolved` cause breakdown (`quote_not_found`, `quote_not_verbatim`, `parent_missing`, `parent_cross_scope`, `parent_retracted`, `parent_mismatch`), `evidence_id`-scoped quote verification, and `quoteDropped / extracted` denominators.
- **Abstention Calibration:** expand `evals/abstention-bench` with dev/test splits, risk-coverage curve export (`thresholdSweep[]`), per-category Wilson CIs across easy OOD, plausible unsupported premise, near-homonym entity, missing bridge, contested, temporal, deleted, cross-scope, and ambiguous probes, plus CLI `cortex calibrate` support.

---

## 4. External Benchmark Campaign Contract (`Wave 48`)

All external benchmarks live under `evals/external-bench` (sharing the `cortex/benchmark-manifest@1` schema and `evals/lib/stats.py` statistical library).

### Priority 1 (First External Publication)
1. **BEIR SciFact (full):** 300 test queries / 5,183 docs, official `ndcg_cut.10` + Recall@10 + MRR@10.
2. **LongMemEval-S (full cleaned):** all 500 questions (470 retrieval + 30 `_abs` abstentions reported separately), official session/turn recall + fixed-reader QA accuracy.
3. **MultiHop-RAG (full):** all 2,556 queries (609 articles; 816 inference, 856 comparison, 583 temporal, 301 null), MAP@K / MRR@K / Hit@K + null rejection + answer accuracy.
4. **BRIGHT (full):** all 12 datasets / 1,384 queries, short-doc setting honoring `excluded_ids`, nDCG@10 macro-averaged.
5. **ALCE:** ASQA / QAMPARI / ELI5 dev sets with citation precision, citation recall, and correctness under a fixed reader model.

### Priority 2 (Complete Registry & Staged Adapters)
BEIR (public-14 + licensed-4 status tracking), MTEB retrieval (pinned version/task list), CRAG (accessible 1,335 public test / 4,409 taxonomy), RGB (4 testbeds), RAGBench/TRACe, TREC 2024 RAG support, KILT, STaRK, GraphRAG-Bench (explicitly pinned variant), LongMemEval-M, LoCoMo (10 conversations, cluster bootstrap, non-commercial notice), TimeQA, MQuAKE (external-memory adaptation labeled), PoisonedRAG, BIPIA, ClashEval. WebQSP / ComplexWebQuestions marked `deferred` until KGQA is a product claim.

### Fair Baseline Arms
Where applicable, external adapters run identical datasets across: `BM25`, `Dense`, `Dense + Rerank`, `Cortex Tier A`, `Cortex Tier B`, `Cortex Tier C`, `Cortex Tier D (graph-only / --no-decomposer)`, `Cortex Tier D (full)`, and `Oracle` (for QA tasks).

---

## 5. Public Benchmark Center & Independent Reproduction (`Wave 49`)

- Add `/benchmarks` documentation pages in `apps/docs/pages/benchmarks/` wired into `zudoku.config.tsx`: Overview, External Benchmarks, Cortex-Authored Evals, Accountability & Deletion, Self-Hosting Performance, Release Comparisons, Known Limitations, Reproduce, and Independent Reproductions.
- Extend `apps/docs/scripts/check-receipt-parity.mjs` to validate `cortex/benchmark-manifest@1` receipts, external vs authored separation, and README / skills / docs parity.
- Ship `evals/reproduce/` — a self-contained reproduction bundle, offline manifest verifier, and independent-submission template (`REPRODUCTION-SUBMISSION.md`).

---

## 6. Execution Plan — 32 `litellm/local-agent` Assignments (`CG-05`)

Validated machine-readable execution graph: `.cortex/runs/w45-49-credibility/graph.json`.

- **Group A (Agents 01–04):** Evaluation foundation (Registry, Manifests, Statistics, Reproduction CLI).
- **Group B (Agents 05–08):** December ladder reconciliation & causal ablations.
- **Group C (Agents 09–12):** Hermes compatibility, Unified Jobs API, Migration/Community diagnostics + Inspector, GitHub Issue #6 `OnnxLocalReranker`.
- **Group D (Agents 13–16):** 10k/60k/250k workload generator, Cold-start warm-up, Ingest/Enrich/Verify telemetry, Multi-scope/Concurrency/Crash/Backup-Restore lab.
- **Group E (Agents 17–20):** Verify tamper & incremental design, Offline deletion certs & crypto-shred, Citation conformance & quote coverage, Abstention calibration & risk-coverage curves.
- **Group F (Agents 21–24):** External adapters — BEIR, BRIGHT/MTEB, LongMemEval/LoCoMo, MultiHop-RAG/TimeQA/MQuAKE.
- **Group G (Agents 25–28):** External adapters — Shared QA harness + CRAG/RGB, ALCE/RAGBench/TREC/KILT, STaRK/GraphRAG-Bench, PoisonedRAG/BIPIA/ClashEval.
- **Group H (Agents 29–32):** `/benchmarks` docs center, README/skills/receipt-parity sync, Independent Methodology & Statistical Review (read-only), Independent Product & Clean-Env Reproduction Review (read-only).
