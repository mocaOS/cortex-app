# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder

Live model roles · scale `standard` · generated 2026-01-01T00:00:00.000Z

All four tiers run the identical frozen slices. Composite = 100 × mean(per-suite primary score); delta is percentage points versus Tier A.

## Headline matrix

| Tier | Lights | Composite | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|---|---|---|
| **A** Basic (CPU Rerank, Zero Keys) | 🟢 Rerank (CPU) ⚪ Embeddings ⚪ LLM Graph | **68.10** | 0.00 pts | 2076 ms | 0 ms | 24.9 / 113.9 ms | 0 |
| **B** Improved (+ Dedicated GPU Reranker) | 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph | **72.81** | +4.71 pts | 2113 ms | 0 ms | 659.8 / 2128.2 ms | 0 |
| **C** Embeddings (+ Dense Neural Vectors + GPU Reranker) | 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph | **85.85** | +17.75 pts | 30147 ms | 0 ms | 735.4 / 2127.3 ms | 0 |
| **D** Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x) | **88.04** | +19.94 pts | 1402 ms | 1129814 ms | 1750.0 / 4951.9 ms | 0 |

## Per-suite primary scores

| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance |
| --- | --- | --- | --- | --- | --- |
| **A** | 0.735 | 0.629 | 0.727 | 0.389 | 0.924 |
| **B** | 0.723 | 0.725 | 0.856 | 0.419 | 0.917 |
| **C** | 0.773 | 0.838 | 0.880 | 0.902 | 0.900 |
| **D** | 0.838 | 0.837 | 0.879 | 0.914 | 0.934 |

- `musique_2wiki`: 0.5 * SupportRecall@5 + 0.5 * nDCG@10 (40 queries / 600 docs, cache)
- `beir_scifact`: nDCG@10 (60 queries / 477 docs, cache)
- `longmemeval`: nDCG@10 (40 queries / 65 docs, cache)
- `crosslingual_semantic`: nDCG@10 (30 queries / 45 docs, authored)
- `graphrag_governance`: mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) (30 queries / 36 docs, authored)

## Sub-metrics per tier

### Tier A — Basic (CPU Rerank, Zero Keys)

Lights: 🟢 Rerank (CPU) ⚪ Embeddings ⚪ LLM Graph

Roles: embedder `cortex-ngram-hash-v2@256` · reranker `rerank:cpu-cross-v1` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.735 | supportRecall5 70.6%, ndcg10 76.4%, allSupport5 45.0% |
| beir_scifact | nDCG@10 | 0.629 | ndcg10 62.9%, recall10 89.2%, mrr10 56.1% |
| longmemeval | nDCG@10 | 0.727 | sessionRecall5 75.6%, ndcg10 72.7%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.389 | ndcg10 38.9%, recall5 50.0%, mrr10 34.1% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.924 | themeCoverage8 100.0%, aliasResolution5 80.0%, communitySummaryQuality 0.0%, contestedSurfaced 94.4%, governanceGate 97.2% |

### Tier B — Improved (+ Dedicated GPU Reranker)

Lights: 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph

Roles: embedder `cortex-ngram-hash-v2@256` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.723 | supportRecall5 70.0%, ndcg10 74.5%, allSupport5 42.5% |
| beir_scifact | nDCG@10 | 0.725 | ndcg10 72.5%, recall10 87.1%, mrr10 68.9% |
| longmemeval | nDCG@10 | 0.856 | sessionRecall5 90.4%, ndcg10 85.6%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.419 | ndcg10 41.9%, recall5 56.7%, mrr10 36.0% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.917 | themeCoverage8 90.0%, aliasResolution5 85.0%, communitySummaryQuality 0.0%, contestedSurfaced 100.0%, governanceGate 100.0% |

### Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.773 | supportRecall5 76.3%, ndcg10 78.3%, allSupport5 52.5% |
| beir_scifact | nDCG@10 | 0.838 | ndcg10 83.8%, recall10 94.1%, mrr10 81.3% |
| longmemeval | nDCG@10 | 0.880 | sessionRecall5 94.4%, ndcg10 88.0%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.902 | ndcg10 90.2%, recall5 100.0%, mrr10 86.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.900 | themeCoverage8 90.0%, aliasResolution5 80.0%, communitySummaryQuality 0.0%, contestedSurfaced 100.0%, governanceGate 100.0% |

### Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x)

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `local-agent` · decomposer `local-agent` · concurrency 32

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.838 | supportRecall5 85.0%, ndcg10 82.6%, allSupport5 67.5% |
| beir_scifact | nDCG@10 | 0.837 | ndcg10 83.7%, recall10 93.8%, mrr10 81.2% |
| longmemeval | nDCG@10 | 0.879 | sessionRecall5 91.9%, ndcg10 87.9%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.914 | ndcg10 91.4%, recall5 100.0%, mrr10 88.3% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.934 | themeCoverage8 100.0%, aliasResolution5 90.0%, communitySummaryQuality 64.7%, contestedSurfaced 80.6%, governanceGate 90.3% |

## Enriched graph richness (all suites, per tier)

| Tier | Entities | Typed entities | Relations | Typed relations | Beliefs | Community summaries |
|---|---|---|---|---|---|---|
| **A** | 2488 | 0 | 4536 | 0 | 0 | 0 |
| **B** | 2488 | 0 | 4536 | 0 | 0 | 0 |
| **C** | 2488 | 0 | 4536 | 0 | 0 | 0 |
| **D** | 8612 | 6944 | 9855 | 5437 | 7753 | 115 |

## Model / token usage

| Tier | Embedded texts | Embed cache hits | Rerank calls | LLM calls | LLM in / out tokens | Decomposer calls |
|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 196 | 0 | 0 / 0 | 0 |
| **B** | 0 | 0 | 196 | 0 | 0 / 0 | 0 |
| **C** | 1423 | 0 | 200 | 0 | 0 / 0 | 0 |
| **D** | 21377 | 1492 | 300 | 1632 | 1094520 / 1288690 | 104 |

## Frozen slices (reproducibility receipt)

| Suite | Docs | Queries | Source | Split hash |
|---|---|---|---|---|
| musique_2wiki | 600 | 40 | cache | `d63233a31b5fd609` |
| beir_scifact | 477 | 60 | cache | `157bb2be791ab2c0` |
| longmemeval | 65 | 40 | cache | `7017bee83799ba75` |
| crosslingual_semantic | 45 | 30 | authored | `251b7a424b57fc43` |
| graphrag_governance | 36 | 30 | authored | `25b2e9efe95bd2a9` |

Run embedding cache: 22783 unique vectors, 22800 texts embedded, 1492 cache hits.

## Notes

- Metrics are judge-free retrieval metrics: nDCG@10/5, Recall@k, MRR@10, All-Support@k, theme coverage, alias resolution and a governance gate.
- Tier A/B/C community-summary quality is 0 because those tiers run no LLM enrichment; it is measured, not assumed.
- Composite = 100 × mean(per-suite primary score); delta is percentage points versus Tier A.
- Only model names are recorded — never a URL, host, IP or API key.
