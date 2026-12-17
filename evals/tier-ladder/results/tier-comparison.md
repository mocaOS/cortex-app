# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder

Live model roles · scale `standard` · generated 2026-01-01T00:00:00.000Z · executed 2026-12-17T14:38:09.932Z

All four tiers run the identical frozen slices. Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it stays apples-to-apples with `W27F`; all-suite composite adds the two Wave 28 suites. Delta is percentage points versus Tier A.

## Headline matrix

| Tier | Lights | Composite (5-core) | Composite (all suites) | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|---|---|---|---|
| **A** Basic (CPU Rerank, Zero Keys) | 🟢 Rerank (CPU) ⚪ Embeddings ⚪ LLM Graph | **72.71** | 67.59 | 0.00 pts | 23925 ms | 0 ms | 61.2 / 387.5 ms | 0 |
| **B** Improved (+ Dedicated GPU Reranker) | 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph | **75.37** | 69.97 | +2.66 pts | 19612 ms | 0 ms | 878.0 / 2348.5 ms | 0 |
| **C** Embeddings (+ Dense Neural Vectors + GPU Reranker) | 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph | **88.66** | 80.54 | +15.95 pts | 50152 ms | 0 ms | 676.0 / 1636.0 ms | 0 |
| **D** Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x) | **93.29** | 88.63 | +20.58 pts | 12169 ms | 976644 ms | 1726.4 / 10501.9 ms | 0 |

## Per-suite primary scores

| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance | multihop_hidden_bridge | crossdoc_synthesis |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **A** | 0.766 | 0.743 | 0.762 | 0.428 | 0.936 | 0.252 | 0.844 |
| **B** | 0.766 | 0.767 | 0.831 | 0.493 | 0.912 | 0.305 | 0.824 |
| **C** | 0.812 | 0.857 | 0.890 | 0.938 | 0.936 | 0.362 | 0.842 |
| **D** | 0.939 | 0.920 | 0.911 | 0.926 | 0.969 | 0.664 | 0.876 |

`multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).

- `musique_2wiki`: 0.5 * SupportRecall@5 + 0.5 * nDCG@10 (40 queries / 600 docs, cache)
- `beir_scifact`: nDCG@10 (60 queries / 477 docs, cache)
- `longmemeval`: nDCG@10 (40 queries / 65 docs, cache)
- `crosslingual_semantic`: nDCG@10 (30 queries / 45 docs, authored)
- `graphrag_governance`: mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) (30 queries / 36 docs, authored)
- `multihop_hidden_bridge`: 0.5 * AllSupport@5 + 0.5 * nDCG@10 (40 queries / 457 docs, cache) · Cortex-authored Wave 28 separation suite (not an external vendor claim)
- `crossdoc_synthesis`: mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) (40 queries / 96 docs, authored) · Cortex-authored Wave 28 separation suite (not an external vendor claim)

## Sub-metrics per tier

### Tier A — Basic (CPU Rerank, Zero Keys)

Lights: 🟢 Rerank (CPU) ⚪ Embeddings ⚪ LLM Graph

Roles: embedder `cortex-ngram-hash-v2@256` · reranker `rerank:cpu-cross-v1` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.766 | supportRecall5 76.3%, ndcg10 76.9%, allSupport5 55.0% |
| beir_scifact | nDCG@10 | 0.743 | ndcg10 74.3%, recall10 88.0%, mrr10 71.8% |
| longmemeval | nDCG@10 | 0.762 | sessionRecall5 84.4%, ndcg10 76.2%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.428 | ndcg10 42.8%, recall5 60.0%, mrr10 36.9% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.252 | allSupport5 0.0%, ndcg10 50.4%, supportRecall5 39.2% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.844 | themeCoverage8 85.2%, evidenceRecall8 85.2%, nonRedundancy8 82.8%, redundancy8 17.2% |

### Tier B — Improved (+ Dedicated GPU Reranker)

Lights: 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph

Roles: embedder `cortex-ngram-hash-v2@256` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.766 | supportRecall5 73.8%, ndcg10 79.4%, allSupport5 47.5% |
| beir_scifact | nDCG@10 | 0.767 | ndcg10 76.7%, recall10 90.8%, mrr10 73.6% |
| longmemeval | nDCG@10 | 0.831 | sessionRecall5 89.4%, ndcg10 83.1%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.493 | ndcg10 49.3%, recall5 66.7%, mrr10 41.4% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.912 | themeCoverage8 90.0%, aliasResolution5 90.0%, communitySummaryQuality 0.0%, contestedSurfaced 87.5%, governanceGate 93.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.305 | allSupport5 2.5%, ndcg10 58.5%, supportRecall5 44.4% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.824 | themeCoverage8 83.5%, evidenceRecall8 81.9%, nonRedundancy8 81.9%, redundancy8 18.1% |

### Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.812 | supportRecall5 81.3%, ndcg10 81.1%, allSupport5 62.5% |
| beir_scifact | nDCG@10 | 0.857 | ndcg10 85.7%, recall10 98.3%, mrr10 82.2% |
| longmemeval | nDCG@10 | 0.890 | sessionRecall5 96.7%, ndcg10 89.0%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.938 | ndcg10 93.8%, recall5 100.0%, mrr10 91.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.362 | allSupport5 10.0%, ndcg10 62.5%, supportRecall5 53.3% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.842 | themeCoverage8 87.7%, evidenceRecall8 86.9%, nonRedundancy8 78.1%, redundancy8 21.9% |

### Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x)

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `local-agent` · decomposer `local-agent` · concurrency 32

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.939 | supportRecall5 93.8%, ndcg10 94.0%, allSupport5 90.0% |
| beir_scifact | nDCG@10 | 0.920 | ndcg10 92.0%, recall10 98.3%, mrr10 90.4% |
| longmemeval | nDCG@10 | 0.911 | sessionRecall5 94.2%, ndcg10 91.1%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.926 | ndcg10 92.6%, recall5 100.0%, mrr10 90.0% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.969 | themeCoverage8 100.0%, aliasResolution5 95.0%, communitySummaryQuality 58.3%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.664 | allSupport5 47.5%, ndcg10 85.3%, supportRecall5 79.0% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.876 | themeCoverage8 91.0%, evidenceRecall8 86.0%, nonRedundancy8 85.6%, redundancy8 14.4% |

## Multi-Hop & Synthesis Separation Block (D vs C)

Block composite = 100 × mean of whichever of `musique_2wiki`, `multihop_hidden_bridge` and `crossdoc_synthesis` the tier ran. `Δ vs C` is percentage points, `ratio` is `tier / C` on the [0,1] mean.

| Tier | Suites in block | Block composite | Δ vs C (pp) | Ratio vs C |
|---|---|---|---|---|
| **A** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 62.05 | -5.16 pts | 0.923 |
| **B** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 63.16 | -4.05 pts | 0.940 |
| **C** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 67.22 | 0.00 pts | 1.000 |
| **D** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 82.62 | +15.40 pts | 1.229 |

`multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).

