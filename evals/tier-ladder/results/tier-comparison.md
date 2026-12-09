# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder

Live model roles · scale `standard` · generated 2026-01-01T00:00:00.000Z

All four tiers run the identical frozen slices. Composite = 100 × mean(per-suite primary score); delta is percentage points versus Tier A.

## Headline matrix

| Tier | Lights | Composite | Δ vs A | Ingest | Enrich | Query p50 / p95 | Forbidden hits |
|---|---|---|---|---|---|---|---|
| **A** Basic (CPU Rerank, Zero Keys) | 🟢 Rerank (CPU) ⚪ Embeddings ⚪ LLM Graph | **60.45** | 0.00 pts | 2131 ms | 0 ms | 36.7 / 199.0 ms | 0 |
| **B** Improved (+ Dedicated GPU Reranker) | 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph | **62.24** | +1.79 pts | 2561 ms | 0 ms | 729.1 / 2081.7 ms | 0 |
| **C** Embeddings (+ Dense Neural Vectors + GPU Reranker) | 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph | **75.04** | +14.59 pts | 30636 ms | 0 ms | 677.4 / 2141.2 ms | 0 |
| **D** Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x) | **76.16** | +15.71 pts | 1568 ms | 684230 ms | 1349.8 / 3138.8 ms | 0 |

## Per-suite primary scores

| Tier | musique_2wiki | beir_scifact | longmemeval | crosslingual_semantic | graphrag_governance |
| --- | --- | --- | --- | --- | --- |
| **A** | 0.729 | 0.559 | 0.421 | 0.389 | 0.924 |
| **B** | 0.760 | 0.579 | 0.421 | 0.437 | 0.915 |
| **C** | 0.780 | 0.629 | 0.551 | 0.865 | 0.926 |
| **D** | 0.816 | 0.670 | 0.507 | 0.914 | 0.901 |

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
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.729 | supportRecall5 69.4%, ndcg10 76.5%, allSupport5 42.5% |
| beir_scifact | nDCG@10 | 0.559 | ndcg10 55.9%, recall10 72.8%, mrr10 52.5% |
| longmemeval | nDCG@10 | 0.421 | sessionRecall5 37.7%, ndcg10 42.1%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.389 | ndcg10 38.9%, recall5 50.0%, mrr10 34.1% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.924 | themeCoverage8 100.0%, aliasResolution5 80.0%, communitySummaryQuality 0.0%, contestedSurfaced 94.4%, governanceGate 97.2% |

### Tier B — Improved (+ Dedicated GPU Reranker)

Lights: 🟢 Rerank (GPU) ⚪ Embeddings ⚪ LLM Graph

Roles: embedder `cortex-ngram-hash-v2@256` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.760 | supportRecall5 71.9%, ndcg10 80.2%, allSupport5 45.0% |
| beir_scifact | nDCG@10 | 0.579 | ndcg10 57.9%, recall10 72.3%, mrr10 54.7% |
| longmemeval | nDCG@10 | 0.421 | sessionRecall5 37.7%, ndcg10 42.1%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.437 | ndcg10 43.7%, recall5 53.3%, mrr10 40.6% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.915 | themeCoverage8 100.0%, aliasResolution5 80.0%, communitySummaryQuality 0.0%, contestedSurfaced 88.9%, governanceGate 94.4% |

### Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings ⚪ LLM Graph

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `off` · decomposer `off` · concurrency —

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.780 | supportRecall5 75.0%, ndcg10 81.0%, allSupport5 50.0% |
| beir_scifact | nDCG@10 | 0.629 | ndcg10 62.9%, recall10 74.0%, mrr10 60.8% |
| longmemeval | nDCG@10 | 0.551 | sessionRecall5 50.2%, ndcg10 55.1%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.865 | ndcg10 86.5%, recall5 100.0%, mrr10 81.7% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.926 | themeCoverage8 100.0%, aliasResolution5 80.0%, communitySummaryQuality 0.0%, contestedSurfaced 95.8%, governanceGate 97.9% |

### Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment)

Lights: 🟢 Rerank (GPU) 🟢 Embeddings 🟢 LLM Graph (32x)

Roles: embedder `qwen3-vl-embedding-2b` · reranker `local-rerank` · ingest `local-agent` · decomposer `local-agent` · concurrency 32

| Suite | Primary | Score | Detail |
|---|---|---|---|
| musique_2wiki | 0.5 * SupportRecall@5 + 0.5 * nDCG@10 | 0.816 | supportRecall5 80.6%, ndcg10 82.6%, allSupport5 60.0% |
| beir_scifact | nDCG@10 | 0.670 | ndcg10 67.0%, recall10 80.2%, mrr10 64.2% |
| longmemeval | nDCG@10 | 0.507 | sessionRecall5 45.2%, ndcg10 50.7%, abstentionAccuracy 100.0% |
| crosslingual_semantic | nDCG@10 | 0.914 | ndcg10 91.4%, recall5 100.0%, mrr10 88.4% |
| graphrag_governance | mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate) | 0.901 | themeCoverage8 100.0%, aliasResolution5 85.0%, communitySummaryQuality 61.9%, contestedSurfaced 70.8%, governanceGate 85.4% |

## Enriched graph richness (all suites, per tier)

| Tier | Entities | Typed entities | Relations | Typed relations | Beliefs | Community summaries |
|---|---|---|---|---|---|---|
| **A** | 2488 | 0 | 4536 | 0 | 0 | 0 |
| **B** | 2488 | 0 | 4536 | 0 | 0 | 0 |
| **C** | 2488 | 0 | 4536 | 0 | 0 | 0 |
| **D** | 7978 | 6214 | 9166 | 4732 | 5744 | 112 |

## Model / token usage

| Tier | Embedded texts | Embed cache hits | Rerank calls | LLM calls | LLM in / out tokens | Decomposer calls |
|---|---|---|---|---|---|---|
| **A** | 0 | 0 | 196 | 0 | 0 / 0 | 0 |
| **B** | 0 | 0 | 196 | 0 | 0 / 0 | 0 |
| **C** | 1423 | 0 | 200 | 0 | 0 / 0 | 0 |
| **D** | 5759 | 1464 | 200 | 1322 | 822447 / 914054 | 104 |

## Frozen slices (reproducibility receipt)

| Suite | Docs | Queries | Source | Split hash |
|---|---|---|---|---|
| musique_2wiki | 600 | 40 | cache | `d63233a31b5fd609` |
| beir_scifact | 477 | 60 | cache | `157bb2be791ab2c0` |
| longmemeval | 65 | 40 | cache | `7017bee83799ba75` |
| crosslingual_semantic | 45 | 30 | authored | `251b7a424b57fc43` |
| graphrag_governance | 36 | 30 | authored | `25b2e9efe95bd2a9` |

Run embedding cache: 7164 unique vectors, 7182 texts embedded, 1464 cache hits.

## Notes

- Metrics are judge-free retrieval metrics: nDCG@10/5, Recall@k, MRR@10, All-Support@k, theme coverage, alias resolution and a governance gate.
- Tier A/B/C community-summary quality is 0 because those tiers run no LLM enrichment; it is measured, not assumed.
- Composite = 100 × mean(per-suite primary score); delta is percentage points versus Tier A.
- Only model names are recorded — never a URL, host, IP or API key.
