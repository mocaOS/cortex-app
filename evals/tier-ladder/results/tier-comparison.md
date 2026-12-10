# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder

Live model roles · scale `standard` · generated 2026-01-01T00:00:00.000Z

All four tiers run the identical frozen slices. Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it stays apples-to-apples with `W27F`; all-suite composite adds the two Wave 28 suites. Delta is percentage points versus Tier A.

## Headline matrix

| Tier | Lights | Composite (5-core) | Composite (all suites) | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|---|---|---|---|
| **A** Basic (CPU Rerank, Zero Keys) | 🟢 Rerank (CPU) ⚪ Embeddings ⚪ LLM Graph | **71.32** | 67.33 | 0.00 pts | 19535 ms | 0 ms | 42.1 / 155.6 ms | 0 |
| **B** Improved (+ Dedicated GPU Reranker) | 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph | **76.13** | 70.03 | +4.81 pts | 16712 ms | 0 ms | 677.7 / 2124.2 ms | 0 |
| **C** Embeddings (+ Dense Neural Vectors + GPU Reranker) | 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph | **89.26** | 80.91 | +17.94 pts | 50361 ms | 0 ms | 584.8 / 1430.1 ms | 0 |
| **D** Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x) | **90.97** | 85.40 | +19.65 pts | 12120 ms | 814127 ms | 1063.5 / 3862.6 ms | 0 |

## Per-suite primary scores

| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance | multihop_hidden_bridge | crossdoc_synthesis |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **A** | 0.769 | 0.729 | 0.748 | 0.383 | 0.936 | 0.292 | 0.855 |
| **B** | 0.774 | 0.769 | 0.805 | 0.524 | 0.936 | 0.308 | 0.787 |
| **C** | 0.837 | 0.857 | 0.895 | 0.938 | 0.936 | 0.368 | 0.833 |
| **D** | 0.888 | 0.862 | 0.912 | 0.951 | 0.936 | 0.551 | 0.878 |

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
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.769 | supportRecall5 76.3%, ndcg10 77.6%, allSupport5 55.0% |
| beir_scifact | nDCG@10 | 0.729 | ndcg10 72.9%, recall10 88.0%, mrr10 70.3% |
| longmemeval | nDCG@10 | 0.748 | sessionRecall5 84.4%, ndcg10 74.8%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.383 | ndcg10 38.3%, recall5 53.3%, mrr10 33.3% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.292 | allSupport5 5.0%, ndcg10 53.4%, supportRecall5 45.6% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.855 | themeCoverage8 86.9%, evidenceRecall8 86.9%, nonRedundancy8 82.8%, redundancy8 17.2% |

### Tier B — Improved (+ Dedicated GPU Reranker)

Lights: 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph

Roles: embedder `cortex-ngram-hash-v2@256` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.774 | supportRecall5 76.3%, ndcg10 78.5%, allSupport5 52.5% |
| beir_scifact | nDCG@10 | 0.769 | ndcg10 76.9%, recall10 92.6%, mrr10 73.7% |
| longmemeval | nDCG@10 | 0.805 | sessionRecall5 89.4%, ndcg10 80.5%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.524 | ndcg10 52.4%, recall5 63.3%, mrr10 45.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 90.0%, aliasResolution5 95.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.308 | allSupport5 2.5%, ndcg10 59.1%, supportRecall5 47.1% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.787 | themeCoverage8 77.3%, evidenceRecall8 76.5%, nonRedundancy8 82.5%, redundancy8 17.5% |

### Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.837 | supportRecall5 83.8%, ndcg10 83.6%, allSupport5 67.5% |
| beir_scifact | nDCG@10 | 0.857 | ndcg10 85.7%, recall10 98.3%, mrr10 82.0% |
| longmemeval | nDCG@10 | 0.895 | sessionRecall5 92.9%, ndcg10 89.5%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.938 | ndcg10 93.8%, recall5 100.0%, mrr10 91.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.368 | allSupport5 10.0%, ndcg10 63.6%, supportRecall5 52.3% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.833 | themeCoverage8 86.9%, evidenceRecall8 86.0%, nonRedundancy8 76.9%, redundancy8 23.1% |

### Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x)

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `local-agent` · decomposer `local-agent` · concurrency 32

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.888 | supportRecall5 88.8%, ndcg10 88.8%, allSupport5 82.5% |
| beir_scifact | nDCG@10 | 0.862 | ndcg10 86.2%, recall10 98.3%, mrr10 82.7% |
| longmemeval | nDCG@10 | 0.912 | sessionRecall5 95.4%, ndcg10 91.2%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.951 | ndcg10 95.1%, recall5 100.0%, mrr10 93.3% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 52.5%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.551 | allSupport5 30.0%, ndcg10 80.2%, supportRecall5 74.6% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.878 | themeCoverage8 87.7%, evidenceRecall8 85.2%, nonRedundancy8 90.6%, redundancy8 9.4% |

## Multi-Hop & Synthesis Separation Block (D vs C)

Block composite = 100 × mean of whichever of `musique_2wiki`, `multihop_hidden_bridge` and `crossdoc_synthesis` the tier ran. `Δ vs C` is percentage points, `ratio` is `tier / C` on the [0,1] mean.

| Tier | Suites in block | Block composite | Δ vs C (pp) | Ratio vs C |
|---|---|---|---|---|
| **A** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 63.89 | -4.02 pts | 0.941 |
| **B** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 62.32 | -5.59 pts | 0.918 |
| **C** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 67.91 | 0.00 pts | 1.000 |
| **D** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 77.24 | +9.34 pts | 1.137 |

`multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).

## Per-hop-depth breakdown (2/3/4-hop)

| Tier | Suite | Hop depth | Queries | Score | AllSupport@5 | nDCG@10 |
|---|---|---|---|---|---|---|
| **A** | multihop_hidden_bridge | 3hop | 24 | 0.342 | 0.083 | 0.601 |
| **A** | multihop_hidden_bridge | 4hop | 16 | 0.218 | 0.000 | 0.435 |
| **A** | musique_2wiki | 2hop | 36 | 0.767 | 0.583 | 0.771 |
| **A** | musique_2wiki | 4hop | 4 | 0.785 | 0.250 | 0.821 |
| **B** | multihop_hidden_bridge | 3hop | 24 | 0.341 | 0.042 | 0.640 |
| **B** | multihop_hidden_bridge | 4hop | 16 | 0.259 | 0.000 | 0.518 |
| **B** | musique_2wiki | 2hop | 36 | 0.773 | 0.556 | 0.781 |
| **B** | musique_2wiki | 4hop | 4 | 0.785 | 0.250 | 0.821 |
| **C** | multihop_hidden_bridge | 3hop | 24 | 0.432 | 0.167 | 0.697 |
| **C** | multihop_hidden_bridge | 4hop | 16 | 0.272 | 0.000 | 0.544 |
| **C** | musique_2wiki | 2hop | 36 | 0.841 | 0.722 | 0.834 |
| **C** | musique_2wiki | 4hop | 4 | 0.801 | 0.250 | 0.852 |
| **D** | multihop_hidden_bridge | 3hop | 24 | 0.645 | 0.458 | 0.832 |
| **D** | multihop_hidden_bridge | 4hop | 16 | 0.411 | 0.063 | 0.759 |
| **D** | musique_2wiki | 2hop | 36 | 0.875 | 0.806 | 0.875 |
| **D** | musique_2wiki | 4hop | 4 | 1.000 | 1.000 | 1.000 |

## Per-synthesis-type breakdown

| Tier | Suite | Synthesis | Queries | Score | ThemeCoverage@8 | EvidenceRecall@8 | NonRedundancy@8 |
|---|---|---|---|---|---|---|---|
| **A** | crossdoc_synthesis | comparative | 10 | 0.818 | 0.808 | 0.808 | 0.838 |
| **A** | crossdoc_synthesis | causal_chain | 10 | 0.919 | 0.967 | 0.967 | 0.825 |
| **A** | crossdoc_synthesis | thematic_overview | 10 | 0.746 | 0.700 | 0.700 | 0.838 |
| **A** | crossdoc_synthesis | temporal_evolution | 10 | 0.938 | 1.000 | 1.000 | 0.813 |
| **B** | crossdoc_synthesis | comparative | 10 | 0.797 | 0.783 | 0.783 | 0.825 |
| **B** | crossdoc_synthesis | causal_chain | 10 | 0.822 | 0.833 | 0.833 | 0.800 |
| **B** | crossdoc_synthesis | thematic_overview | 10 | 0.779 | 0.767 | 0.733 | 0.838 |
| **B** | crossdoc_synthesis | temporal_evolution | 10 | 0.751 | 0.708 | 0.708 | 0.838 |
| **C** | crossdoc_synthesis | comparative | 10 | 0.801 | 0.833 | 0.833 | 0.738 |
| **C** | crossdoc_synthesis | causal_chain | 10 | 0.858 | 0.900 | 0.900 | 0.775 |
| **C** | crossdoc_synthesis | thematic_overview | 10 | 0.829 | 0.867 | 0.833 | 0.787 |
| **C** | crossdoc_synthesis | temporal_evolution | 10 | 0.842 | 0.875 | 0.875 | 0.775 |
| **D** | crossdoc_synthesis | comparative | 10 | 0.810 | 0.800 | 0.767 | 0.863 |
| **D** | crossdoc_synthesis | causal_chain | 10 | 0.911 | 0.900 | 0.833 | 1.000 |
| **D** | crossdoc_synthesis | thematic_overview | 10 | 0.917 | 0.900 | 0.900 | 0.950 |
| **D** | crossdoc_synthesis | temporal_evolution | 10 | 0.876 | 0.908 | 0.908 | 0.813 |

## Router escalation, fast vs escalated latency & abstentions

| Tier | Routed fast | Escalated | Escalation rate | Fast p50 | Matched C p50 | Fast / Matched C | Escalated p50 | Escalated p95 | Abstentions | Beyond-reachability abstentions |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 0.0% | 0.0 ms | — | — | 0.0 ms | 0.0 ms | 7 | 0 |
| **B** | 0 | 0 | 0.0% | 0.0 ms | — | — | 0.0 ms | 0.0 ms | 1 | 0 |
| **D** | 161 | 119 | 42.5% | 561.4 ms | 601.8 ms | 0.933 | 3136.3 ms | 4302.2 ms | 0 | 0 |

## Tier D enrichment receipts (per tier, with numerators and denominators)

`--profile fast|full` is a deprecated no-op: every Tier D run uses the single compact pipeline (chunksPerCall / maxBatchChars / retireAutoScaffolding recorded below). `graphComplete` is `(enrichedEvidence + skippedLowSignalEvidence) / activeEvidence`; a `skipped_low_signal` stub is terminal but never counted as enriched.

| Tier | Pipeline | chunksPerCall | maxWindowChars | retire scaffolding | Enrich wall-clock | LLM calls | Output tokens / chunk | Chunks / minute | skippedLowSignal | graphComplete |
|---|---|---|---|---|---|---|---|---|---|---|
| **D** | tier-d-unified | 12 | 14000 | on | 814.1 s | 1252 | 406.3 | 129.9 | 13 | true (1763 enriched + 13 skipped / 1776) |

| Tier | Chunks total | Processed | Skipped | Skipped low-signal | Skipped already-enriched | Failed | Input tokens | Output tokens |
|---|---|---|---|---|---|---|---|---|
| **D** | 1776 | 1763 | 13 | 13 | 0 | 0 | 2361946 | 716334 |

## Enriched graph richness (all suites, per tier)

| Tier | Entities | Typed entities | Relations | Typed relations | Beliefs | Community summaries | Subject mentions | Semantic-gain edges | Evidence links | Claim facets |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **B** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **C** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **D** | 6549 | 5836 | 5641 | 2594 | 3475 | 126 | 33440 | 6501 | 1388 | 3342 |

## Model / token usage

| Tier | Embedded texts | Embed cache hits | Rerank calls | LLM calls | LLM in / out tokens | Decomposer calls | Heavy LLM calls | SG²RAG calls |
|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 402 | 0 | 0 / 0 | 0 | 0 | 0 |
| **B** | 0 | 0 | 399 | 0 | 0 / 0 | 0 | 0 | 0 |
| **C** | 2058 | 4 | 406 | 0 | 0 / 0 | 0 | 0 | 0 |
| **D** | 12457 | 3437 | 526 | 1252 | 2361946 / 716334 | 300 | 300 | 836 |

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

Run embedding cache: 14497 unique vectors, 14515 texts embedded, 3441 cache hits.

## Notes

- Metrics are judge-free retrieval metrics: nDCG@10/5, Recall@k, MRR@10, All-Support@k, theme coverage, alias resolution and a governance gate.
- Tier A/B/C community-summary quality is 0 because those tiers run no LLM enrichment; it is measured, not assumed.
- Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it compares apples-to-apples with W27F; the all-suite composite adds `multihop_hidden_bridge` and `crossdoc_synthesis`.
- `multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).
- Tier D is byte-identical to Tier C where the confidence router keeps the fast path; escalations, Heavy Mode calls and provider errors are reported, never hidden behind the composite.
- Only model names are recorded — never a URL, host, IP or API key.
