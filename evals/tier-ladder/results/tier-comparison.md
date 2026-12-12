# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder

Live model roles · scale `standard` · generated 2026-01-01T00:00:00.000Z

All four tiers run the identical frozen slices. Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it stays apples-to-apples with `W27F`; all-suite composite adds the two Wave 28 suites. Delta is percentage points versus Tier A.

## Headline matrix

| Tier | Lights | Composite (5-core) | Composite (all suites) | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|---|---|---|---|
| **A** Basic (CPU Rerank, Zero Keys) | 🟢 Rerank (CPU) ⚪ Embeddings ⚪ LLM Graph | **72.71** | 67.59 | 0.00 pts | 16404 ms | 0 ms | 42.9 / 299.8 ms | 0 |
| **B** Improved (+ Dedicated GPU Reranker) | 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph | **75.79** | 69.97 | +3.08 pts | 16228 ms | 0 ms | 782.3 / 2170.0 ms | 0 |
| **C** Embeddings (+ Dense Neural Vectors + GPU Reranker) | 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph | **89.61** | 81.37 | +16.90 pts | 45711 ms | 0 ms | 597.4 / 1411.4 ms | 0 |
| **D** Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x) | **93.39** | 88.35 | +20.68 pts | 11546 ms | 526512 ms | 1231.7 / 5902.1 ms | 0 |

## Per-suite primary scores

| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance | multihop_hidden_bridge | crossdoc_synthesis |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **A** | 0.766 | 0.743 | 0.762 | 0.428 | 0.936 | 0.252 | 0.844 |
| **B** | 0.773 | 0.739 | 0.828 | 0.527 | 0.922 | 0.302 | 0.806 |
| **C** | 0.820 | 0.858 | 0.891 | 0.975 | 0.936 | 0.369 | 0.847 |
| **D** | 0.911 | 0.921 | 0.909 | 0.975 | 0.953 | 0.650 | 0.865 |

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
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.773 | supportRecall5 76.3%, ndcg10 78.4%, allSupport5 52.5% |
| beir_scifact | nDCG@10 | 0.739 | ndcg10 73.9%, recall10 92.1%, mrr10 69.8% |
| longmemeval | nDCG@10 | 0.828 | sessionRecall5 89.4%, ndcg10 82.8%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.527 | ndcg10 52.7%, recall5 63.3%, mrr10 46.2% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.922 | themeCoverage8 90.0%, aliasResolution5 95.0%, communitySummaryQuality 0.0%, contestedSurfaced 83.3%, governanceGate 91.7% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.302 | allSupport5 2.5%, ndcg10 58.0%, supportRecall5 46.9% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.806 | themeCoverage8 80.2%, evidenceRecall8 79.4%, nonRedundancy8 82.2%, redundancy8 17.8% |

### Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.820 | supportRecall5 80.0%, ndcg10 83.9%, allSupport5 60.0% |
| beir_scifact | nDCG@10 | 0.858 | ndcg10 85.8%, recall10 98.3%, mrr10 82.5% |
| longmemeval | nDCG@10 | 0.891 | sessionRecall5 94.2%, ndcg10 89.1%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.975 | ndcg10 97.5%, recall5 100.0%, mrr10 96.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.369 | allSupport5 12.5%, ndcg10 61.3%, supportRecall5 50.8% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.847 | themeCoverage8 87.7%, evidenceRecall8 86.9%, nonRedundancy8 79.4%, redundancy8 20.6% |

### Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x)

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `local-agent` · decomposer `local-agent` · concurrency 32

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.911 | supportRecall5 91.3%, ndcg10 90.9%, allSupport5 87.5% |
| beir_scifact | nDCG@10 | 0.921 | ndcg10 92.1%, recall10 98.3%, mrr10 90.3% |
| longmemeval | nDCG@10 | 0.909 | sessionRecall5 94.2%, ndcg10 90.9%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.975 | ndcg10 97.5%, recall5 100.0%, mrr10 96.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.953 | themeCoverage8 100.0%, aliasResolution5 90.0%, communitySummaryQuality 53.8%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.650 | allSupport5 45.0%, ndcg10 84.9%, supportRecall5 78.5% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.865 | themeCoverage8 88.5%, evidenceRecall8 83.5%, nonRedundancy8 87.5%, redundancy8 12.5% |

## Multi-Hop & Synthesis Separation Block (D vs C)

Block composite = 100 × mean of whichever of `musique_2wiki`, `multihop_hidden_bridge` and `crossdoc_synthesis` the tier ran. `Δ vs C` is percentage points, `ratio` is `tier / C` on the [0,1] mean.

