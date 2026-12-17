# Reconciliation Receipt — Dec 11 (`2f7e6bd`) vs Dec 17 (`d2bcf9f` / `v2.0.1`)

Schema: `cortex/reconciliation-receipt@1` · scale `standard` · mock `false` · canonical run executed at `2026-12-17T14:38:09.932Z` · bootstrap seed 42, 2000 resamples.

Paired on exact `(suite, queryId)` keys: **1120** matched pairs from 1120 Dec 11 records and 1120 Dec 17 records. Tie epsilon `1e-6`; exact two-sided sign test over non-tied pairs; paired bootstrap 95% CI (seed 42). Verdict rule: `improved` when the bootstrap 95% CI of the mean paired delta is strictly above zero, `regressed` when strictly below zero, otherwise `inconclusive`.

## 1. Canonical Run Declaration

- **Canonical run:** commit `d2bcf9f` / release tag `v2.0.1`, executed `2026-12-17T14:38:09.932Z` (scale `standard`, mock `false`).
- **Historical receipts preserved:** Dec 11 `2f7e6bd` and Dec 12 `9a21ead` remain archived as historical receipts and are **not** canonical.
- **Answer to the power user's question:** Noise at the composite level (all four tiers inconclusive; every 95% CI spans zero), with one causal non-noise change on crosslingual_semantic. Not a leg-separation or abstention trade-off; all four cross-lingual flips are rank-1<->2 swaps with Recall@5 preserved at 100% and no abstentions.
- **Headline paired verdict:** **inconclusive** — Headline (Tier D, all suites): Bootstrap 95% CI spans zero (n=280, mean Δ +0.0010, 95% CI [-0.0109, 0.0129], sign-test p=0.3374, W/L/T 49/39/192).

### Canonical Dec 17 ladder headline (`evals/tier-ladder/results/tier-comparison.json`)

| Tier | Label | 5-core composite | All-suite composite | Δ vs A | Query p50 | Query p95 | Multi-hop block | Forbidden hits | Provider errors |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| **A** | Basic (CPU Rerank, Zero Keys) | 72.71 | 67.59 | 0.00 | 61.2 ms | 387.5 ms | 62.05 | 0 | 0 |
| **B** | Improved (+ Dedicated GPU Reranker) | 75.37 | 69.97 | +2.66 | 878.0 ms | 2348.5 ms | 63.16 | 0 | 0 |
| **C** | Embeddings (+ Dense Neural Vectors + GPU Reranker) | 88.66 | 80.54 | +15.95 | 676.0 ms | 1636.0 ms | 67.22 | 0 | 0 |
| **D** | Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 93.29 | 88.63 | +20.58 | 1726.4 ms | 10501.9 ms | 82.62 | 0 | 0 |

`meta`: executedAt `2026-12-17T14:38:09.932Z`, scale `standard`, mock `false`, schema `cortex-tier-ladder/1`.

## 2. Paired Dec 11 vs Dec 17 Statistics — Tiers A–D Overall

Overall across all matched pairs (all tiers): n=1120, before 0.7694, after 0.7681, mean Δ -0.0013, 95% CI [-0.0057, 0.0033], W/L/T 141/122/857, sign-test p=0.2670 → **inconclusive**.

| Tier | Matched n | Before mean | After mean | Mean Δ | 95% CI | Wins | Losses | Ties | Sign-test p | Verdict |
|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---|
| **A** | 280 | 0.6763 | 0.6773 | +0.0011 | [-0.0009, 0.0038] | 4 | 3 | 273 | 1.000 | **inconclusive** |
| **B** | 280 | 0.7131 | 0.7102 | -0.0029 | [-0.0152, 0.0085] | 45 | 47 | 188 | 0.9170 | **inconclusive** |
| **C** | 280 | 0.8127 | 0.8085 | -0.0042 | [-0.0113, 0.0021] | 43 | 33 | 204 | 0.3019 | **inconclusive** |
| **D** | 280 | 0.8756 | 0.8766 | +0.0010 | [-0.0109, 0.0129] | 49 | 39 | 192 | 0.3374 | **inconclusive** |

All four tiers are `inconclusive` overall: every tier-level 95% bootstrap CI spans zero, so the composite-level Dec 11→17 shift is statistically indistinguishable from noise. Per-suite, four individual cells have CIs excluding zero (B `beir_scifact` regressed, B `longmemeval` improved, D `musique_2wiki` improved, and D `crosslingual_semantic` regressed); the sole movement with an identified causal code regression is the cross-lingual rank inversion in §4.

