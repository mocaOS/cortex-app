# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder

Live model roles · scale `standard` · generated 2026-01-01T00:00:00.000Z

All four tiers run the identical frozen slices. Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it stays apples-to-apples with `W27F`; all-suite composite adds the two Wave 28 suites. Delta is percentage points versus Tier A.

## Headline matrix

| Tier | Lights | Composite (5-core) | Composite (all suites) | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|---|---|---|---|
| **A** Basic (CPU Rerank, Zero Keys) | 🟢 Rerank (CPU) ⚪ Embeddings ⚪ LLM Graph | **72.62** | 67.53 | 0.00 pts | 118 ms | 0 ms | 65.5 / 491.3 ms | 0 |
| **B** Improved (+ Dedicated GPU Reranker) | 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph | **76.59** | 70.26 | +3.97 pts | 77 ms | 0 ms | 863.4 / 2210.1 ms | 0 |
| **C** Embeddings (+ Dense Neural Vectors + GPU Reranker) | 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph | **89.65** | 81.07 | +17.03 pts | 499 ms | 0 ms | 634.2 / 1544.3 ms | 0 |
| **D** Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x) | **93.86** | 88.16 | +21.24 pts | 7963 ms | 140258 ms | 1352.7 / 6417.0 ms | 0 |

## Per-suite primary scores

| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance | multihop_hidden_bridge | crossdoc_synthesis |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **A** | 0.765 | 0.737 | 0.764 | 0.428 | 0.936 | 0.252 | 0.844 |
| **B** | 0.775 | 0.796 | 0.814 | 0.531 | 0.912 | 0.284 | 0.805 |
| **C** | 0.818 | 0.856 | 0.897 | 0.975 | 0.936 | 0.343 | 0.849 |
| **D** | 0.917 | 0.919 | 0.912 | 0.975 | 0.969 | 0.619 | 0.858 |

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
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.844 | themeCoverage8 85.2%, evidenceRecall8 85.2%, nonRedundancy8 82.8%, redundancy8 17.2% |

### Tier B — Improved (+ Dedicated GPU Reranker)

Lights: 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph

Roles: embedder `cortex-ngram-hash-v2@256` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.775 | supportRecall5 75.6%, ndcg10 79.5%, allSupport5 50.0% |
| beir_scifact | nDCG@10 | 0.796 | ndcg10 79.6%, recall10 90.8%, mrr10 77.5% |
| longmemeval | nDCG@10 | 0.814 | sessionRecall5 89.4%, ndcg10 81.4%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.531 | ndcg10 53.1%, recall5 63.3%, mrr10 45.6% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.912 | themeCoverage8 90.0%, aliasResolution5 90.0%, communitySummaryQuality 0.0%, contestedSurfaced 87.5%, governanceGate 93.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.284 | allSupport5 0.0%, ndcg10 56.8%, supportRecall5 45.2% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.805 | themeCoverage8 80.2%, evidenceRecall8 79.4%, nonRedundancy8 81.9%, redundancy8 18.1% |

### Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.818 | supportRecall5 82.5%, ndcg10 81.1%, allSupport5 65.0% |
| beir_scifact | nDCG@10 | 0.856 | ndcg10 85.6%, recall10 98.3%, mrr10 82.0% |
| longmemeval | nDCG@10 | 0.897 | sessionRecall5 92.1%, ndcg10 89.7%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.975 | ndcg10 97.5%, recall5 100.0%, mrr10 96.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.936 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.343 | allSupport5 7.5%, ndcg10 61.2%, supportRecall5 50.2% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.849 | themeCoverage8 88.5%, evidenceRecall8 87.7%, nonRedundancy8 78.4%, redundancy8 21.6% |

### Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x)

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `local-agent` · decomposer `local-agent` · concurrency 32

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.917 | supportRecall5 91.3%, ndcg10 92.2%, allSupport5 82.5% |
| beir_scifact | nDCG@10 | 0.919 | ndcg10 91.9%, recall10 98.3%, mrr10 90.2% |
| longmemeval | nDCG@10 | 0.912 | sessionRecall5 94.2%, ndcg10 91.2%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.975 | ndcg10 97.5%, recall5 100.0%, mrr10 96.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.969 | themeCoverage8 100.0%, aliasResolution5 95.0%, communitySummaryQuality 58.7%, contestedSurfaced 91.7%, governanceGate 95.8% |
| multihop_hidden_bridge | 0.5 * AllSupport@5 + 0.5 * nDCG@10 | 0.619 | allSupport5 40.0%, ndcg10 83.9%, supportRecall5 75.8% |
| crossdoc_synthesis | mean(ThemeCoverage@8, EvidenceRecall@8, 1 - Redundancy@8) | 0.858 | themeCoverage8 87.7%, evidenceRecall8 83.5%, nonRedundancy8 86.3%, redundancy8 13.8% |

## Multi-Hop & Synthesis Separation Block (D vs C)

