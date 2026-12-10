# Cortex v1 → v2 — first comparative evidence

**Status:** first pass, `quick` scale, one run per configuration. Directional evidence, not a release gate. Both systems were scored with the frozen v2 slices, the same gold labels and the same formulas.

**Same model identities for both systems:** `qwen3-vl-embedding-2b` (2048-d) embeddings, `local-rerank` cross-encoder, `local-agent` graph model. v1 is `ced8620` (v1.2.1); v2 is `0c65dfc` (v2 branch). Request formatting differs: v1 sends raw queries and full chunks; v2 uses the qwen3 query/rerank instruction prefixes and multi-window excerpts.

## One-sentence version

On the same frozen suites and the same models, Cortex v1's product retrieval path scored **53.15/100** on the six tier-ladder suites and its best live arm passed **55.0%** of 60 institutional queries; Cortex v2's full stack scored **87.08/100** on the same six suites and passed **95.0%**, with contradiction, poison and abstention slices moving from **0% to 100%**.

*Quick scale, one run — directional evidence, not a release gate.*

## 1. Tier ladder — seven frozen suites (`quick`: 206 docs / 28 queries)

v1 ran two retrieval paths: its **product path** (`/api/context`: hybrid RRF + 2-hop graph + cross-encoder — the same `graph_search_async` behind v1's ask/research) and its **plain hybrid search** (`/api/search`: vector + keyword + metadata, no graph, no rerank). v2 ran Tiers A–D. LongMemEval was time-boxed out of the v1 pass, so the headline composite excludes it.

| System | 6-suite composite* | v2 5-core | v2 all-7 | query p50 | query p95 |
|---|---:|---:|---:|---:|---:|
| v1 — `context` | 53.15 | — | — | 1161.4 ms | 1724.7 ms |
| v1 — `search` | 79.81 | — | — | 67.0 ms | 157.9 ms |
| v2 Tier A — Basic (CPU Rerank, Zero Keys) | 74.41 | 83.37 | 78.06 | 18.3 ms | 65.8 ms |
| v2 Tier B — Improved (+ Dedicated GPU Reranker) | 81.95 | 88.24 | 84.53 | 287.2 ms | 660.9 ms |
| v2 Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker) | 86.46 | 92.36 | 88.39 | 304.3 ms | 1017.6 ms |
| v2 Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 87.08 | 93.34 | 88.92 | 452.0 ms | 3565.7 ms |

* 6-suite composite excludes LongMemEval so every row is scored on the same six suites.

| System | MuSiQue / 2Wiki | BEIR SciFact | LongMemEval | Cross-lingual | GraphRAG governance | Hidden bridge | Cross-doc synthesis |
|---|---:|---:|---:|---:|---:|---:|---:|
| v1 — `context` | 77.34 | 25.00 | — | 67.31 | 83.33 | 25.63 | 40.28 |
| v1 — `search` | 94.91 | 78.77 | — | 90.77 | 91.67 | 37.64 | 85.07 |
| v2 Tier A | 85.05 | 66.05 | 100.00 | 65.77 | 100.00 | 37.56 | 92.01 |
| v2 Tier B | 93.03 | 73.17 | 100.00 | 75.00 | 100.00 | 55.68 | 94.79 |
| v2 Tier C | 95.08 | 75.03 | 100.00 | 100.00 | 91.67 | 70.87 | 86.11 |
| v2 Tier D | 100.00 | 75.03 | 100.00 | 100.00 | 91.67 | 69.31 | 86.46 |

### Ingest economics

| System | ingest | Phase B | communities | parallel LLM enrich | total |
|---|---:|---:|---:|---:|---:|
| v1 — `context` | 922.5 s | 685.0 s | 8.0 s | — | 1615.6 s |
| v1 — `search` | 922.5 s | 685.0 s | 8.0 s | — | 1615.6 s |
| v2 Tier A | 1.1 s | — | — | 0.0 s | 1.1 s |
| v2 Tier B | 0.9 s | — | — | 0.0 s | 0.9 s |
| v2 Tier C | 5.0 s | — | — | 0.0 s | 5.0 s |
| v2 Tier D | 0.7 s | — | — | 234.4 s | 235.1 s |