## 3. External Slices vs Cortex-Authored Suites

- **External slices:** `musique_2wiki`, `beir_scifact`, `longmemeval`.
- **Cortex-authored suites:** `crosslingual_semantic`, `graphrag_governance`, `multihop_hidden_bridge`, `crossdoc_synthesis`.
- External = frozen cache-backed external slices; Cortex-authored = authored cross-lingual, GraphRAG governance and Wave 28 multi-hop/synthesis separation suites.

### 3.1 External slices

**Per-tier paired block summary**

| Tier | Matched n | Before mean | After mean | Mean Δ | 95% CI | Wins | Losses | Ties | Sign-test p | Verdict | Composite before | Composite after | Composite Δ |
|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---|---:|---:|---:|
| **A** | 140 | 0.7530 | 0.7551 | +0.0021 | [-0.0017, 0.0073] | 4 | 3 | 133 | 1.000 | **inconclusive** | 0.7556 | 0.7571 | +0.0015 |
| **B** | 140 | 0.7953 | 0.7847 | -0.0106 | [-0.0261, 0.0047] | 14 | 17 | 109 | 0.7201 | **inconclusive** | 0.7952 | 0.7877 | -0.0075 |
| **C** | 140 | 0.8569 | 0.8534 | -0.0035 | [-0.0113, 0.0030] | 9 | 11 | 120 | 0.8238 | **inconclusive** | 0.8571 | 0.8529 | -0.0042 |
| **D** | 140 | 0.9165 | 0.9225 | +0.0060 | [-0.0096, 0.0224] | 14 | 8 | 118 | 0.2863 | **inconclusive** | 0.9161 | 0.9230 | +0.0069 |

**Per-suite paired breakdown**

| Tier | Suite | Matched n | Before mean | After mean | Mean Δ | 95% CI | Wins | Losses | Ties | Sign-test p | Verdict |
|---|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---|
| **A** | `musique_2wiki` | 40 | 0.7650 | 0.7656 | +0.0005 | [-0.0025, 0.0046] | 1 | 1 | 38 | 1.000 | **inconclusive** |
| **A** | `beir_scifact` | 60 | 0.7373 | 0.7433 | +0.0060 | [0.0000, 0.0179] | 2 | 0 | 58 | 0.5000 | **inconclusive** |
| **A** | `longmemeval` | 40 | 0.7644 | 0.7624 | -0.0020 | [-0.0080, 0.0040] | 1 | 2 | 37 | 1.000 | **inconclusive** |
| **B** | `musique_2wiki` | 40 | 0.7754 | 0.7655 | -0.0099 | [-0.0302, 0.0060] | 5 | 5 | 30 | 1.000 | **inconclusive** |
| **B** | `beir_scifact` | 60 | 0.7957 | 0.7667 | -0.0290 | [-0.0610, -0.0003] | 4 | 11 | 45 | 0.1185 | **regressed** |
| **B** | `longmemeval` | 40 | 0.8144 | 0.8309 | +0.0164 | [0.0023, 0.0356] | 5 | 1 | 34 | 0.2188 | **improved** |
| **C** | `musique_2wiki` | 40 | 0.8180 | 0.8117 | -0.0063 | [-0.0253, 0.0099] | 4 | 8 | 28 | 0.3877 | **inconclusive** |
| **C** | `beir_scifact` | 60 | 0.8561 | 0.8567 | +0.0006 | [-0.0018, 0.0041] | 2 | 2 | 56 | 1.000 | **inconclusive** |
| **C** | `longmemeval` | 40 | 0.8971 | 0.8902 | -0.0069 | [-0.0269, 0.0046] | 3 | 1 | 36 | 0.6250 | **inconclusive** |
| **D** | `musique_2wiki` | 40 | 0.9174 | 0.9389 | +0.0215 | [0.0032, 0.0482] | 8 | 1 | 31 | 0.03906 | **improved** |
| **D** | `beir_scifact` | 60 | 0.9189 | 0.9195 | +0.0007 | [-0.0333, 0.0320] | 5 | 4 | 51 | 1.000 | **inconclusive** |
| **D** | `longmemeval` | 40 | 0.9120 | 0.9106 | -0.0015 | [-0.0106, 0.0084] | 1 | 3 | 36 | 0.6250 | **inconclusive** |

### 3.2 Cortex-authored suites

**Per-tier paired block summary**