Block composite = 100 × mean of whichever of `musique_2wiki`, `multihop_hidden_bridge` and `crossdoc_synthesis` the tier ran. `Δ vs C` is percentage points, `ratio` is `tier / C` on the [0,1] mean.

| Tier | Suites in block | Block composite | Δ vs C (pp) | Ratio vs C |
|---|---|---|---|---|
| **A** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 62.04 | -4.98 pts | 0.926 |
| **B** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 62.14 | -4.87 pts | 0.927 |
| **C** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 67.01 | 0.00 pts | 1.000 |
| **D** | musique_2wiki, multihop_hidden_bridge, crossdoc_synthesis | 79.84 | +12.82 pts | 1.191 |

`multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).

## Per-hop-depth breakdown (2/3/4-hop)

| Tier | Suite | Hop depth | Queries | Score | AllSupport@5 | nDCG@10 |
|---|---|---|---|---|---|---|
| **A** | multihop_hidden_bridge | 3hop | 24 | 0.271 | 0.000 | 0.541 |
| **A** | multihop_hidden_bridge | 4hop | 16 | 0.224 | 0.000 | 0.448 |
| **A** | musique_2wiki | 2hop | 36 | 0.763 | 0.583 | 0.762 |
| **A** | musique_2wiki | 4hop | 4 | 0.785 | 0.250 | 0.821 |
| **B** | multihop_hidden_bridge | 3hop | 24 | 0.306 | 0.000 | 0.611 |
| **B** | multihop_hidden_bridge | 4hop | 16 | 0.251 | 0.000 | 0.503 |
| **B** | musique_2wiki | 2hop | 36 | 0.771 | 0.528 | 0.792 |
| **B** | musique_2wiki | 4hop | 4 | 0.816 | 0.250 | 0.819 |
| **C** | multihop_hidden_bridge | 3hop | 24 | 0.396 | 0.125 | 0.667 |
| **C** | multihop_hidden_bridge | 4hop | 16 | 0.264 | 0.000 | 0.529 |
| **C** | musique_2wiki | 2hop | 36 | 0.820 | 0.694 | 0.807 |
| **C** | musique_2wiki | 4hop | 4 | 0.801 | 0.250 | 0.852 |
| **D** | multihop_hidden_bridge | 3hop | 24 | 0.707 | 0.542 | 0.873 |
| **D** | multihop_hidden_bridge | 4hop | 16 | 0.488 | 0.188 | 0.788 |
| **D** | musique_2wiki | 2hop | 36 | 0.916 | 0.861 | 0.916 |
| **D** | musique_2wiki | 4hop | 4 | 0.927 | 0.500 | 0.979 |

## Per-synthesis-type breakdown

| Tier | Suite | Synthesis | Queries | Score | ThemeCoverage@8 | EvidenceRecall@8 | NonRedundancy@8 |
|---|---|---|---|---|---|---|---|
| **A** | crossdoc_synthesis | comparative | 10 | 0.814 | 0.808 | 0.808 | 0.825 |
| **A** | crossdoc_synthesis | causal_chain | 10 | 0.915 | 0.967 | 0.967 | 0.813 |
| **A** | crossdoc_synthesis | thematic_overview | 10 | 0.835 | 0.833 | 0.833 | 0.838 |
| **A** | crossdoc_synthesis | temporal_evolution | 10 | 0.813 | 0.800 | 0.800 | 0.838 |
| **B** | crossdoc_synthesis | comparative | 10 | 0.806 | 0.808 | 0.808 | 0.800 |
| **B** | crossdoc_synthesis | causal_chain | 10 | 0.831 | 0.833 | 0.833 | 0.825 |
| **B** | crossdoc_synthesis | thematic_overview | 10 | 0.828 | 0.833 | 0.800 | 0.850 |
| **B** | crossdoc_synthesis | temporal_evolution | 10 | 0.756 | 0.733 | 0.733 | 0.800 |
| **C** | crossdoc_synthesis | comparative | 10 | 0.806 | 0.833 | 0.833 | 0.750 |
| **C** | crossdoc_synthesis | causal_chain | 10 | 0.889 | 0.933 | 0.933 | 0.800 |
| **C** | crossdoc_synthesis | thematic_overview | 10 | 0.842 | 0.867 | 0.833 | 0.825 |
| **C** | crossdoc_synthesis | temporal_evolution | 10 | 0.860 | 0.908 | 0.908 | 0.762 |
| **D** | crossdoc_synthesis | comparative | 10 | 0.800 | 0.833 | 0.767 | 0.800 |
| **D** | crossdoc_synthesis | causal_chain | 10 | 0.890 | 0.900 | 0.833 | 0.938 |
| **D** | crossdoc_synthesis | thematic_overview | 10 | 0.875 | 0.867 | 0.833 | 0.925 |
| **D** | crossdoc_synthesis | temporal_evolution | 10 | 0.868 | 0.908 | 0.908 | 0.787 |

## Router escalation, fast vs escalated latency & abstentions

| Tier | Routed fast | Escalated | Escalation rate | Fast p50 | Matched C p50 | Fast / Matched C | Escalated p50 | Escalated p95 | Abstentions | Beyond-reachability abstentions |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 0.0% | 0.0 ms | — | — | 0.0 ms | 0.0 ms | 4 | 0 |
| **D** | 113 | 167 | 59.6% | 449.4 ms | 407.8 ms | 1.102 | 3662.4 ms | 7092.1 ms | 0 | 0 |

## Tier D enrichment receipts (per tier, with numerators and denominators)

`--profile fast|full` is a deprecated no-op: every Tier D run uses the single compact pipeline (chunksPerCall / maxBatchChars / retireAutoScaffolding recorded below). `graphComplete` is `(enrichedEvidence + skippedLowSignalEvidence) / activeEvidence`; a `skipped_low_signal` stub is terminal but never counted as enriched.

| Tier | Pipeline | chunksPerCall | maxWindowChars | retire scaffolding | Enrich wall-clock | LLM calls | Output tokens / chunk | Chunks / minute | skippedLowSignal | graphComplete |
|---|---|---|---|---|---|---|---|---|---|---|
| **D** | tier-d-unified | 12 | 14000 | on | 140.3 s | 165 | 213.4 | 252.0 | 0 | true (589 enriched + 0 skipped / 589) |

| Tier | Chunks total | Processed | Skipped | Skipped low-signal | Skipped already-enriched | Failed | Input tokens | Output tokens |
|---|---|---|---|---|---|---|---|---|
| **D** | 589 | 589 | 0 | 0 | 0 | 0 | 308317 | 125697 |

### Per-phase call receipts (Wave 34)

`bisections` counts batches split after a failed or partly salvaged answer, `salvaged` counts answers recovered from truncated JSON. `SG²RAG deterministic pairs` is a CPU-work receipt (zero sockets), `SG²RAG LLM calls` the compact digest adjudication only.

| Tier | Extraction calls | Bisections | Salvaged answers | SG²RAG LLM calls | SG²RAG deterministic pairs | Community calls |
|---|---|---|---|---|---|---|
| **D** | 150 | 1 | 0 | 1 | 2107 | 14 |

### Wave 36 efficiency ledger (zero-token levers + cache telemetry)

`wire` answers use the indexed `cortex/extract-wire@1` form; `wire rejected` were demoted and retried; `claim-algebra` / `join-key` links and `value claims` are zero-LLM work; `cached prompt tokens` is what the provider served from its prefix cache (— when unreported). Phase timings are `performance.now()` observations.

| Tier | Wire answers | Legacy answers | Wire rejected | Quotes dropped | Claim-algebra links | Join-key links | Value claims added | Cached prompt tokens | Extract ms | Consolidate ms | Vectorize ms | SG²RAG ms | Communities ms |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **D** | 149 | 0 | 1 | 1 | 318 | 154 | 227 | 157225 | 96019.2 | 14265.7 | 11130.5 | 1192.2 | 17298.6 |

## Enriched graph richness (all suites, per tier)

| Tier | Entities | Typed entities | Relations | Typed relations | Beliefs | Community summaries | Subject mentions | Semantic-gain edges | Evidence links | Claim facets |
|---|---|---|---|---|---|---|---|---|---|---|
| **A** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **B** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **C** | 3393 | 0 | 5913 | 0 | 0 | 0 | 33440 | 0 | 0 | 0 |
| **D** | 6859 | 6211 | 8857 | 4155 | 6465 | 140 | 33440 | 6521 | 5514 | 6319 |

## Model / token usage

| Tier | Embedded texts | Embed cache hits | Rerank calls | LLM calls | LLM in / out tokens | Decomposer calls | Heavy LLM calls | SG²RAG calls |
|---|---|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 412 | 0 | 0 / 0 | 0 | 0 | 0 |
| **B** | 0 | 0 | 408 | 0 | 0 / 0 | 0 | 0 | 0 |
| **C** | 322 | 0 | 409 | 0 | 0 / 0 | 0 | 0 | 0 |
| **D** | 6136 | 1764 | 534 | 165 | 308317 / 125697 | 465 | 465 | 1 |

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

Run embedding cache: 6458 unique vectors, 6458 texts embedded, 1764 cache hits.

## Notes

- Metrics are judge-free retrieval metrics: nDCG@10/5, Recall@k, MRR@10, All-Support@k, theme coverage, alias resolution and a governance gate.
- Tier A/B/C community-summary quality is 0 because those tiers run no LLM enrichment; it is measured, not assumed.
- Composite (5-core) = 100 × mean of the five frozen Wave 27 suite scores, so it compares apples-to-apples with W27F; the all-suite composite adds `multihop_hidden_bridge` and `crossdoc_synthesis`.
- `multihop_hidden_bridge` and `crossdoc_synthesis` are Cortex-authored Wave 28 separation suites (not external vendor claims).
- Tier D is byte-identical to Tier C where the confidence router keeps the fast path; escalations, Heavy Mode calls and provider errors are reported, never hidden behind the composite.
- Only model names are recorded — never a URL, host, IP or API key.
