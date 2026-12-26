# 25 — Adaptive learning, complete evidence and universal agent memory

**Proposed · 25 December 2026 · baseline product: Cortex 2.2.0 (`a0f4b523` B0; verified Waves 56–62 local snapshot B1).**
[Execution plan](../../plans/2026-12-25-adaptive-agent-memory.md) · [Graph](../../plans/2026-12-25-adaptive-agent-memory.graph.json) · [Prior retrieval contract](24-AGENT-RETRIEVAL-AND-EVIDENCE-PATHS.md)

## 1. Mission and product test

**Make Cortex the most capable, token-efficient, trustworthy and accessible Apache-2.0 memory, RAG and knowledge-graph system for AI agents — from one offline laptop to a self-hosted team.**

An agent working across sessions, compactions and tools must be able to:

1. **Adopt effortlessly:** install or connect in under 60 seconds on Node, Bun or Python with one consistent store, canonical eight-tool MCP surface, compact tool schemas and zero mandatory cloud or API keys.
2. **Learn automatically without losing provenance:** capture scoped turns idempotently, consolidate observations and preferences, compile living knowledge pages and reusable procedures, and propagate corrections immediately.
3. **Retrieve complete evidence efficiently:** select the lightest retrieval path that satisfies the query — exact lexical, structure-aware, multilingual, temporal or bounded graph path — while enforcing strict serialized token budgets and honest abstention.
4. **Scale predictably and serve everyone:** maintain responsive tail latency at 10k–60k+ records on modest self-hosted hardware, offer plain-language accessible inspection and correction, and ship complete Apache-2.0 attribution with cleanly separated optional model and dataset terms.

## 2. Measurement integrity and reference baselines (Wave 63)

Every claim must distinguish three frozen references on the same machine:

- **B0:** unmodified `v2.2.0` (`a0f4b523`).
- **B1:** verified local Waves 56–62 snapshot before Wave 63 changes.
- **Candidate:** cumulative reviewed Waves 63–72 build.

Normative qualification rules:

1. **Generated receipts only:** every qualification bundle is generated directly from raw per-item result artifacts with SHA-256 links, exact `argv`, cache flags, model revisions, split/dataset hashes, per-query IDs and computed package/tree digests.
2. **Mechanical threshold verification:** the offline verifier recomputes metric floors, paired confidence bounds and post-seal byte drift; any edit after qualification invalidates the seal.
3. **Zero privileged task metadata:** real-agent evaluation supplies raw repository state and query text only, under identical serialized token budgets (`4,096` primary, `1,024` secondary), grading emitted first actions, verbatim citations and hidden unit tests. Scripted deterministic suites remain regression smoke tests only.
4. **Honest denominators:** pass, skip, fail and unmeasured tracks remain separate; mock or degraded runs never satisfy live-model claims; missing pricing remains `unmeasured`.
5. **Single recall finalizer:** all recall responses pass through one authoritative `finalizeRecallResponse` stage owning belief inclusion, atomic token budgeting, sufficiency evaluation, conflict surfacing, `fencedContext` rendering and stats — eliminating any post-pack divergence.

## 3. Target scorecard

All rows below are engineering targets until measured on sealed bytes with independent review.

| Area | Primary measure | Floor | Stretch |
|---|---|---:|---:|
| **MCP & activation (W64)** | Standalone `tools/list` payload (8 canonical tools) | `<= 60 KB` | `<= 30 KB` |
| **MCP & activation (W64)** | Fresh-install to first fenced recall (Node/Python, offline-capable) | `<= 60 s` | `<= 30 s` |
| **MCP & activation (W64)** | Daemon default `/mcp` canonical 8-tool parity + principal binding | `100%` | `100%` |
| **Persistent learning (W65)** | Duplicate capture on replay / stale guidance after correction | `0 / 0` | `0 / 0` |
| **Persistent learning (W65)** | Evidence-backed learned observations & reversible curation | `100%` | `100%` |
| **Adaptive retrieval (W66)** | Tier A all-seven / 5-core (zero-key CPU) | `>= 83.0` | `>= 85.0` |
| **Adaptive retrieval (W66)** | Tier B / Tier C local ONNX all-seven (strict `A < B < C`, no non-language regression) | `>= 85.0 / >= 89.0` | `>= 87.0 / >= 92.0` |
| **External BEIR (W66)** | Full SciFact (300q) / Full NFCorpus (323q) + unseen 3rd BEIR floor | `>= 0.740 / >= 0.350` | `>= 0.770 / >= 0.380` |
| **Long-horizon memory (W66/68)** | Full LongMemEval-S `SessionRecall@5` / `ALL-gold@5` / multi-session `ALL@5` | `>= 0.960 / >= 0.930 / >= 0.880` | `>= 0.975 / >= 0.950 / >= 0.920` |
| **Multilingual (W66)** | 10-language + code-switch suite: macro gain vs hash baseline & worst-language floor | `+0.05 / >= -0.02` | `+0.10 / >= 0.00` |
| **Graph reasoning (W67)** | Hidden-bridge `AllSupport@5` / 4-hop `AllSupport@5` / graph-on vs graph-off | `>= 30/40 / >= 11/16 / CI > 0` | `>= 34/40 / >= 13/16 / +10 pp` |
| **Code graph (W67)** | `DEFINES`/`IMPORTS` precision & resolved `CALLS` precision + movement-stable IDs | `>= 0.98 / >= 0.95` | `>= 0.99 / >= 0.98` |
| **Grounded answers (W68)** | Untouched default G3 (`>= 60/63, 0/13, 0/19, 0` leaks) + ambiguity clarification + citation completeness `>= 95%` | `PASS` | `62/63, 0/19` |
| **Document structure (W69)** | Verified PDF `table_cell` + `(page, row, col, bbox)` locators & reading-order fielded retrieval | `100% verified` | `> 0.92 R@5` |
| **Scale & freshness (W70)** | 10k warm recall p95 (`n >= 100`, 5-run spread `<= 1.25`) / 60k p95 / backup-restore parity | `<= 500 ms / <= 500 ms / 100%` | `<= 250 ms / <= 350 ms / 100%` |
| **Apache-2.0 & access (W71)** | Third-party license/NOTICE audit, `models.lock`, offline 0-egress, accessible EN/DE review/consent | `100% pass` | `WCAG 2.2 AA` |