| Tier | Matched n | Before mean | After mean | Mean Δ | 95% CI | Wins | Losses | Ties | Sign-test p | Verdict | Composite before | Composite after | Composite Δ |
|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---|---:|---:|---:|
| **A** | 140 | 0.5996 | 0.5996 | 0.0000 | [0.0000, 0.0000] | 0 | 0 | 140 | 1.000 | **inconclusive** | 0.5916 | 0.5916 | 0.0000 |
| **B** | 140 | 0.6309 | 0.6357 | +0.0048 | [-0.0137, 0.0253] | 31 | 30 | 79 | 1.000 | **inconclusive** | 0.6263 | 0.6286 | +0.0023 |
| **C** | 140 | 0.7684 | 0.7635 | -0.0049 | [-0.0168, 0.0055] | 34 | 22 | 84 | 0.1409 | **inconclusive** | 0.7760 | 0.7695 | -0.0065 |
| **D** | 140 | 0.8348 | 0.8307 | -0.0041 | [-0.0230, 0.0141] | 35 | 31 | 74 | 0.7122 | **inconclusive** | 0.8352 | 0.8286 | -0.0066 |

**Per-suite paired breakdown**

| Tier | Suite | Matched n | Before mean | After mean | Mean Δ | 95% CI | Wins | Losses | Ties | Sign-test p | Verdict |
|---|---|---:|---:|---:|---:|---|---:|---:|---:|---:|---|
| **A** | `crosslingual_semantic` | 30 | 0.4280 | 0.4280 | 0.0000 | [0.0000, 0.0000] | 0 | 0 | 30 | 1.000 | **inconclusive** |
| **A** | `graphrag_governance` | 30 | 0.6432 | 0.6432 | 0.0000 | [0.0000, 0.0000] | 0 | 0 | 30 | 1.000 | **inconclusive** |
| **A** | `multihop_hidden_bridge` | 40 | 0.5039 | 0.5039 | 0.0000 | [0.0000, 0.0000] | 0 | 0 | 40 | 1.000 | **inconclusive** |
| **A** | `crossdoc_synthesis` | 40 | 0.7912 | 0.7912 | 0.0000 | [0.0000, 0.0000] | 0 | 0 | 40 | 1.000 | **inconclusive** |
| **B** | `crosslingual_semantic` | 30 | 0.5313 | 0.4927 | -0.0385 | [-0.0993, 0.0150] | 4 | 5 | 21 | 1.000 | **inconclusive** |
| **B** | `graphrag_governance` | 30 | 0.6569 | 0.6648 | +0.0079 | [-0.0099, 0.0293] | 6 | 4 | 20 | 0.7539 | **inconclusive** |
| **B** | `multihop_hidden_bridge` | 40 | 0.5679 | 0.5850 | +0.0171 | [-0.0161, 0.0506] | 13 | 7 | 20 | 0.2632 | **inconclusive** |
| **B** | `crossdoc_synthesis` | 40 | 0.7491 | 0.7717 | +0.0226 | [-0.0098, 0.0668] | 8 | 14 | 18 | 0.2863 | **inconclusive** |
| **C** | `crosslingual_semantic` | 30 | 0.9754 | 0.9385 | -0.0369 | [-0.0738, 0.0000] | 0 | 3 | 27 | 0.2500 | **inconclusive** |
| **C** | `graphrag_governance` | 30 | 0.6825 | 0.6840 | +0.0015 | [-0.0078, 0.0096] | 4 | 2 | 24 | 0.6875 | **inconclusive** |
| **C** | `multihop_hidden_bridge` | 40 | 0.6119 | 0.6248 | +0.0129 | [-0.0089, 0.0342] | 20 | 7 | 13 | 0.01916 | **inconclusive** |
| **C** | `crossdoc_synthesis` | 40 | 0.8340 | 0.8307 | -0.0033 | [-0.0130, 0.0051] | 10 | 10 | 20 | 1.000 | **inconclusive** |
| **D** | `crosslingual_semantic` | 30 | 0.9754 | 0.9262 | -0.0492 | [-0.0984, -0.0123] | 0 | 4 | 26 | 0.1250 | **regressed** |
| **D** | `graphrag_governance` | 30 | 0.7007 | 0.7025 | +0.0018 | [-0.0428, 0.0467] | 4 | 5 | 21 | 1.000 | **inconclusive** |
| **D** | `multihop_hidden_bridge` | 40 | 0.8389 | 0.8529 | +0.0140 | [-0.0140, 0.0427] | 14 | 7 | 19 | 0.1892 | **inconclusive** |
| **D** | `crossdoc_synthesis` | 40 | 0.8257 | 0.8329 | +0.0072 | [-0.0191, 0.0356] | 17 | 15 | 8 | 0.8601 | **inconclusive** |