## Per-hop-depth breakdown (2/3/4-hop)

| Tier | Suite | Hop depth | Queries | Score | AllSupport@5 | nDCG@10 |
|---|---|---|---|---|---|---|
| **A** | multihop_hidden_bridge | 3hop | 24 | 0.271 | 0.000 | 0.541 |
| **A** | multihop_hidden_bridge | 4hop | 16 | 0.224 | 0.000 | 0.448 |
| **A** | musique_2wiki | 2hop | 36 | 0.763 | 0.583 | 0.763 |
| **A** | musique_2wiki | 4hop | 4 | 0.785 | 0.250 | 0.821 |
| **B** | multihop_hidden_bridge | 3hop | 24 | 0.338 | 0.042 | 0.634 |
| **B** | multihop_hidden_bridge | 4hop | 16 | 0.256 | 0.000 | 0.512 |
| **B** | musique_2wiki | 2hop | 36 | 0.763 | 0.500 | 0.791 |
| **B** | musique_2wiki | 4hop | 4 | 0.785 | 0.250 | 0.821 |
| **C** | multihop_hidden_bridge | 3hop | 24 | 0.423 | 0.167 | 0.679 |
| **C** | multihop_hidden_bridge | 4hop | 16 | 0.272 | 0.000 | 0.544 |
| **C** | musique_2wiki | 2hop | 36 | 0.814 | 0.667 | 0.808 |
| **C** | musique_2wiki | 4hop | 4 | 0.794 | 0.250 | 0.838 |
| **D** | multihop_hidden_bridge | 3hop | 24 | 0.735 | 0.583 | 0.887 |
| **D** | multihop_hidden_bridge | 4hop | 16 | 0.557 | 0.313 | 0.801 |
| **D** | musique_2wiki | 2hop | 36 | 0.933 | 0.889 | 0.935 |
| **D** | musique_2wiki | 4hop | 4 | 0.994 | 1.000 | 0.989 |

## Per-synthesis-type breakdown