| Tier | Suites in block | Block composite | Δ vs C (pp) | Ratio vs C |
|---|---|---|---|---|
| **A** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 62.05 | -5.78 pts | 0.915 |
| **B** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 62.71 | -5.13 pts | 0.924 |
| **C** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 67.84 | 0.00 pts | 1.000 |
| **D** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 80.85 | +13.01 pts | 1.192 |

`multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).

## Per-hop-depth breakdown (2/3/4-hop)

| Tier | Suite | Hop depth | Queries | Score | AllSupport@5 | nDCG@10 |
|---|---|---|---|---|---|---|
| **A** | multihop_hidden_bridge | 3hop | 24 | 0.271 | 0.000 | 0.541 |
| **A** | multihop_hidden_bridge | 4hop | 16 | 0.224 | 0.000 | 0.448 |
| **A** | musique_2wiki | 2hop | 36 | 0.763 | 0.583 | 0.763 |
| **A** | musique_2wiki | 4hop | 4 | 0.785 | 0.250 | 0.821 |
| **B** | multihop_hidden_bridge | 3hop | 24 | 0.338 | 0.042 | 0.634 |
| **B** | multihop_hidden_bridge | 4hop | 16 | 0.249 | 0.000 | 0.498 |
| **B** | musique_2wiki | 2hop | 36 | 0.772 | 0.556 | 0.779 |
| **B** | musique_2wiki | 4hop | 4 | 0.785 | 0.250 | 0.821 |
| **C** | multihop_hidden_bridge | 3hop | 24 | 0.446 | 0.208 | 0.684 |
| **C** | multihop_hidden_bridge | 4hop | 16 | 0.253 | 0.000 | 0.507 |
| **C** | musique_2wiki | 2hop | 36 | 0.822 | 0.639 | 0.838 |
| **C** | musique_2wiki | 4hop | 4 | 0.801 | 0.250 | 0.852 |
| **D** | multihop_hidden_bridge | 3hop | 24 | 0.676 | 0.500 | 0.852 |
| **D** | multihop_hidden_bridge | 4hop | 16 | 0.611 | 0.375 | 0.846 |
| **D** | musique_2wiki | 2hop | 36 | 0.901 | 0.861 | 0.900 |
| **D** | musique_2wiki | 4hop | 4 | 0.994 | 1.000 | 0.989 |

## Per-synthesis-type breakdown

| Tier | Suite | Synthesis | Queries | Score | ThemeCoverage@8 | EvidenceRecall@8 | NonRedundancy@8 |
|---|---|---|---|---|---|---|---|
| **A** | crossdoc_synthesis | comparative | 10 | 0.814 | 0.808 | 0.808 | 0.825 |
| **A** | crossdoc_synthesis | causal_chain | 10 | 0.915 | 0.967 | 0.967 | 0.813 |
| **A** | crossdoc_synthesis | thematic_overview | 10 | 0.835 | 0.833 | 0.833 | 0.838 |
| **A** | crossdoc_synthesis | temporal_evolution | 10 | 0.813 | 0.800 | 0.800 | 0.838 |
| **B** | crossdoc_synthesis | comparative | 10 | 0.801 | 0.808 | 0.808 | 0.787 |
| **B** | crossdoc_synthesis | causal_chain | 10 | 0.808 | 0.800 | 0.800 | 0.825 |
| **B** | crossdoc_synthesis | thematic_overview | 10 | 0.819 | 0.833 | 0.800 | 0.825 |
| **B** | crossdoc_synthesis | temporal_evolution | 10 | 0.794 | 0.767 | 0.767 | 0.850 |
| **C** | crossdoc_synthesis | comparative | 10 | 0.818 | 0.833 | 0.833 | 0.787 |
| **C** | crossdoc_synthesis | causal_chain | 10 | 0.858 | 0.900 | 0.900 | 0.775 |
| **C** | crossdoc_synthesis | thematic_overview | 10 | 0.846 | 0.867 | 0.833 | 0.838 |
| **C** | crossdoc_synthesis | temporal_evolution | 10 | 0.864 | 0.908 | 0.908 | 0.775 |
| **D** | crossdoc_synthesis | comparative | 10 | 0.842 | 0.900 | 0.800 | 0.825 |
| **D** | crossdoc_synthesis | causal_chain | 10 | 0.901 | 0.900 | 0.867 | 0.938 |
| **D** | crossdoc_synthesis | thematic_overview | 10 | 0.858 | 0.833 | 0.767 | 0.975 |
| **D** | crossdoc_synthesis | temporal_evolution | 10 | 0.860 | 0.908 | 0.908 | 0.762 |

## Router escalation, fast vs escalated latency & abstentions

| Tier | Routed fast | Escalated | Escalation rate | Fast p50 | Matched C p50 | Fast / Matched C | Escalated p50 | Escalated p95 | Abstentions | Beyond-reachability abstentions |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 0.0% | 0.0 ms | — | — | 0.0 ms | 0.0 ms | 4 | 0 |
| **D** | 117 | 163 | 58.2% | 399.4 ms | 393.2 ms | 1.016 | 3365.1 ms | 6277.9 ms | 0 | 0 |

## Tier D enrichment receipts (per tier, with numerators and denominators)

`--profile fast|full` is a deprecated no-op: every Tier D run uses the single compact pipeline (chunksPerCall / maxBatchChars / retireAutoScaffolding recorded below). `graphComplete` is `(enrichedEvidence + skippedLowSignalEvidence) / activeEvidence`; a `skipped_low_signal` stub is terminal but never counted as enriched.

| Tier | Pipeline | chunksPerCall | maxWindowChars | retire scaffolding | Enrich wall-clock | LLM calls | Output tokens / chunk | Chunks / minute | skippedLowSignal | graphComplete |
|---|---|---|---|---|---|---|---|---|---|---|
| **D** | tier-d-unified | 12 | 14000 | on | 526.5 s | 580 | 248.8 | 200.9 | 13 | true (1763 enriched + 13 skipped / 1776) |

| Tier | Chunks total | Processed | Skipped | Skipped low-signal | Skipped already-enriched | Failed | Input tokens | Output tokens |
|---|---|---|---|---|---|---|---|---|
| **D** | 1776 | 1763 | 13 | 13 | 0 | 0 | 1343402 | 438633 |

### Per-phase call receipts (Wave 34)

`bisections` counts batches split after a failed or partly salvaged answer, `salvaged` counts answers recovered from truncated JSON. `SG²RAG deterministic pairs` is a CPU-work receipt (zero sockets), `SG²RAG LLM calls` the compact digest adjudication only.

| Tier | Extraction calls | Bisections | Salvaged answers | SG²RAG LLM calls | SG²RAG deterministic pairs | Community calls |
|---|---|---|---|---|---|---|
| **D** | 540 | 3 | 1 | 5 | 6478 | 35 |

### Wave 36 efficiency ledger (zero-token levers + cache telemetry)

`wire` answers use the indexed `cortex/extract-wire@1` form; `wire rejected` were demoted and retried; `claim-algebra` / `join-key` links and `value claims` are zero-LLM work; `cached prompt tokens` is what the provider served from its prefix cache (— when unreported). Phase timings are `performance.now()` observations.

| Tier | Wire answers | Legacy answers | Wire rejected | Quotes dropped | Claim-algebra links | Join-key links | Value claims added | Cached prompt tokens | Extract ms | Consolidate ms | Vectorize ms | SG²RAG ms | Communities ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **D** | 527 | 9 | 4 | 4 | 1086 | 582 | 1016 | 828 | 383685.9 | 43614.4 | 37113.8 | 16727.2 | 44232.6 |

## Enriched graph richness (all suites, per tier)

| Tier | Entities | Typed entities | Relations | Typed relations | Beliefs | Community summaries | Subject mentions | Semantic-gain edges | Evidence links | Claim facets |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **B** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **C** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **D** | 6852 | 6187 | 8705 | 4278 | 6315 | 139 | 33440 | 6511 | 5420 | 6181 |

## Model / token usage

| Tier | Embedded texts | Embed cache hits | Rerank calls | LLM calls | LLM in / out tokens | Decomposer calls | Heavy LLM calls | SG²RAG calls |
|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 412 | 0 | 0 / 0 | 0 | 0 | 0 |
| **B** | 0 | 0 | 395 | 0 | 0 / 0 | 0 | 0 | 0 |
| **C** | 2058 | 7 | 403 | 0 | 0 / 0 | 0 | 0 | 0 |
| **D** | 16715 | 2211 | 530 | 580 | 1343402 / 438633 | 463 | 463 | 5 |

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

Run embedding cache: 18756 unique vectors, 18773 texts embedded, 2218 cache hits.

## Notes

- Metrics are judge-free retrieval metrics: nDCG@10/5, Recall@k, MRR@10, All-Support@k, theme coverage, alias resolution and a governance gate.
- Tier A/B/C community-summary quality is 0 because those tiers run no LLM enrichment; it is measured, not assumed.
- Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it compares apples-to-apples with W27F; the all-suite composite adds `multihop_hidden_bridge` and `crossdoc_synthesis`.
- `multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).
- Tier D is byte-identical to Tier C where the confidence router keeps the fast path; escalations, Heavy Mode calls and provider errors are reported, never hidden behind the composite.
- Only model names are recorded — never a URL, host, IP or API key.