## 4. Cross-Lingual Causal Forensics (`crosslingual_semantic`)

**Root cause:** one query-time code regression (balanced PPR weight restoration) plus amplifying embedding/reranker nondeterminism; not graph-only, not leg-separation, not abstention.

- **Primary commits:** `07ad959` + `9a9f99e`.
- **Function:** `shouldPreserveBalancedPprWeight()`.
- **Mechanism:** On cross-lingual fast passes (noDecomposer true, calibratedHeadCoverage 0 < 0.85, 21-36 PPR candidates with best mass 0.08-0.26), shouldPreserveBalancedPprWeight() returns true and restores the balanced PPR weight 0.16 (TIER_C_PPR_WEIGHT) instead of the collapsed 0.04 (TIER_C_SHARP_SIMPLE_PPR_WEIGHT) on the semantic profile. The PPR (co_occurs Auto-KG) leg ranks the same-topic :de distractor at PPR rank 0 for all four queries, letting it overtake the gold :en passage inside blendPostRerank().
- **Weights:** collapsed PPR weight `0.04` (0.04) → restored PPR weight `0.16` (0.16) on the `semantic` profile.

| Commit | Date | Title | Effect |
|---|---|---|---|
| `07ad959` | 2026-12-12 | feat(core): retrieval & abstention levers from the 4-model forensics | introduced shouldPreserveBalancedPprWeight() and wired the optional preservePprWeight override into tierCFusionWeights() |
| `9a9f99e` | 2026-12-12 | fix(core): review findings on the retrieval & abstention slice | refined pprCollapsed = pprTieBreaker || ((semantic || sharpDenseProfile === echo) && input.preservePprWeight !== true) |

### Preserve-weight diagnostics on the four affected queries

| Query | Profile | Preserve? | Head coverage | PPR candidates | PPR best mass | Dense top-1 / top-2 |
|---|---|---|---:|---:|---:|---|
| `q:xl:antibiotic:de` | `semantic` | **true** | 0 | 35 | 0.15815 | 0.69370 / 0.65713 |
| `q:xl:preservation:paraphrase` | `semantic` | **true** | 0 | 36 | 0.08116 | 0.70835 / 0.64231 |
| `q:xl:retraction:de` | `semantic` | **true** | 0 | 36 | 0.23655 | 0.69213 / 0.64783 |
| `q:xl:cardiac:de` | `semantic` | **true** | 0 | 21 | 0.25953 | 0.79272 / 0.68772 |

### Tier C `crosslingual_semantic` losses

Paired: n=30, before 0.9754, after 0.9385, mean Δ -0.0369, 95% CI [-0.0738, 0.0000], W/L/T 0/3/27, sign-test p=0.2500 → **inconclusive**.

| Query | Before | After | Δ | Before top-1 → top-2 | After top-1 → top-2 | Recall@5 | Route |
|---|---:|---:|---:|---|---|---|---|
| `q:xl:antibiotic:de` | 1.000000 | 0.630930 | -0.369070 | `xl:antibiotic:en` → `xl:antibiotic:de` | `xl:antibiotic:de` → `xl:antibiotic:en` | 100% → 100% | unknown → unknown |
| `q:xl:preservation:paraphrase` | 1.000000 | 0.630930 | -0.369070 | `xl:preservation:en` → `xl:preservation:de` | `xl:preservation:de` → `xl:preservation:en` | 100% → 100% | unknown → unknown |
| `q:xl:retraction:de` | 1.000000 | 0.630930 | -0.369070 | `xl:retraction:en` → `xl:retraction:de` | `xl:retraction:de` → `xl:retraction:en` | 100% → 100% | unknown → unknown |

### Tier D `crosslingual_semantic` losses

Paired: n=30, before 0.9754, after 0.9262, mean Δ -0.0492, 95% CI [-0.0984, -0.0123], W/L/T 0/4/26, sign-test p=0.1250 → **regressed**.