## 4. Architectural waves (63–72)

- **Wave 63 — Measurement integrity:** raw-artifact bundle generator, mechanical threshold & drift verifier, split-audited abstention, zero-oracle real-agent 6-family harness, decision-cost integrity triage, LongMemEval fixed-reader QA harness, multi-corpus BEIR transfer protocol, and single `finalizeRecallResponse` seam.
- **Wave 64 — Agent-first activation & compact MCP:** single canonical target resolver, per-tool `$defs` pruning (`<= 60 KB` / `<= 30 KB`), single-copy response compaction with all-in token budgeting, daemon 8-tool default parity + API-key principal binding, `cortex doctor --disposable --json` (including cross-platform service fixes), local zero-daemon-ceremony Python client, and real-process multi-harness continuity E2E.
- **Wave 65 — Persistent learning lifecycle:** model-free-first L0–L6 memory lifecycle (idempotent session capture, deterministic reinforcement/contradiction consolidation with optional quote-verified model refinement, delta-refreshed living knowledge pages & procedures, presentation feedback & reversible curation overlays, versioned portable archive with dry-run & `--apply`).
- **Wave 66 — Adaptive & multilingual retrieval:** query-adaptive cheap-first router + calibrated A+C fusion (protecting exact lexical/multi-hop performance while activating dense/rerank where semantic or cross-script lift pays), structure-aware MaxP & fielded BM25+, multi-script Unicode/CJK/Arabic/Indic tokenizer, complementary multi-session/temporal coverage, and 10+ language evaluation.
- **Wave 67 — Knowledge graph & code intelligence:** case-insensitive rare-entity anchor discovery, bounded `CLOSE` local closure and `MEET` bidirectional bottleneck paths with interior-hop protection, movement-stable qualified code-graph symbols & scoped call resolution, and graph-on/graph-off/shuffled-edge counterfactual ablation.
- **Wave 68 — Grounded answers & abstention:** compact citation-complete evidence packets, explicit conflict surfacing, missing-fact counting/temporal guards, ambiguity clarification, and optional quote-entailed synthesis verification.
- **Wave 69 — Document & optional media intelligence:** deterministic PDF reading order, heading hierarchy, table-cell `(page, row, col, bbox)` locators, figure/chart attribution, fielded structural search, and strictly optional progressive visual/media interfaces.
- **Wave 70 — Performance, Tier D & source freshness:** high-scale SQLite query-plan & shortlist optimization (`10k <= 500 ms` floor / `<= 250 ms` stretch, `60k <= 500 ms`), bounded `429/503` backpressure, open-weight graph-only Tier D ablation gates, signed source-sync receipts, rename-safe reconciliation and fail-closed freshness markers.
- **Wave 71 — Universal access & Apache-2.0 distribution:** automated third-party notice/license audit, `models.lock` provenance manifest, cross-platform local launcher packaging, and plain-language accessible EN/DE subject-review & consent UX in Inspector.
- **Wave 72 — Independent qualification & integration:** frozen clean-commit qualification across all tracks, independent methodology and integrity reviews, sole-writer integration, and full workspace gates.

## 5. Invariants

Every wave preserves `OB-01..OB-17`, zero writes during reads, strictly eight canonical MCP tools with zero `packages/cli` imports in `packages/mcp`, zero new `CORTEX_*` environment variables unless explicitly approved, zero edits to frozen benchmark labels, and complete offline Apache-2.0 functionality without mandatory accounts, telemetry or external models.
