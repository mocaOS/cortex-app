# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder

Live model roles · scale `standard` · generated 2026-01-01T00:00:00.000Z

All four tiers run the identical frozen slices. Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it stays apples-to-apples with `W27F`; all-suite composite adds the two Wave 28 suites. Delta is percentage points versus Tier A.

## Headline matrix

| Tier | Lights | Composite (5-core) | Composite (all suites) | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|---|---|---|---|
| **A** Basic (CPU Rerank, Zero Keys) | 🟢 Rerank (CPU) ⚪ Embeddings ⚪ LLM Graph | **71.37** | 67.46 | 0.00 pts | 7321 ms | 0 ms | 32.8 / 177.9 ms | 0 |
| **B** Improved (+ Dedicated GPU Reranker) | 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph | **76.70** | 69.80 | +5.33 pts | 7416 ms | 0 ms | 675.3 / 2146.1 ms | 0 |
| **C** Embeddings (+ Dense Neural Vectors + GPU Reranker) | 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph | **88.95** | 80.66 | +17.58 pts | 40216 ms | 0 ms | 567.6 / 1332.3 ms | 0 |
| **D** Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (16x) | **91.07** | 85.00 | +19.70 pts | 6409 ms | 1956168 ms | 1085.2 / 3814.8 ms | 0 |

## Per-suite primary scores

| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance | multihop_hidden_bridge | crossdoc_synthesis |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **A** | 0.763 | 0.724 | 0.749 | 0.383 | 0.950 | 0.303 | 0.851 |
| **B** | 0.770 | 0.791 | 0.833 | 0.504 | 0.936 | 0.278 | 0.773 |
| **C** | 0.811 | 0.861 | 0.900 | 0.938 | 0.936 | 0.361 | 0.837 |
| **D** | 0.917 | 0.861 | 0.901 | 0.938 | 0.936 | 0.558 | 0.839 |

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
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.763 | supportRecall5 74.4%, ndcg10 78.2%, allSupport5 50.0% |
| beir_scifact | nDCG@10 | 0.724 | ndcg10 72.4%, recall10 88.4%, mrr10 68.9% |
| longmemeval | nDCG@10 | 0.749 | sessionRecall5 86.9%, ndcg10 74.9%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.383 | ndcg10 38.3%, recall5 53.3%, mrr10 33.3% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.950 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 100.0%, governanceGate 100.0% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.303 | allSupport5 5.0%, ndcg10 55.6%, supportRecall5 50.0% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.851 | themeCoverage8 86.0%, evidenceRecall8 85.2%, nonRedundancy8 84.1%, redundancy8 15.9% |

### Tier B — Improved (+ Dedicated GPU Reranker)

Lights: 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph

Roles: embedder `cortex-ngram-hash-v2@256` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.770 | supportRecall5 75.0%, ndcg10 79.1%, allSupport5 50.0% |
| beir_scifact | nDCG@10 | 0.791 | ndcg10 79.1%, recall10 93.3%, mrr10 76.0% |
| longmemeval | nDCG@10 | 0.833 | sessionRecall5 91.9%, ndcg10 83.3%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.504 | ndcg10 50.4%, recall5 63.3%, mrr10 44.2% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 90.0%, aliasResolution5 95.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.278 | allSupport5 0.0%, ndcg10 55.7%, supportRecall5 46.9% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.773 | themeCoverage8 76.0%, evidenceRecall8 72.7%, nonRedundancy8 83.1%, redundancy8 16.9% |

### Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.811 | supportRecall5 80.0%, ndcg10 82.3%, allSupport5 60.0% |
| beir_scifact | nDCG@10 | 0.861 | ndcg10 86.1%, recall10 98.3%, mrr10 82.6% |
| longmemeval | nDCG@10 | 0.900 | sessionRecall5 95.4%, ndcg10 90.0%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.938 | ndcg10 93.8%, recall5 100.0%, mrr10 91.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.361 | allSupport5 10.0%, ndcg10 62.3%, supportRecall5 53.3% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.837 | themeCoverage8 87.7%, evidenceRecall8 86.9%, nonRedundancy8 76.6%, redundancy8 23.4% |

### Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (16x)

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `local-agent` · decomposer `local-agent` · concurrency 16

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.917 | supportRecall5 92.5%, ndcg10 90.9%, allSupport5 85.0% |
| beir_scifact | nDCG@10 | 0.861 | ndcg10 86.1%, recall10 98.3%, mrr10 82.7% |
| longmemeval | nDCG@10 | 0.901 | sessionRecall5 95.4%, ndcg10 90.1%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.938 | ndcg10 93.8%, recall5 100.0%, mrr10 91.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 61.8%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.558 | allSupport5 32.5%, ndcg10 79.1%, supportRecall5 72.3% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.839 | themeCoverage8 84.4%, evidenceRecall8 79.4%, nonRedundancy8 87.8%, redundancy8 12.2% |

## Multi-Hop & Synthesis Separation Block (D vs C)

Block composite = 100 × mean of whichever of `musique_2wiki`, `multihop_hidden_bridge` and `crossdoc_synthesis` the tier ran. `Δ vs C` is percentage points, `ratio` is `tier / C` on the [0,1] mean.

| Tier | Suites in block | Block composite | Δ vs C (pp) | Ratio vs C |
|---|---|---|---|---|
| **A** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 63.89 | -3.11 pts | 0.954 |
| **B** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 60.72 | -6.28 pts | 0.906 |
| **C** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 67.00 | 0.00 pts | 1.000 |
| **D** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 77.12 | +10.12 pts | 1.151 |

`multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).

## Per-hop-depth breakdown (2/3/4-hop)

| Tier | Suite | Hop depth | Queries | Score | AllSupport@5 | nDCG@10 |
|---|---|---|---|---|---|---|
| **A** | multihop_hidden_bridge | 3hop | 24 | 0.349 | 0.083 | 0.616 |
| **A** | multihop_hidden_bridge | 4hop | 16 | 0.233 | 0.000 | 0.466 |
| **A** | musique_2wiki | 2hop | 36 | 0.765 | 0.556 | 0.779 |
| **A** | musique_2wiki | 4hop | 4 | 0.747 | 0.000 | 0.807 |
| **B** | multihop_hidden_bridge | 3hop | 24 | 0.300 | 0.000 | 0.599 |
| **B** | multihop_hidden_bridge | 4hop | 16 | 0.247 | 0.000 | 0.493 |
| **B** | musique_2wiki | 2hop | 36 | 0.769 | 0.528 | 0.788 |
| **B** | musique_2wiki | 4hop | 4 | 0.785 | 0.250 | 0.821 |
| **C** | multihop_hidden_bridge | 3hop | 24 | 0.425 | 0.167 | 0.683 |
| **C** | multihop_hidden_bridge | 4hop | 16 | 0.266 | 0.000 | 0.533 |
| **C** | musique_2wiki | 2hop | 36 | 0.813 | 0.639 | 0.820 |
| **C** | musique_2wiki | 4hop | 4 | 0.801 | 0.250 | 0.852 |
| **D** | multihop_hidden_bridge | 3hop | 24 | 0.678 | 0.500 | 0.856 |
| **D** | multihop_hidden_bridge | 4hop | 16 | 0.378 | 0.063 | 0.693 |
| **D** | musique_2wiki | 2hop | 36 | 0.919 | 0.889 | 0.908 |
| **D** | musique_2wiki | 4hop | 4 | 0.895 | 0.500 | 0.916 |

## Per-synthesis-type breakdown

| Tier | Suite | Synthesis | Queries | Score | ThemeCoverage@8 | EvidenceRecall@8 | NonRedundancy@8 |
|---|---|---|---|---|---|---|---|
| **A** | crossdoc_synthesis | comparative | 10 | 0.822 | 0.808 | 0.808 | 0.850 |
| **A** | crossdoc_synthesis | causal_chain | 10 | 0.915 | 0.967 | 0.967 | 0.813 |
| **A** | crossdoc_synthesis | thematic_overview | 10 | 0.729 | 0.667 | 0.633 | 0.887 |
| **A** | crossdoc_synthesis | temporal_evolution | 10 | 0.938 | 1.000 | 1.000 | 0.813 |
| **B** | crossdoc_synthesis | comparative | 10 | 0.772 | 0.775 | 0.742 | 0.800 |
| **B** | crossdoc_synthesis | causal_chain | 10 | 0.815 | 0.833 | 0.800 | 0.813 |
| **B** | crossdoc_synthesis | thematic_overview | 10 | 0.749 | 0.700 | 0.633 | 0.912 |
| **B** | crossdoc_synthesis | temporal_evolution | 10 | 0.756 | 0.733 | 0.733 | 0.800 |
| **C** | crossdoc_synthesis | comparative | 10 | 0.828 | 0.867 | 0.867 | 0.750 |
| **C** | crossdoc_synthesis | causal_chain | 10 | 0.881 | 0.933 | 0.933 | 0.775 |
| **C** | crossdoc_synthesis | thematic_overview | 10 | 0.818 | 0.833 | 0.833 | 0.787 |
| **C** | crossdoc_synthesis | temporal_evolution | 10 | 0.822 | 0.875 | 0.842 | 0.750 |
| **D** | crossdoc_synthesis | comparative | 10 | 0.803 | 0.800 | 0.733 | 0.875 |
| **D** | crossdoc_synthesis | causal_chain | 10 | 0.817 | 0.800 | 0.700 | 0.950 |
| **D** | crossdoc_synthesis | thematic_overview | 10 | 0.867 | 0.867 | 0.833 | 0.900 |
| **D** | crossdoc_synthesis | temporal_evolution | 10 | 0.868 | 0.908 | 0.908 | 0.787 |

## Router escalation, fast vs escalated latency & abstentions

| Tier | Routed fast | Escalated | Escalation rate | Fast p50 | Matched C p50 | Fast / Matched C | Escalated p50 | Escalated p95 | Abstentions | Beyond-reachability abstentions |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 0.0% | 0.0 ms | — | — | 0.0 ms | 0.0 ms | 7 | 0 |
| **B** | 0 | 0 | 0.0% | 0.0 ms | — | — | 0.0 ms | 0.0 ms | 1 | 0 |
| **D** | 164 | 116 | 41.4% | 571.2 ms | 584.0 ms | 0.978 | 3155.9 ms | 4147.2 ms | 0 | 0 |

## Enriched graph richness (all suites, per tier)

| Tier | Entities | Typed entities | Relations | Typed relations | Beliefs | Community summaries | Subject mentions | Semantic-gain edges | Evidence links | Claim facets |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 3454 | 0 | 6207 | 0 | 0 | 0 | 26367 | 0 | 0 | 0 |
| **B** | 3454 | 0 | 6207 | 0 | 0 | 0 | 26367 | 0 | 0 | 0 |
| **C** | 3454 | 0 | 6207 | 0 | 0 | 0 | 26367 | 0 | 0 | 0 |
| **D** | 11233 | 9091 | 11748 | 5849 | 10005 | 156 | 26367 | 6503 | 1302 | 9809 |

## Model / token usage

| Tier | Embedded texts | Embed cache hits | Rerank calls | LLM calls | LLM in / out tokens | Decomposer calls | Heavy LLM calls | SG²RAG calls |
|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 403 | 0 | 0 / 0 | 0 | 0 | 0 |
| **B** | 0 | 0 | 397 | 0 | 0 / 0 | 0 | 0 | 0 |
| **C** | 2055 | 4 | 398 | 0 | 0 / 0 | 0 | 0 | 0 |
| **D** | 27209 | 3362 | 522 | 2917 | 3318306 / 1780450 | 298 | 298 | 836 |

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

Run embedding cache: 29243 unique vectors, 29264 texts embedded, 3366 cache hits.

## Notes

- Metrics are judge-free retrieval metrics: nDCG@10/5, Recall@k, MRR@10, All-Support@k, theme coverage, alias resolution and a governance gate.
- Tier A/B/C community-summary quality is 0 because those tiers run no LLM enrichment; it is measured, not assumed.
- Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it compares apples-to-apples with W27F; the all-suite composite adds `multihop_hidden_bridge` and `crossdoc_synthesis`.
- `multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).
- Tier D is byte-identical to Tier C where the confidence router keeps the fast path; escalations, Heavy Mode calls and provider errors are reported, never hidden behind the composite.
- Only model names are recorded — never a URL, host, IP or API key.
