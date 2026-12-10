# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder

Live model roles · scale `standard` · generated 2026-01-01T00:00:00.000Z

All four tiers run the identical frozen slices. Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it stays apples-to-apples with `W27F`; all-suite composite adds the two Wave 28 suites. Delta is percentage points versus Tier A.

## Headline matrix

| Tier | Lights | Composite (5-core) | Composite (all suites) | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|---|---|---|---|
| **A** Basic (CPU Rerank, Zero Keys) | 🟢 Rerank (CPU) ⚪ Embeddings ⚪ LLM Graph | **71.07** | 66.97 | 0.00 pts | 16904 ms | 0 ms | 35.6 / 109.4 ms | 0 |
| **B** Improved (+ Dedicated GPU Reranker) | 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph | **76.01** | 69.80 | +4.94 pts | 14432 ms | 0 ms | 673.4 / 2168.4 ms | 0 |
| **C** Embeddings (+ Dense Neural Vectors + GPU Reranker) | 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph | **89.50** | 81.01 | +18.43 pts | 56532 ms | 0 ms | 629.7 / 1576.1 ms | 0 |
| **D** Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x) | **90.74** | 84.61 | +19.67 pts | 15846 ms | 1723599 ms | 1092.5 / 4008.5 ms | 0 |

## Per-suite primary scores

| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance | multihop_hidden_bridge | crossdoc_synthesis |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **A** | 0.763 | 0.723 | 0.748 | 0.383 | 0.936 | 0.283 | 0.852 |
| **B** | 0.771 | 0.761 | 0.808 | 0.525 | 0.936 | 0.290 | 0.796 |
| **C** | 0.846 | 0.857 | 0.898 | 0.938 | 0.936 | 0.368 | 0.828 |
| **D** | 0.918 | 0.850 | 0.895 | 0.938 | 0.936 | 0.517 | 0.868 |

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
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.763 | supportRecall5 74.4%, ndcg10 78.2%, allSupport5 52.5% |
| beir_scifact | nDCG@10 | 0.723 | ndcg10 72.3%, recall10 88.0%, mrr10 69.5% |
| longmemeval | nDCG@10 | 0.748 | sessionRecall5 84.4%, ndcg10 74.8%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.383 | ndcg10 38.3%, recall5 53.3%, mrr10 33.3% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.283 | allSupport5 2.5%, ndcg10 54.1%, supportRecall5 45.4% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.852 | themeCoverage8 86.0%, evidenceRecall8 86.0%, nonRedundancy8 83.4%, redundancy8 16.6% |

### Tier B — Improved (+ Dedicated GPU Reranker)

Lights: 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph

Roles: embedder `cortex-ngram-hash-v2@256` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.771 | supportRecall5 75.0%, ndcg10 79.1%, allSupport5 50.0% |
| beir_scifact | nDCG@10 | 0.761 | ndcg10 76.1%, recall10 92.6%, mrr10 72.6% |
| longmemeval | nDCG@10 | 0.808 | sessionRecall5 91.9%, ndcg10 80.8%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.525 | ndcg10 52.5%, recall5 63.3%, mrr10 45.9% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 90.0%, aliasResolution5 95.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.290 | allSupport5 0.0%, ndcg10 57.9%, supportRecall5 46.3% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.796 | themeCoverage8 79.0%, evidenceRecall8 77.3%, nonRedundancy8 82.5%, redundancy8 17.5% |

### Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.846 | supportRecall5 85.0%, ndcg10 84.1%, allSupport5 70.0% |
| beir_scifact | nDCG@10 | 0.857 | ndcg10 85.7%, recall10 98.3%, mrr10 82.0% |
| longmemeval | nDCG@10 | 0.898 | sessionRecall5 92.9%, ndcg10 89.8%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.938 | ndcg10 93.8%, recall5 100.0%, mrr10 91.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.368 | allSupport5 12.5%, ndcg10 61.1%, supportRecall5 52.9% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.828 | themeCoverage8 86.0%, evidenceRecall8 86.0%, nonRedundancy8 76.3%, redundancy8 23.8% |

### Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x)

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `local-agent` · decomposer `local-agent` · concurrency 32

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.918 | supportRecall5 91.9%, ndcg10 91.6%, allSupport5 85.0% |
| beir_scifact | nDCG@10 | 0.850 | ndcg10 85.0%, recall10 98.3%, mrr10 81.1% |
| longmemeval | nDCG@10 | 0.895 | sessionRecall5 92.9%, ndcg10 89.5%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.938 | ndcg10 93.8%, recall5 100.0%, mrr10 91.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 52.9%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.517 | allSupport5 25.0%, ndcg10 78.5%, supportRecall5 68.8% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.868 | themeCoverage8 88.5%, evidenceRecall8 83.5%, nonRedundancy8 88.4%, redundancy8 11.6% |

## Multi-Hop & Synthesis Separation Block (D vs C)

Block composite = 100 × mean of whichever of `musique_2wiki`, `multihop_hidden_bridge` and `crossdoc_synthesis` the tier ran. `Δ vs C` is percentage points, `ratio` is `tier / C` on the [0,1] mean.

| Tier | Suites in block | Block composite | Δ vs C (pp) | Ratio vs C |
|---|---|---|---|---|
| **A** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 63.26 | -4.79 pts | 0.930 |
| **B** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 61.87 | -6.18 pts | 0.909 |
| **C** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 68.05 | 0.00 pts | 1.000 |
| **D** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 76.78 | +8.73 pts | 1.128 |

`multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).

## Per-hop-depth breakdown (2/3/4-hop)

| Tier | Suite | Hop depth | Queries | Score | AllSupport@5 | nDCG@10 |
|---|---|---|---|---|---|---|
| **A** | multihop_hidden_bridge | 3hop | 24 | 0.324 | 0.042 | 0.606 |
| **A** | multihop_hidden_bridge | 4hop | 16 | 0.222 | 0.000 | 0.443 |
| **A** | musique_2wiki | 2hop | 36 | 0.765 | 0.556 | 0.779 |
| **A** | musique_2wiki | 4hop | 4 | 0.747 | 0.250 | 0.807 |
| **B** | multihop_hidden_bridge | 3hop | 24 | 0.315 | 0.000 | 0.630 |
| **B** | multihop_hidden_bridge | 4hop | 16 | 0.251 | 0.000 | 0.502 |
| **B** | musique_2wiki | 2hop | 36 | 0.769 | 0.528 | 0.788 |
| **B** | musique_2wiki | 4hop | 4 | 0.785 | 0.250 | 0.821 |
| **C** | multihop_hidden_bridge | 3hop | 24 | 0.438 | 0.208 | 0.668 |
| **C** | multihop_hidden_bridge | 4hop | 16 | 0.263 | 0.000 | 0.525 |
| **C** | musique_2wiki | 2hop | 36 | 0.851 | 0.750 | 0.840 |
| **C** | musique_2wiki | 4hop | 4 | 0.801 | 0.250 | 0.852 |
| **D** | multihop_hidden_bridge | 3hop | 24 | 0.599 | 0.375 | 0.824 |
| **D** | multihop_hidden_bridge | 4hop | 16 | 0.394 | 0.063 | 0.726 |
| **D** | musique_2wiki | 2hop | 36 | 0.915 | 0.861 | 0.913 |
| **D** | musique_2wiki | 4hop | 4 | 0.942 | 0.750 | 0.947 |

## Per-synthesis-type breakdown

| Tier | Suite | Synthesis | Queries | Score | ThemeCoverage@8 | EvidenceRecall@8 | NonRedundancy@8 |
|---|---|---|---|---|---|---|---|
| **A** | crossdoc_synthesis | comparative | 10 | 0.800 | 0.775 | 0.775 | 0.850 |
| **A** | crossdoc_synthesis | causal_chain | 10 | 0.919 | 0.967 | 0.967 | 0.825 |
| **A** | crossdoc_synthesis | thematic_overview | 10 | 0.750 | 0.700 | 0.700 | 0.850 |
| **A** | crossdoc_synthesis | temporal_evolution | 10 | 0.938 | 1.000 | 1.000 | 0.813 |
| **B** | crossdoc_synthesis | comparative | 10 | 0.786 | 0.783 | 0.750 | 0.825 |
| **B** | crossdoc_synthesis | causal_chain | 10 | 0.826 | 0.833 | 0.833 | 0.813 |
| **B** | crossdoc_synthesis | thematic_overview | 10 | 0.779 | 0.767 | 0.733 | 0.838 |
| **B** | crossdoc_synthesis | temporal_evolution | 10 | 0.792 | 0.775 | 0.775 | 0.825 |
| **C** | crossdoc_synthesis | comparative | 10 | 0.797 | 0.833 | 0.833 | 0.725 |
| **C** | crossdoc_synthesis | causal_chain | 10 | 0.863 | 0.900 | 0.900 | 0.787 |
| **C** | crossdoc_synthesis | thematic_overview | 10 | 0.814 | 0.833 | 0.833 | 0.775 |
| **C** | crossdoc_synthesis | temporal_evolution | 10 | 0.838 | 0.875 | 0.875 | 0.762 |
| **D** | crossdoc_synthesis | comparative | 10 | 0.787 | 0.800 | 0.700 | 0.863 |
| **D** | crossdoc_synthesis | causal_chain | 10 | 0.882 | 0.900 | 0.833 | 0.912 |
| **D** | crossdoc_synthesis | thematic_overview | 10 | 0.936 | 0.933 | 0.900 | 0.975 |
| **D** | crossdoc_synthesis | temporal_evolution | 10 | 0.868 | 0.908 | 0.908 | 0.787 |

## Router escalation, fast vs escalated latency & abstentions

| Tier | Routed fast | Escalated | Escalation rate | Fast p50 | Matched C p50 | Fast / Matched C | Escalated p50 | Escalated p95 | Abstentions | Beyond-reachability abstentions |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 0.0% | 0.0 ms | — | — | 0.0 ms | 0.0 ms | 7 | 0 |
| **B** | 0 | 0 | 0.0% | 0.0 ms | — | — | 0.0 ms | 0.0 ms | 1 | 0 |
| **D** | 163 | 117 | 41.8% | 572.1 ms | 702.4 ms | 0.814 | 3362.2 ms | 4228.8 ms | 0 | 0 |

## Enriched graph richness (all suites, per tier)

| Tier | Entities | Typed entities | Relations | Typed relations | Beliefs | Community summaries | Subject mentions | Semantic-gain edges | Evidence links | Claim facets |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 3393 | 0 | 5913 | 0 | 0 | 0 | 23931 | 0 | 0 | 0 |
| **B** | 3393 | 0 | 5913 | 0 | 0 | 0 | 23931 | 0 | 0 | 0 |
| **C** | 3393 | 0 | 5913 | 0 | 0 | 0 | 23931 | 0 | 0 | 0 |
| **D** | 10864 | 8822 | 11240 | 5706 | 9877 | 153 | 23931 | 6503 | 1278 | 9725 |

## Model / token usage

| Tier | Embedded texts | Embed cache hits | Rerank calls | LLM calls | LLM in / out tokens | Decomposer calls | Heavy LLM calls | SG²RAG calls |
|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 396 | 0 | 0 / 0 | 0 | 0 | 0 |
| **B** | 0 | 0 | 393 | 0 | 0 / 0 | 0 | 0 | 0 |
| **C** | 2058 | 4 | 400 | 0 | 0 / 0 | 0 | 0 | 0 |
| **D** | 26705 | 3390 | 523 | 2913 | 3312321 / 1763510 | 301 | 301 | 836 |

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

Run embedding cache: 28742 unique vectors, 28763 texts embedded, 3394 cache hits.

## Notes

- Metrics are judge-free retrieval metrics: nDCG@10/5, Recall@k, MRR@10, All-Support@k, theme coverage, alias resolution and a governance gate.
- Tier A/B/C community-summary quality is 0 because those tiers run no LLM enrichment; it is measured, not assumed.
- Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it compares apples-to-apples with W27F; the all-suite composite adds `multihop_hidden_bridge` and `crossdoc_synthesis`.
- `multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).
- Tier D is byte-identical to Tier C where the confidence router keeps the fast path; escalations, Heavy Mode calls and provider errors are reported, never hidden behind the composite.
- Only model names are recorded — never a URL, host, IP or API key.