| Tier | Suite | Synthesis | Queries | Score | ThemeCoverage@8 | EvidenceRecall@8 | NonRedundancy@8 |
|---|---|---|---|---|---|---|---|
| **A** | crossdoc_synthesis | comparative | 10 | 0.814 | 0.808 | 0.808 | 0.825 |
| **A** | crossdoc_synthesis | causal_chain | 10 | 0.915 | 0.967 | 0.967 | 0.813 |
| **A** | crossdoc_synthesis | thematic_overview | 10 | 0.835 | 0.833 | 0.833 | 0.838 |
| **A** | crossdoc_synthesis | temporal_evolution | 10 | 0.813 | 0.800 | 0.800 | 0.838 |
| **B** | crossdoc_synthesis | comparative | 10 | 0.806 | 0.808 | 0.808 | 0.800 |
| **B** | crossdoc_synthesis | causal_chain | 10 | 0.908 | 0.967 | 0.933 | 0.825 |
| **B** | crossdoc_synthesis | thematic_overview | 10 | 0.801 | 0.800 | 0.767 | 0.838 |
| **B** | crossdoc_synthesis | temporal_evolution | 10 | 0.782 | 0.767 | 0.767 | 0.813 |
| **C** | crossdoc_synthesis | comparative | 10 | 0.806 | 0.833 | 0.833 | 0.750 |
| **C** | crossdoc_synthesis | causal_chain | 10 | 0.863 | 0.900 | 0.900 | 0.787 |
| **C** | crossdoc_synthesis | thematic_overview | 10 | 0.842 | 0.867 | 0.833 | 0.825 |
| **C** | crossdoc_synthesis | temporal_evolution | 10 | 0.860 | 0.908 | 0.908 | 0.762 |
| **D** | crossdoc_synthesis | comparative | 10 | 0.819 | 0.867 | 0.767 | 0.825 |
| **D** | crossdoc_synthesis | causal_chain | 10 | 0.882 | 0.900 | 0.833 | 0.912 |
| **D** | crossdoc_synthesis | thematic_overview | 10 | 0.919 | 0.933 | 0.900 | 0.925 |
| **D** | crossdoc_synthesis | temporal_evolution | 10 | 0.882 | 0.942 | 0.942 | 0.762 |

## Router escalation, fast vs escalated latency & abstentions

| Tier | Routed fast | Escalated | Escalation rate | Fast p50 | Matched C p50 | Fast / Matched C | Escalated p50 | Escalated p95 | Abstentions | Beyond-reachability abstentions |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 0.0% | 0.0 ms | — | — | 0.0 ms | 0.0 ms | 4 | 0 |
| **D** | 113 | 167 | 59.6% | 454.6 ms | 439.4 ms | 1.035 | 4053.0 ms | 12195.3 ms | 0 | 0 |

## Tier D enrichment receipts (per tier, with numerators and denominators)

`--profile fast|full` is a deprecated no-op: every Tier D run uses the single compact pipeline (chunksPerCall / maxBatchChars / retireAutoScaffolding recorded below). `graphComplete` is `(enrichedEvidence + skippedLowSignalEvidence) / activeEvidence`; a `skipped_low_signal` stub is terminal but never counted as enriched.

| Tier | Pipeline | chunksPerCall | maxWindowChars | retire scaffolding | Enrich wall-clock | LLM calls | Output tokens / chunk | Chunks / minute | skippedLowSignal | graphComplete |
|---|---|---|---|---|---|---|---|---|---|---|
| **D** | tier-d-unified | 12 | 14000 | on | 976.6 s | 1691 | 511.8 | 108.3 | 13 | false (1762 enriched + 13 skipped / 1776) |

| Tier | Chunks total | Processed | Skipped | Skipped low-signal | Skipped already-enriched | Failed | Input tokens | Output tokens |
|---|---|---|---|---|---|---|---|---|
| **D** | 1776 | 1763 | 13 | 13 | 0 | 1 | 2628707 | 902226 |

### Per-phase call receipts (Wave 34)

`bisections` counts batches split after a failed or partly salvaged answer, `salvaged` counts answers recovered from truncated JSON. `SG²RAG deterministic pairs` is a CPU-work receipt (zero sockets), `SG²RAG LLM calls` the compact digest adjudication only.

| Tier | Extraction calls | Bisections | Salvaged answers | SG²RAG LLM calls | SG²RAG deterministic pairs | Community calls |
|---|---|---|---|---|---|---|
| **D** | 1651 | 0 | 2 | 5 | 6473 | 35 |

### Wave 36 efficiency ledger (zero-token levers + cache telemetry)

