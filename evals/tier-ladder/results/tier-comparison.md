# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder

Live model roles · scale `standard` · generated 2026-01-01T00:00:00.000Z

All four tiers run the identical frozen slices. Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it stays apples-to-apples with `W27F`; all-suite composite adds the two Wave 28 suites. Delta is percentage points versus Tier A.

## Headline matrix

| Tier | Lights | Composite (5-core) | Composite (all suites) | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|---|---|---|---|
| **A** Basic (CPU Rerank, Zero Keys) | 🟢 Rerank (CPU) ⚪ Embeddings ⚪ LLM Graph | **72.62** | 67.54 | 0.00 pts | 21161 ms | 0 ms | 40.2 / 274.2 ms | 0 |
| **B** Improved (+ Dedicated GPU Reranker) | 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph | **75.96** | 69.50 | +3.34 pts | 13586 ms | 0 ms | 798.2 / 2153.5 ms | 0 |
| **C** Embeddings (+ Dense Neural Vectors + GPU Reranker) | 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph | **89.98** | 81.38 | +17.36 pts | 49834 ms | 0 ms | 613.6 / 1436.0 ms | 0 |
| **D** Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x) | **93.66** | 88.28 | +21.04 pts | 13580 ms | 525724 ms | 1403.1 / 6068.4 ms | 0 |

## Per-suite primary scores

| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance | multihop_hidden_bridge | crossdoc_synthesis |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **A** | 0.765 | 0.737 | 0.764 | 0.428 | 0.936 | 0.252 | 0.845 |
| **B** | 0.759 | 0.796 | 0.812 | 0.519 | 0.912 | 0.290 | 0.777 |
| **C** | 0.835 | 0.863 | 0.890 | 0.975 | 0.936 | 0.356 | 0.841 |
| **D** | 0.939 | 0.921 | 0.911 | 0.959 | 0.953 | 0.641 | 0.856 |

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
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.765 | supportRecall5 76.3%, ndcg10 76.8%, allSupport5 55.0% |
| beir_scifact | nDCG@10 | 0.737 | ndcg10 73.7%, recall10 86.4%, mrr10 71.5% |
| longmemeval | nDCG@10 | 0.764 | sessionRecall5 84.4%, ndcg10 76.4%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.428 | ndcg10 42.8%, recall5 60.0%, mrr10 36.9% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.252 | allSupport5 0.0%, ndcg10 50.4%, supportRecall5 39.2% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.845 | themeCoverage8 85.2%, evidenceRecall8 85.2%, nonRedundancy8 83.1%, redundancy8 16.9% |

### Tier B — Improved (+ Dedicated GPU Reranker)

Lights: 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph

Roles: embedder `cortex-ngram-hash-v2@256` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.759 | supportRecall5 73.8%, ndcg10 78.0%, allSupport5 47.5% |
| beir_scifact | nDCG@10 | 0.796 | ndcg10 79.6%, recall10 92.9%, mrr10 77.0% |
| longmemeval | nDCG@10 | 0.812 | sessionRecall5 89.4%, ndcg10 81.2%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.519 | ndcg10 51.9%, recall5 63.3%, mrr10 43.9% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.912 | themeCoverage8 90.0%, aliasResolution5 90.0%, communitySummaryQuality 0.0%, contestedSurfaced 87.5%, governanceGate 93.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.290 | allSupport5 0.0%, ndcg10 58.1%, supportRecall5 44.6% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.777 | themeCoverage8 76.9%, evidenceRecall8 75.2%, nonRedundancy8 80.9%, redundancy8 19.1% |

### Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.835 | supportRecall5 83.8%, ndcg10 83.2%, allSupport5 67.5% |
| beir_scifact | nDCG@10 | 0.863 | ndcg10 86.3%, recall10 98.3%, mrr10 83.0% |
| longmemeval | nDCG@10 | 0.890 | sessionRecall5 95.4%, ndcg10 89.0%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.975 | ndcg10 97.5%, recall5 100.0%, mrr10 96.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.356 | allSupport5 10.0%, ndcg10 61.3%, supportRecall5 51.9% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.841 | themeCoverage8 87.7%, evidenceRecall8 86.9%, nonRedundancy8 77.8%, redundancy8 22.2% |

### Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x)

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `local-agent` · decomposer `local-agent` · concurrency 32

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.939 | supportRecall5 93.8%, ndcg10 94.0%, allSupport5 87.5% |
| beir_scifact | nDCG@10 | 0.921 | ndcg10 92.1%, recall10 98.3%, mrr10 91.0% |
| longmemeval | nDCG@10 | 0.911 | sessionRecall5 96.7%, ndcg10 91.1%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.959 | ndcg10 95.9%, recall5 100.0%, mrr10 94.4% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.953 | themeCoverage8 100.0%, aliasResolution5 90.0%, communitySummaryQuality 54.9%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.641 | allSupport5 45.0%, ndcg10 83.1%, supportRecall5 79.0% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.856 | themeCoverage8 88.5%, evidenceRecall8 81.0%, nonRedundancy8 87.2%, redundancy8 12.8% |