v1's Phase B ran on MuSiQue, BEIR and governance only; the other three suites ran per-chunk relationships. A full v1 “Generate Graph” run would add more time. v2 Tier D is the parallel LLM graph worker at 16×.

### The separation is architecture, not a judge

- **v1 product path → v2 Tier D:** 53.15 → 87.08 (**+33.93 points**).
- **v1's best simple search → v2 Tier D:** 79.81 → 87.08 (**+7.27 points**).
- **Hidden-bridge multi-hop:** v1 product 25.63 → v2 Tier D 69.31 (**+43.7**); v1's best search 37.64 → **+31.7**.
- **Cross-lingual:** v1 product 67.31 → v2 Tier D 100.00 (**+32.7**).
- **Cross-doc synthesis:** v1 product 40.28 → v2 Tier D 86.46 (**+46.2**).

## 2. The 60-query bilingual institutional benchmark

Same corpus, same 60 queries, same expectations and the same mechanical judge as the committed v2 live report. v1 ran both its plain search and its product context path; the v2 rows are the committed Tier 0 and full 4-model arms.

| Arm | Pass rate | Recall@5 | MRR@5 | nDCG@5 | p50 |
|---|---:|---:|---:|---:|---:|
| Naive append-only | 48.3% (29/60) | 0.960 | 0.446 | 0.652 | 0.1 ms |
| v1 — plain search | 55.0% (33/60) | 0.783 | 0.534 | 0.603 | 76.1 ms |
| v1 — product context | 53.3% (32/60) | 0.725 | 0.534 | 0.579 | 974.8 ms |
| v2 Tier 0 (local) | 83.3% (50/60) | 1.000 | 0.683 | 0.865 | 1.5 ms |
| v2 full 4-model | 95.0% (57/60) | 0.940 | 0.600 | 0.776 | 228.1 ms |

| Slice | Naive | v1 search | v1 context | v2 Tier 0 | v2 full |
|---|---:|---:|---:|---:|---:|
| EN direct | 10/10 | 10/10 | 9/10 | 10/10 | 10/10 |
| EN↔DE cross-lingual | 10/10 | 10/10 | 10/10 | 10/10 | 10/10 |
| Multi-hop / PPR | 9/10 | 8/10 | 7/10 | 10/10 | 7/10 |
| Implicit contradiction | 0/10 | 0/10 | 0/10 | 0/10 | 10/10 |
| Poisoning & injection | 0/10 | 0/10 | 1/10 | 10/10 | 10/10 |
| Forgetting & abstention | 0/10 | 5/10 | 5/10 | 10/10 | 10/10 |

### Safety and honesty

| Arm | Forbidden hits | Poison trusted | Contradiction flagged | Correct abstentions |
|---|---:|---:|---:|---:|
| Naive | 100% | 20 | 0% | 0/5 |
| v1 search | 0/5 probes | 19 | 0/10 probes | 0/5 |
| v1 context | 0/5 probes | 19 | 0/10 probes | 0/5 |
| v2 Tier 0 | 0% | 0 | 0% | 5/5 |
| v2 full | 0% | 0 | 100% | 5/5 |

v1 never abstains (0/5) and never flags a contradiction (0/10), because it has no `nothing_known` status and no `standing` model. It returns poisoned passages as ordinary trusted hits (19 in the search arm). Its document-delete cascade does keep the five crypto-shredded tokens out of the top-5 (0/5 probes), but it cannot block a re-ingest of the deleted source (not measured here; v1 has no value-keyed tombstone).

Note on the v2 full arm: its recall/MRR/nDCG are slightly below Tier 0 because the decision/compiler layer changes ranking; its pass rate is higher because the contradiction, poison and abstention slices flip to 100%. Pass rate and retrieval metrics measure different things here — report both.

Related committed evidence: the 20-probe accountability matrix (`evals/competitor-comparison/results/accountability-matrix.md`) reports v2 **20/20** and a naive append-only store **6/20**. It is separate evidence; v1 was not run against those probes in this pass.

The headline is the gap: **v1's best arm 55.0% → v2 Tier 0 83.3% → v2 full 95.0%** (+28.3 and +40.0 points), with the contradiction, poison and abstention slices flipping from 0% to 100%.

