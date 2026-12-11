# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder

Live model roles · scale `standard` · generated 2026-01-01T00:00:00.000Z

All four tiers run the identical frozen slices. Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it stays apples-to-apples with `W27F`; all-suite composite adds the two Wave 28 suites. Delta is percentage points versus Tier A.

## Headline matrix

| Tier | Lights | Composite (5-core) | Composite (all suites) | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|---|---|---|---|
| **A** Basic (CPU Rerank, Zero Keys) | 🟢 Rerank (CPU) ⚪ Embeddings ⚪ LLM Graph | **72.62** | 67.54 | 0.00 pts | 20679 ms | 0 ms | 54.6 / 315.0 ms | 0 |
| **B** Improved (+ Dedicated GPU Reranker) | 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph | **76.08** | 69.82 | +3.46 pts | 16485 ms | 0 ms | 796.3 / 2213.7 ms | 0 |
| **C** Embeddings (+ Dense Neural Vectors + GPU Reranker) | 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph | **89.19** | 80.67 | +16.57 pts | 48668 ms | 0 ms | 611.4 / 1441.2 ms | 0 |
| **D** Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x) | **91.62** | 85.69 | +19.00 pts | 13847 ms | 555957 ms | 1066.1 / 6210.8 ms | 0 |

## Per-suite primary scores

| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance | multihop_hidden_bridge | crossdoc_synthesis |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **A** | 0.765 | 0.737 | 0.764 | 0.428 | 0.936 | 0.252 | 0.845 |
| **B** | 0.767 | 0.787 | 0.816 | 0.520 | 0.912 | 0.288 | 0.795 |
| **C** | 0.838 | 0.857 | 0.890 | 0.938 | 0.936 | 0.344 | 0.843 |
| **D** | 0.919 | 0.864 | 0.909 | 0.920 | 0.969 | 0.544 | 0.873 |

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
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.767 | supportRecall5 75.0%, ndcg10 78.5%, allSupport5 50.0% |
| beir_scifact | nDCG@10 | 0.787 | ndcg10 78.7%, recall10 90.8%, mrr10 76.5% |
| longmemeval | nDCG@10 | 0.816 | sessionRecall5 89.4%, ndcg10 81.6%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.520 | ndcg10 52.0%, recall5 63.3%, mrr10 44.1% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.912 | themeCoverage8 90.0%, aliasResolution5 90.0%, communitySummaryQuality 0.0%, contestedSurfaced 87.5%, governanceGate 93.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.288 | allSupport5 0.0%, ndcg10 57.7%, supportRecall5 45.2% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.795 | themeCoverage8 79.4%, evidenceRecall8 78.5%, nonRedundancy8 80.6%, redundancy8 19.4% |

### Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.838 | supportRecall5 85.0%, ndcg10 82.5%, allSupport5 70.0% |
| beir_scifact | nDCG@10 | 0.857 | ndcg10 85.7%, recall10 98.3%, mrr10 82.2% |
| longmemeval | nDCG@10 | 0.890 | sessionRecall5 92.1%, ndcg10 89.0%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.938 | ndcg10 93.8%, recall5 100.0%, mrr10 91.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.344 | allSupport5 7.5%, ndcg10 61.2%, supportRecall5 50.2% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.843 | themeCoverage8 87.7%, evidenceRecall8 86.9%, nonRedundancy8 78.4%, redundancy8 21.6% |

### Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x)

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `local-agent` · decomposer `local-agent` · concurrency 32

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.919 | supportRecall5 93.1%, ndcg10 90.8%, allSupport5 87.5% |
| beir_scifact | nDCG@10 | 0.864 | ndcg10 86.4%, recall10 98.3%, mrr10 83.2% |
| longmemeval | nDCG@10 | 0.909 | sessionRecall5 94.2%, ndcg10 90.9%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.920 | ndcg10 92.0%, recall5 100.0%, mrr10 89.2% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.969 | themeCoverage8 100.0%, aliasResolution5 95.0%, communitySummaryQuality 55.3%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.544 | allSupport5 30.0%, ndcg10 78.9%, supportRecall5 68.5% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.873 | themeCoverage8 88.5%, evidenceRecall8 86.0%, nonRedundancy8 87.2%, redundancy8 12.8% |

## Multi-Hop & Synthesis Separation Block (D vs C)

Block composite = 100 × mean of whichever of `musique_2wiki`, `multihop_hidden_bridge` and `crossdoc_synthesis` the tier ran. `Δ vs C` is percentage points, `ratio` is `tier / C` on the [0,1] mean.