## Multi-Hop & Synthesis Separation Block (D vs C)

Block composite = 100 × mean of whichever of `musique_2wiki`, `multihop_hidden_bridge` and `crossdoc_synthesis` the tier ran. `Δ vs C` is percentage points, `ratio` is `tier / C` on the [0,1] mean.

| Tier | Suites in block | Block composite | Δ vs C (pp) | Ratio vs C |
|---|---|---|---|---|
| **A** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 62.07 | -5.67 pts | 0.916 |
| **B** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 60.87 | -6.86 pts | 0.899 |
| **C** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 67.74 | 0.00 pts | 1.000 |
| **D** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 81.17 | +13.43 pts | 1.198 |

`multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).

## Per-hop-depth breakdown (2/3/4-hop)

| Tier | Suite | Hop depth | Queries | Score | AllSupport@5 | nDCG@10 |
|---|---|---|---|---|---|---|
| **A** | multihop_hidden_bridge | 3hop | 24 | 0.271 | 0.000 | 0.541 |
| **A** | multihop_hidden_bridge | 4hop | 16 | 0.224 | 0.000 | 0.448 |
| **A** | musique_2wiki | 2hop | 36 | 0.763 | 0.583 | 0.762 |
| **A** | musique_2wiki | 4hop | 4 | 0.785 | 0.250 | 0.821 |
| **B** | multihop_hidden_bridge | 3hop | 24 | 0.314 | 0.000 | 0.629 |
| **B** | multihop_hidden_bridge | 4hop | 16 | 0.255 | 0.000 | 0.509 |
| **B** | musique_2wiki | 2hop | 36 | 0.757 | 0.500 | 0.778 |
| **B** | musique_2wiki | 4hop | 4 | 0.776 | 0.250 | 0.801 |
| **C** | multihop_hidden_bridge | 3hop | 24 | 0.420 | 0.167 | 0.673 |
| **C** | multihop_hidden_bridge | 4hop | 16 | 0.261 | 0.000 | 0.522 |
| **C** | musique_2wiki | 2hop | 36 | 0.838 | 0.722 | 0.829 |
| **C** | musique_2wiki | 4hop | 4 | 0.801 | 0.250 | 0.852 |
| **D** | multihop_hidden_bridge | 3hop | 24 | 0.717 | 0.583 | 0.852 |
| **D** | multihop_hidden_bridge | 4hop | 16 | 0.526 | 0.250 | 0.801 |
| **D** | musique_2wiki | 2hop | 36 | 0.932 | 0.861 | 0.933 |
| **D** | musique_2wiki | 4hop | 4 | 1.000 | 1.000 | 1.000 |

## Per-synthesis-type breakdown

| Tier | Suite | Synthesis | Queries | Score | ThemeCoverage@8 | EvidenceRecall@8 | NonRedundancy@8 |
|---|---|---|---|---|---|---|---|
| **A** | crossdoc_synthesis | comparative | 10 | 0.814 | 0.808 | 0.808 | 0.825 |
| **A** | crossdoc_synthesis | causal_chain | 10 | 0.919 | 0.967 | 0.967 | 0.825 |
| **A** | crossdoc_synthesis | thematic_overview | 10 | 0.835 | 0.833 | 0.833 | 0.838 |
| **A** | crossdoc_synthesis | temporal_evolution | 10 | 0.813 | 0.800 | 0.800 | 0.838 |
| **B** | crossdoc_synthesis | comparative | 10 | 0.775 | 0.775 | 0.775 | 0.775 |
| **B** | crossdoc_synthesis | causal_chain | 10 | 0.771 | 0.767 | 0.733 | 0.813 |
| **B** | crossdoc_synthesis | thematic_overview | 10 | 0.824 | 0.833 | 0.800 | 0.838 |
| **B** | crossdoc_synthesis | temporal_evolution | 10 | 0.738 | 0.700 | 0.700 | 0.813 |
| **C** | crossdoc_synthesis | comparative | 10 | 0.806 | 0.833 | 0.833 | 0.750 |
| **C** | crossdoc_synthesis | causal_chain | 10 | 0.858 | 0.900 | 0.900 | 0.775 |
| **C** | crossdoc_synthesis | thematic_overview | 10 | 0.842 | 0.867 | 0.833 | 0.825 |
| **C** | crossdoc_synthesis | temporal_evolution | 10 | 0.860 | 0.908 | 0.908 | 0.762 |
| **D** | crossdoc_synthesis | comparative | 10 | 0.817 | 0.867 | 0.733 | 0.850 |
| **D** | crossdoc_synthesis | causal_chain | 10 | 0.846 | 0.867 | 0.733 | 0.938 |
| **D** | crossdoc_synthesis | thematic_overview | 10 | 0.901 | 0.900 | 0.867 | 0.938 |
| **D** | crossdoc_synthesis | temporal_evolution | 10 | 0.860 | 0.908 | 0.908 | 0.762 |

## Router escalation, fast vs escalated latency & abstentions

| Tier | Routed fast | Escalated | Escalation rate | Fast p50 | Matched C p50 | Fast / Matched C | Escalated p50 | Escalated p95 | Abstentions | Beyond-reachability abstentions |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 0.0% | 0.0 ms | — | — | 0.0 ms | 0.0 ms | 4 | 0 |
| **D** | 110 | 170 | 60.7% | 392.4 ms | 373.3 ms | 1.051 | 3243.5 ms | 6301.2 ms | 0 | 0 |

## Tier D enrichment receipts (per tier, with numerators and denominators)

`--profile fast|full` is a deprecated no-op: every Tier D run uses the single compact pipeline (chunksPerCall / maxBatchChars / retireAutoScaffolding recorded below). `graphComplete` is `(enrichedEvidence + skippedLowSignalEvidence) / activeEvidence`; a `skipped_low_signal` stub is terminal but never counted as enriched.

| Tier | Pipeline | chunksPerCall | maxWindowChars | retire scaffolding | Enrich wall-clock | LLM calls | Output tokens / chunk | Chunks / minute | skippedLowSignal | graphComplete |
|---|---|---|---|---|---|---|---|---|---|---|
| **D** | tier-d-unified | 12 | 14000 | on | 525.7 s | 579 | 245.1 | 201.2 | 13 | true (1763 enriched + 13 skipped / 1776) |

| Tier | Chunks total | Processed | Skipped | Skipped low-signal | Skipped already-enriched | Failed | Input tokens | Output tokens |
|---|---|---|---|---|---|---|---|---|
| **D** | 1776 | 1763 | 13 | 13 | 0 | 0 | 1339990 | 432109 |

### Per-phase call receipts (Wave 34)

`bisections` counts batches split after a failed or partly salvaged answer, `salvaged` counts answers recovered from truncated JSON. `SG²RAG deterministic pairs` is a CPU-work receipt (zero sockets), `SG²RAG LLM calls` the compact digest adjudication only.

| Tier | Extraction calls | Bisections | Salvaged answers | SG²RAG LLM calls | SG²RAG deterministic pairs | Community calls |
|---|---|---|---|---|---|---|
| **D** | 538 | 2 | 0 | 5 | 6486 | 36 |

### Wave 36 efficiency ledger (zero-token levers + cache telemetry)

`wire` answers use the indexed `cortex/extract-wire@1` form; `wire rejected` were demoted and retried; `claim-algebra` / `join-key` links and `value claims` are zero-LLM work; `cached prompt tokens` is what the provider served from its prefix cache (— when unreported). Phase timings are `performance.now()` observations.

| Tier | Wire answers | Legacy answers | Wire rejected | Quotes dropped | Claim-algebra links | Join-key links | Value claims added | Cached prompt tokens | Extract ms | Consolidate ms | Vectorize ms | SG²RAG ms | Communities ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **D** | 524 | 11 | 3 | 6 | 1082 | 582 | 1016 | 578 | 379854.9 | 46218.4 | 36796.7 | 15292.5 | 46257.2 |

## Enriched graph richness (all suites, per tier)

| Tier | Entities | Typed entities | Relations | Typed relations | Beliefs | Community summaries | Subject mentions | Semantic-gain edges | Evidence links | Claim facets |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **B** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **C** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **D** | 6836 | 6186 | 8813 | 4196 | 6326 | 138 | 33440 | 6513 | 5598 | 6192 |

## Model / token usage

| Tier | Embedded texts | Embed cache hits | Rerank calls | LLM calls | LLM in / out tokens | Decomposer calls | Heavy LLM calls | SG²RAG calls |
|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 409 | 0 | 0 / 0 | 0 | 0 | 0 |
| **B** | 0 | 0 | 397 | 0 | 0 / 0 | 0 | 0 | 0 |
| **C** | 2058 | 4 | 409 | 0 | 0 / 0 | 0 | 0 | 0 |
| **D** | 16721 | 3593 | 595 | 579 | 1339990 / 432109 | 466 | 466 | 5 |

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

Run embedding cache: 18760 unique vectors, 18779 texts embedded, 3597 cache hits.

## Notes

- Metrics are judge-free retrieval metrics: nDCG@10/5, Recall@k, MRR@10, All-Support@k, theme coverage, alias resolution and a governance gate.
- Tier A/B/C community-summary quality is 0 because those tiers run no LLM enrichment; it is measured, not assumed.
- Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it compares apples-to-apples with W27F; the all-suite composite adds `multihop_hidden_bridge` and `crossdoc_synthesis`.
- `multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).
- Tier D is byte-identical to Tier C where the confidence router keeps the fast path; escalations, Heavy Mode calls and provider errors are reported, never hidden behind the composite.
- Only model names are recorded — never a URL, host, IP or API key.