| Query | Before | After | Δ | Before top-1 → top-2 | After top-1 → top-2 | Recall@5 | Route |
|---|---:|---:|---:|---|---|---|---|
| `q:xl:antibiotic:de` | 1.000000 | 0.630930 | -0.369070 | `xl:antibiotic:en` → `xl:antibiotic:de` | `xl:antibiotic:de` → `xl:antibiotic:en` | 100% → 100% | routed_fast → routed_fast |
| `q:xl:cardiac:de` | 1.000000 | 0.630930 | -0.369070 | `xl:cardiac:en` → `xl:cardiac:de` | `xl:cardiac:de` → `xl:cardiac:en` | 100% → 100% | routed_fast → routed_fast |
| `q:xl:preservation:paraphrase` | 1.000000 | 0.630930 | -0.369070 | `xl:preservation:en` → `xl:preservation:de` | `xl:preservation:de` → `xl:preservation:en` | 100% → 100% | routed_fast → routed_fast |
| `q:xl:retraction:de` | 1.000000 | 0.630930 | -0.369070 | `xl:retraction:en` → `xl:retraction:de` | `xl:retraction:de` → `xl:retraction:en` | 100% → 100% | routed_fast → routed_fast |

**Swap signature:** every loss is an exact rank-1<->2 swap (gold `:en` displaced by its same-topic `:de` distractor), nDCG@10 1.000000 → 0.630930 (Δ -0.369070). Recall@5 stayed 100% before and after; route stayed `routed_fast`; no abstention occurred.

**Ruled out:**

- **W42-A1 — leg separation (proposition-lift dense/FTS scale separation):** ranking-neutral on these queries = yes. Same-snapshot replay with preservePprWeight disabled reproduces the Dec 11 gold-#1 ordering; Tier C has 0 beliefs so proposition lift is empty.
- **W42-A2 — calibrated dense abstention gate:** ranking-neutral on these queries = yes. No abstention fired; route stayed routed_fast on all four losses; Recall@5 stayed 100%.
- **Graph drift:** Tier C has zero beliefs and identical evidence/entities/relations, yet flips the same 3 queries as Tier D; Tier D graph drift contributes only to the D-only cardiac:de flip around a tiny margin. Graph enrichment drift is not the primary cause.

## 5. Snapshot Compatibility, Vector Drift & Enrichment Drift

### Snapshot schema compatibility

| Metric | Value |
|---|---|
| Matched snapshot pairs | 28 |
| Compatible for query replay | 28/28 |
| Incompatible pairs | 0 |
| Identical evidence corpus SHA-256 | 28/28 |
| Schema-identical pairs (exact) | 0/28 |
| Additive schema only | yes |
| Removed tables / columns / type changes | 0 / 0 / 0 |
| Evidence content-hash mismatches | 0 |

**Additive schema evolution (before → after, present on all matched pairs):**

| Kind | Table | Details |
|---|---|---|
| + table | `scope_change_epochs` | added in Dec 17 schema |
| + columns | `beliefs` | `signed_invalid_at`, `signed_invalid_at_set` |
| + columns | `derivations` | `attached_after_sign` |
| + columns | `enrichment_state` | `prompt_hash` |
| + columns | `traversal_traces` | `beyond_reachability` |

No table, column or type was removed; all 28 pairs remain query-replay compatible.

### Cross-lingual snapshot & enrichment drift

| Metric | Value |
|---|---|
| crosslingual_semantic split hash | `251b7a424b57` |
| Evidence corpus SHA-256 (both snapshots) | `7620dfb3753df3ca6fa12d13992a23f3f4a88ec30ef8dfce5e555ead548cf778` |
| Evidence rows | 45 (identical) |
| Tier C graph (beliefs / entities / relations) | 0 / 60 / 4 |
| Tier D beliefs | 61 → 51 (-10) |
| Tier D entities | 65 → 56 (-9) |
| Tier D relations | 28 → 22 (-6) |
| Tier D community summaries | 13 → 10 (-3) |
| Tier D claim facets | 48 → 39 (-9) |
| Tier D evidence links | 126 → 139 (+13) |

**Canonical Tier D graph growth across all suites (Dec 11 → Dec 17):**

| Metric | Dec 11 | Dec 17 | Δ |
|---|---:|---:|---:|
| Beliefs | 6,465 | 8,924 | +2459 |
| Evidence links | 5,514 | 12,492 | +6978 |

### Stored evidence-vector drift (crosslingual_semantic, tiers C and D)