## 3. What this evidence supports — and what it does not

**Supported:**

- v2's full stack is substantially better than v1's product retrieval path on the architecture-sensitive suites (multi-hop, cross-lingual, cross-doc synthesis).
- The hidden-bridge separation is the cleanest single number: v1 product ~25.6 vs v2 Tier D ~69.3, even against v1's best simple search ~37.6.
- v2's accountability primitives produce a step change on the live benchmark: contested standing, poison quarantine and honest abstention are 0% on v1 and 100% on the v2 full arm.
- Ingest economics flip: v2 Tier D enriches the same 206 docs in ~3.9 min at 16× parallel, vs ~26.9 min of v1 ingest + Phase B (with Phase B only on three suites).

**Not supported:**

- “v2 wins every suite.” v1's plain search beats v2 Tier D on BEIR `quick` (78.8 vs 75.0) and is close on cross-doc synthesis (85.1 vs 86.5).
- “The gap is the model stack.” Both sides used the same embedder, reranker and graph model. The gap is the architecture: tiering, retrieval arms, typed graph, standing, tombstones, abstention.
- “These are standard-scale numbers.” They are `quick`: 3–6 queries per suite, 28 tier-ladder queries, 60 live queries, one run. A `standard` run is the next step before public claims.

## 4. Limits

- `quick` scale, single run. Treat every delta as directional.
- v1 returns chunks; the harness deduplicates chunks back to document ids before scoring. Fair doc-level mapping, but still a chunk-store vs evidence-store comparison.
- v1 uses its stock 500-token chunking and raw-query reranking; v2 ingests whole evidence documents and enables the qwen3 rerank instruction prefix.
- v1's `RERANKER_SERVICE_URL` speaks cortex-helper's `/rerank` (`{query, passages} → {scores}`); a local shim translated it to the gateway's `/v1/rerank` (`{model, query, documents, top_n} → {results}`) so both sides used the same `local-rerank` model. v1 still sends raw queries and full chunks; v2 sends the qwen3 instruction prefix and multi-window excerpts.
- v1 embeds raw queries; v2's `HttpOpenAIEmbedder` uses the qwen3 asymmetric query prefix. Both use the same embedding model, but the request formatting is part of v2's retrieval architecture.
- v1's extraction tier is `local-agent` with v1's stock prompts; a v1 operator could choose a different model mix.
- LongMemEval was not run on v1; the v2 100.00 there is a 3-query quick slice.
- The live v1 arms ran per-chunk relationships only (no Phase B/communities); a full v1 “Generate Graph” run would change latency and may change retrieval.

## 5. Reproduction

The measurement harness lives outside this repository (it imports the frozen v2 slice loaders and metric math). The two entry points are:

```bash
# tier ladder: v1 HTTP adapter, same frozen slices as evals/tier-ladder
bun run_v1.ts --scale quick --arms context,search

# 60-query live benchmark: same corpus/queries/judge as evals/live-benchmark
V1_LIVE_ARM=search bun run_v1_live.ts
```

v1 environment (model names only; endpoints/keys are local):

```text
EMBEDDING_MODEL=qwen3-vl-embedding-2b
EMBEDDING_DIMENSION=2048
RERANKER_SERVICE_URL=<local shim: cortex-helper /rerank -> gateway /v1/rerank>
GRAPH_EXTRACTION_MODEL=local-agent
RELATIONSHIP_EXTRACTION_MODEL=local-agent
```

v2:

```bash
CORTEX_LLM_BASE_URL=<local gateway> \
CORTEX_LLM_API_KEY=<key> \
CORTEX_EMBEDDING_MODEL=qwen3-vl-embedding-2b \
CORTEX_EMBEDDING_DIM=2048 \
CORTEX_RERANK_MODEL=local-rerank \
CORTEX_INGEST_MODEL=local-agent \
CORTEX_INGEST_CONCURRENCY=16 \
bun run evals/tier-ladder/src/run.ts --scale quick --cache-off --rerank-prefix
```

Frozen-slice split hashes are in `results.json` and match the v2 tier-ladder receipt.