`wire` answers use the indexed `cortex/extract-wire@1` form; `wire rejected` were demoted and retried; `claim-algebra` / `join-key` links and `value claims` are zero-LLM work; `cached prompt tokens` is what the provider served from its prefix cache (— when unreported). Phase timings are `performance.now()` observations.

| Tier | Wire answers | Legacy answers | Wire rejected | Quotes dropped | Claim-algebra links | Join-key links | Value claims added | Cached prompt tokens | Extract ms | Consolidate ms | Vectorize ms | SG²RAG ms | Communities ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **D** | 413 | 1232 | 5 | 0 | 1240 | 582 | 1034 | 1004161 | 755809.4 | 60621.3 | 53521.1 | 38620.1 | 66742.2 |

## Enriched graph richness (all suites, per tier)

| Tier | Entities | Typed entities | Relations | Typed relations | Beliefs | Community summaries | Subject mentions | Semantic-gain edges | Evidence links | Claim facets |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **B** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **C** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **D** | 9475 | 8616 | 9901 | 5879 | 8924 | 136 | 33440 | 6512 | 12492 | 8790 |

## Missing-support failure-stage attribution

Every query carrying required/gold support ids lands in one stage: `allInTop5` = all required ids in the top 5, `top10 not top5` = all required ids in the top 10 but not all in top 5, `missing from top10` = at least one required id outside the top 10. Context-fit is the fraction of support queries whose returned (packed) supporting excerpts are non-empty, cover every required id, and fit inside 512 / 1024 / 2048 / 4096 estimated tokens (`max(1, ceil(len/4))`).

| Tier | Support queries | All in top 5 | Top10 not top5 | Missing from top10 | Context ≤512 | ≤1024 | ≤2048 | ≤4096 |
|---|---|---|---|---|---|---|---|---|
| **A** | 276 | 146 (52.9%) | 30 (10.9%) | 100 (36.2%) | 62.3% | 63.8% | 63.8% | 63.8% |
| **B** | 276 | 147 (53.3%) | 35 (12.7%) | 94 (34.1%) | 64.1% | 65.9% | 65.9% | 65.9% |
| **C** | 276 | 173 (62.7%) | 36 (13.0%) | 67 (24.3%) | 71.7% | 75.4% | 75.7% | 75.7% |
| **D** | 276 | 208 (75.4%) | 22 (8.0%) | 46 (16.7%) | 77.5% | 83.0% | 83.3% | 83.3% |

| Tier | Suite | Support queries | All in top 5 | Top10 not top5 | Missing from top10 |
|---|---|---|---|---|---|
| **A** | musique_2wiki | 40 | 22 | 3 | 15 |
| **A** | beir_scifact | 60 | 47 | 3 | 10 |
| **A** | longmemeval | 40 | 32 | 2 | 6 |
| **A** | crosslingual_semantic | 30 | 18 | 0 | 12 |
| **A** | graphrag_governance | 26 | 12 | 3 | 11 |
| **A** | multihop_hidden_bridge | 40 | 0 | 3 | 37 |
| **A** | crossdoc_synthesis | 40 | 15 | 16 | 9 |
| **B** | musique_2wiki | 40 | 19 | 7 | 14 |
| **B** | beir_scifact | 60 | 49 | 4 | 7 |
| **B** | longmemeval | 40 | 34 | 2 | 4 |
| **B** | crosslingual_semantic | 30 | 20 | 2 | 8 |
| **B** | graphrag_governance | 26 | 12 | 2 | 12 |
| **B** | multihop_hidden_bridge | 40 | 1 | 4 | 35 |
| **B** | crossdoc_synthesis | 40 | 12 | 14 | 14 |
| **C** | musique_2wiki | 40 | 25 | 5 | 10 |
| **C** | beir_scifact | 60 | 50 | 9 | 1 |
| **C** | longmemeval | 40 | 37 | 1 | 2 |
| **C** | crosslingual_semantic | 30 | 30 | 0 | 0 |
| **C** | graphrag_governance | 26 | 12 | 2 | 12 |
| **C** | multihop_hidden_bridge | 40 | 4 | 5 | 31 |
| **C** | crossdoc_synthesis | 40 | 15 | 14 | 11 |
| **D** | musique_2wiki | 40 | 36 | 0 | 4 |
| **D** | beir_scifact | 60 | 56 | 3 | 1 |
| **D** | longmemeval | 40 | 36 | 2 | 2 |
| **D** | crosslingual_semantic | 30 | 30 | 0 | 0 |
| **D** | graphrag_governance | 26 | 14 | 1 | 11 |
| **D** | multihop_hidden_bridge | 40 | 19 | 3 | 18 |
| **D** | crossdoc_synthesis | 40 | 17 | 13 | 10 |