| Metric | Value |
|---|---|
| Evidence rows compared | 45 |
| Byte-identical vectors | 38/45 |
| Drifted vectors | 7/45 |
| Cosine range of drifted vectors | 0.99988–0.999925 |
| Min / median / mean cosine | 0.999880 / 1.000000 / 0.999985 |
| Max cosine drift (1 − min cosine) | 0.000120 |
| Max L2 distance | 0.015466 |
| Max |Δ| coordinate | 0.002104 |
| Evidence content-hash mismatches | 0 |
| Drifted evidence ids | `xl:inflation:en`, `xl:preservation:en`, `xl:inflation:de`, `xl:coral:near`, `xl:inflation:near`, `xl:preservation:de`, `xl:cardiac:en` |

**Classification:** amplifying noise, not the primary cause; dense-only ranking keeps the gold :en passage rank 1 on all four queries.

## 6. Known Limitations & Next-Wave Ablation

| Limitation | Value |
|---|---|
| `multihop_hidden_bridge` | Tier D primary score `0.6639` (≈ 0.664) |
| `multihop_4hop` | Tier D 4-hop score `0.5568` (≈ 0.557) |
| `crosslingual_regression` | `crosslingual_semantic` 0.975 → 0.926 (Tier D) / 0.938 (Tier C) |
| `tier_d_p95_latency` | Tier D query p95 `10.50 s` (10501.9 ms) |
| `tier_d_failed_chunks` | `1` failed chunk out of `1,776` (`graphComplete` false) |

### Next-wave ablation note

**Recommendation:** Revisit shouldPreserveBalancedPprWeight only after freezing the Wave 45 contracts. Do not change ranking constants before the Wave 45 contract set is frozen; the cross-lingual regression is isolated to this one weight restoration on these inputs and is reproduced deterministically in same-snapshot replay.

**Candidate ablation:** Gate shouldPreserveBalancedPprWeight off for cross-lingual semantic fast passes or raise its head-coverage / PPR-mass thresholds, then rerun paired Dec 11-vs-new crosslingual_semantic and multihop_hidden_bridge slices.

**Guardrails:**

- Freeze Wave 45 contracts first.
- Measure componentwise: standard 4-tier A-D ladder, paired dec11-new query dumps, and same-snapshot replay.
- Keep Recall@5 and abstention behavior unchanged; verify no multihop_hidden_bridge regression.

## 7. Machine Verification

- Schema `cortex/reconciliation-receipt@1`; all 7 frozen split hashes match `evals/tier-ladder/results/tier-comparison.json` (allMatch=true).
- Zero public-safety leaks: `scanManifestLeaks()` returns 0 hits on this Markdown and on the JSON receipt (no private paths, IPs, private hostnames or secrets).
- Offline verification: `evals/tier-ladder/test/reconciliation-receipt.test.ts`.

### Frozen split hashes

| Suite | Dec 11 hash | Dec 17 hash | Match |
|---|---|---|---|
| `musique_2wiki` | `d63233a31b5fd609dd40de4c5fa34b0c0931961561fe1837fdc6e6425984c724` | `d63233a31b5fd609dd40de4c5fa34b0c0931961561fe1837fdc6e6425984c724` | yes |
| `beir_scifact` | `157bb2be791ab2c0d6c936390cea8a79a3443f53482c39d17f856fa59657ca2c` | `157bb2be791ab2c0d6c936390cea8a79a3443f53482c39d17f856fa59657ca2c` | yes |
| `longmemeval` | `7017bee83799ba75b820e54da8d90c771e46efae6b8bda045140c4db12f562ed` | `7017bee83799ba75b820e54da8d90c771e46efae6b8bda045140c4db12f562ed` | yes |
| `crosslingual_semantic` | `251b7a424b57fc43e97e3708685df3576d90d39aecfbe352949a6ab13a3fa1c4` | `251b7a424b57fc43e97e3708685df3576d90d39aecfbe352949a6ab13a3fa1c4` | yes |
| `graphrag_governance` | `25b2e9efe95bd2a92f558229065ec2649f3fc603d0af8e481c4b2bb4ab709175` | `25b2e9efe95bd2a92f558229065ec2649f3fc603d0af8e481c4b2bb4ab709175` | yes |
| `multihop_hidden_bridge` | `cf3fdbd8ba78e64cd764f003aca2131e80a2b035351f928e364b2817701b8bfe` | `cf3fdbd8ba78e64cd764f003aca2131e80a2b035351f928e364b2817701b8bfe` | yes |
| `crossdoc_synthesis` | `97ae5337b832623aefcaad45c4ca28834a9d68bcdb7e57c1572eeb809422c430` | `97ae5337b832623aefcaad45c4ca28834a9d68bcdb7e57c1572eeb809422c430` | yes |