| Tier | Suites in block | Block composite | Δ vs C (pp) | Ratio vs C |
|---|---|---|---|---|
| **A** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 62.07 | -5.41 pts | 0.920 |
| **B** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 61.70 | -5.78 pts | 0.914 |
| **C** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 67.49 | 0.00 pts | 1.000 |
| **D** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 77.88 | +10.39 pts | 1.154 |

`multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).

## Per-hop-depth breakdown (2/3/4-hop)

| Tier | Suite | Hop depth | Queries | Score | AllSupport@5 | nDCG@10 |
|---|---|---|---|---|---|---|
| **A** | multihop_hidden_bridge | 3hop | 24 | 0.271 | 0.000 | 0.541 |
| **A** | multihop_hidden_bridge | 4hop | 16 | 0.224 | 0.000 | 0.448 |
| **A** | musique_2wiki | 2hop | 36 | 0.763 | 0.583 | 0.762 |
| **A** | musique_2wiki | 4hop | 4 | 0.785 | 0.250 | 0.821 |
| **B** | multihop_hidden_bridge | 3hop | 24 | 0.314 | 0.000 | 0.628 |
| **B** | multihop_hidden_bridge | 4hop | 16 | 0.250 | 0.000 | 0.500 |
| **B** | musique_2wiki | 2hop | 36 | 0.765 | 0.528 | 0.781 |
| **B** | musique_2wiki | 4hop | 4 | 0.785 | 0.250 | 0.821 |
| **C** | multihop_hidden_bridge | 3hop | 24 | 0.395 | 0.125 | 0.665 |
| **C** | multihop_hidden_bridge | 4hop | 16 | 0.266 | 0.000 | 0.533 |
| **C** | musique_2wiki | 2hop | 36 | 0.842 | 0.750 | 0.822 |
| **C** | musique_2wiki | 4hop | 4 | 0.801 | 0.250 | 0.852 |
| **D** | multihop_hidden_bridge | 3hop | 24 | 0.622 | 0.417 | 0.827 |
| **D** | multihop_hidden_bridge | 4hop | 16 | 0.428 | 0.125 | 0.731 |
| **D** | musique_2wiki | 2hop | 36 | 0.914 | 0.889 | 0.898 |
| **D** | musique_2wiki | 4hop | 4 | 0.965 | 0.750 | 0.993 |

## Per-synthesis-type breakdown

| Tier | Suite | Synthesis | Queries | Score | ThemeCoverage@8 | EvidenceRecall@8 | NonRedundancy@8 |
|---|---|---|---|---|---|---|---|
| **A** | crossdoc_synthesis | comparative | 10 | 0.814 | 0.808 | 0.808 | 0.825 |
| **A** | crossdoc_synthesis | causal_chain | 10 | 0.919 | 0.967 | 0.967 | 0.825 |
| **A** | crossdoc_synthesis | thematic_overview | 10 | 0.835 | 0.833 | 0.833 | 0.838 |
| **A** | crossdoc_synthesis | temporal_evolution | 10 | 0.813 | 0.800 | 0.800 | 0.838 |
| **B** | crossdoc_synthesis | comparative | 10 | 0.801 | 0.808 | 0.808 | 0.787 |
| **B** | crossdoc_synthesis | causal_chain | 10 | 0.778 | 0.767 | 0.767 | 0.800 |
| **B** | crossdoc_synthesis | thematic_overview | 10 | 0.824 | 0.833 | 0.800 | 0.838 |
| **B** | crossdoc_synthesis | temporal_evolution | 10 | 0.778 | 0.767 | 0.767 | 0.800 |
| **C** | crossdoc_synthesis | comparative | 10 | 0.806 | 0.833 | 0.833 | 0.750 |
| **C** | crossdoc_synthesis | causal_chain | 10 | 0.881 | 0.933 | 0.933 | 0.775 |
| **C** | crossdoc_synthesis | thematic_overview | 10 | 0.842 | 0.867 | 0.833 | 0.825 |
| **C** | crossdoc_synthesis | temporal_evolution | 10 | 0.846 | 0.875 | 0.875 | 0.787 |
| **D** | crossdoc_synthesis | comparative | 10 | 0.815 | 0.833 | 0.800 | 0.813 |
| **D** | crossdoc_synthesis | causal_chain | 10 | 0.857 | 0.833 | 0.800 | 0.938 |
| **D** | crossdoc_synthesis | thematic_overview | 10 | 0.946 | 0.967 | 0.933 | 0.938 |
| **D** | crossdoc_synthesis | temporal_evolution | 10 | 0.872 | 0.908 | 0.908 | 0.800 |

## Router escalation, fast vs escalated latency & abstentions

| Tier | Routed fast | Escalated | Escalation rate | Fast p50 | Matched C p50 | Fast / Matched C | Escalated p50 | Escalated p95 | Abstentions | Beyond-reachability abstentions |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 0.0% | 0.0 ms | — | — | 0.0 ms | 0.0 ms | 4 | 0 |
| **D** | 162 | 118 | 42.1% | 578.6 ms | 601.0 ms | 0.963 | 3607.8 ms | 8103.4 ms | 0 | 0 |

## Tier D enrichment receipts (per tier, with numerators and denominators)

`--profile fast|full` is a deprecated no-op: every Tier D run uses the single compact pipeline (chunksPerCall / maxBatchChars / retireAutoScaffolding recorded below). `graphComplete` is `(enrichedEvidence + skippedLowSignalEvidence) / activeEvidence`; a `skipped_low_signal` stub is terminal but never counted as enriched.

| Tier | Pipeline | chunksPerCall | maxWindowChars | retire scaffolding | Enrich wall-clock | LLM calls | Output tokens / chunk | Chunks / minute | skippedLowSignal | graphComplete |
|---|---|---|---|---|---|---|---|---|---|---|
| **D** | tier-d-unified | 12 | 14000 | on | 556.0 s | 589 | 252.9 | 190.3 | 13 | true (1763 enriched + 13 skipped / 1776) |

| Tier | Chunks total | Processed | Skipped | Skipped low-signal | Skipped already-enriched | Failed | Input tokens | Output tokens |
|---|---|---|---|---|---|---|---|---|
| **D** | 1776 | 1763 | 13 | 13 | 0 | 0 | 1358601 | 445900 |

### Per-phase call receipts (Wave 34)

`bisections` counts batches split after a failed or partly salvaged answer, `salvaged` counts answers recovered from truncated JSON. `SG²RAG deterministic pairs` is a CPU-work receipt (zero sockets), `SG²RAG LLM calls` the compact digest adjudication only.

| Tier | Extraction calls | Bisections | Salvaged answers | SG²RAG LLM calls | SG²RAG deterministic pairs | Community calls |
|---|---|---|---|---|---|---|
| **D** | 545 | 5 | 0 | 6 | 6488 | 38 |

### Wave 36 efficiency ledger (zero-token levers + cache telemetry)

`wire` answers use the indexed `cortex/extract-wire@1` form; `wire rejected` were demoted and retried; `claim-algebra` / `join-key` links and `value claims` are zero-LLM work; `cached prompt tokens` is what the provider served from its prefix cache (— when unreported). Phase timings are `performance.now()` observations.

| Tier | Wire answers | Legacy answers | Wire rejected | Quotes dropped | Claim-algebra links | Join-key links | Value claims added | Cached prompt tokens | Extract ms | Consolidate ms | Vectorize ms | SG²RAG ms | Communities ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **D** | 531 | 7 | 7 | 0 | 1070 | 582 | 1023 | 7654 | 393827.8 | 48831.3 | 36440.8 | 16079.4 | 59244.4 |

## Enriched graph richness (all suites, per tier)

| Tier | Entities | Typed entities | Relations | Typed relations | Beliefs | Community summaries | Subject mentions | Semantic-gain edges | Evidence links | Claim facets |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **B** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **C** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **D** | 6898 | 6237 | 8835 | 4210 | 6527 | 134 | 33440 | 6514 | 5590 | 6394 |

## Model / token usage

| Tier | Embedded texts | Embed cache hits | Rerank calls | LLM calls | LLM in / out tokens | Decomposer calls | Heavy LLM calls | SG²RAG calls |
|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 409 | 0 | 0 / 0 | 0 | 0 | 0 |
| **B** | 0 | 0 | 402 | 0 | 0 / 0 | 0 | 0 | 0 |
| **C** | 2058 | 7 | 406 | 0 | 0 / 0 | 0 | 0 | 0 |
| **D** | 17016 | 3609 | 534 | 589 | 1358601 / 445900 | 346 | 346 | 6 |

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

Run embedding cache: 19057 unique vectors, 19074 texts embedded, 3616 cache hits.

## Notes

- Metrics are judge-free retrieval metrics: nDCG@10/5, Recall@k, MRR@10, All-Support@k, theme coverage, alias resolution and a governance gate.
- Tier A/B/C community-summary quality is 0 because those tiers run no LLM enrichment; it is measured, not assumed.
- Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it compares apples-to-apples with W27F; the all-suite composite adds `multihop_hidden_bridge` and `crossdoc_synthesis`.
- `multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).
- Tier D is byte-identical to Tier C where the confidence router keeps the fast path; escalations, Heavy Mode calls and provider errors are reported, never hidden behind the composite.
- Only model names are recorded — never a URL, host, IP or API key.