## Paired D vs C per-query comparison

Matched by `(suite, queryId)` on the identical frozen slices: `D wins` = D > C + 1e-6, `D losses` = D < C − 1e-6, everything else is a tie. `sign-test p` is the exact two-sided sign test over non-tied pairs; `bootstrap 95% CI` is seeded (seed 42, 2000 resamples) over the paired mean delta.

| Tier | Matched n | D wins | D losses | Ties | Mean Δ | Sign-test p | Bootstrap 95% CI |
|---|---|---|---|---|---|---|---|
| **D** | 280 | 101 | 14 | 165 | 0.0846 | 0.0000 | [0.0631, 0.1073] |

| Tier | Suite | Matched n | D wins | D losses | Ties | Mean Δ | Sign-test p | Bootstrap 95% CI |
|---|---|---|---|---|---|---|---|---|
| **D** | beir_scifact | 60 | 13 | 2 | 45 | 0.0629 | 0.0074 | [0.0230, 0.1071] |
| **D** | crossdoc_synthesis | 40 | 22 | 6 | 12 | 0.0333 | 0.0037 | [0.0083, 0.0590] |
| **D** | crosslingual_semantic | 30 | 0 | 1 | 29 | -0.0123 | 1.0000 | [-0.0369, 0.0000] |
| **D** | graphrag_governance | 30 | 2 | 0 | 28 | 0.0333 | 0.5000 | [0.0000, 0.0833] |
| **D** | longmemeval | 40 | 3 | 2 | 35 | 0.0204 | 1.0000 | [-0.0010, 0.0488] |
| **D** | multihop_hidden_bridge | 40 | 36 | 1 | 3 | 0.3015 | 0.0000 | [0.2114, 0.3966] |
| **D** | musique_2wiki | 40 | 25 | 2 | 13 | 0.1272 | 0.0000 | [0.0784, 0.1789] |

## Model / token usage

| Tier | Embedded texts | Embed cache hits | Rerank calls | LLM calls | LLM in / out tokens | Decomposer calls | Heavy LLM calls | SG²RAG calls |
|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 412 | 0 | 0 / 0 | 0 | 0 | 0 |
| **B** | 0 | 0 | 398 | 0 | 0 / 0 | 0 | 0 | 0 |
| **C** | 2058 | 7 | 408 | 0 | 0 / 0 | 0 | 0 | 0 |
| **D** | 22480 | 2270 | 529 | 1691 | 2628707 / 902226 | 467 | 467 | 5 |

## Provider errors

I5 zero-error tracking: every non-OK HTTP status a configured provider role returns is counted here, so a run can prove it did not silently degrade through a 4xx/5xx.

| Tier | Provider errors |
|---|---|
| **A** | 0 |
| **B** | 0 |
| **C** | 0 |
| **D** | 0 |

## Frozen slices (reproducibility receipt)

| Suite | Docs | Queries | Source | Split hash |
|---|---|---|---|---|
| musique_2wiki | 600 | 40 | cache | `d63233a31b5fd609` |
| beir_scifact | 477 | 60 | cache | `157bb2be791ab2c0` |
| longmemeval | 65 | 40 | cache | `7017bee83799ba75` |
| crosslingual_semantic | 45 | 30 | authored | `251b7a424b57fc43` |
| graphrag_governance | 36 | 30 | authored | `25b2e9efe95bd2a9` |
| multihop_hidden_bridge | 457 | 40 | cache | `cf3fdbd8ba78e64c` |
| crossdoc_synthesis | 96 | 40 | authored | `97ae5337b832623a` |

Run embedding cache: 24519 unique vectors, 24538 texts embedded, 2277 cache hits.

## Notes

- Metrics are judge-free retrieval metrics: nDCG@10/5, Recall@k, MRR@10, All-Support@k, theme coverage, alias resolution and a governance gate.
- Tier A/B/C community-summary quality is 0 because those tiers run no LLM enrichment; it is measured, not assumed.
- Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it compares apples-to-apples with W27F; the all-suite composite adds `multihop_hidden_bridge` and `crossdoc_synthesis`.
- `multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).
- Tier D is byte-identical to Tier C where the confidence router keeps the fast path; escalations, Heavy Mode calls and provider errors are reported, never hidden behind the composite.
- Only model names are recorded — never a URL, host, IP or API key.
