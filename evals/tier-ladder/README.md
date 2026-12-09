# Cortex v2 — 4-Tier RAG & Knowledge-Graph Ladder

A reproducible head-to-head benchmark of the four Cortex v2 **modular tiers** on
identical frozen evaluation slices of the most widely used RAG and knowledge-graph
benchmarks. Every number in the report is produced by the same engine, the same
`WriteGateway` and the same five retrieval arms — only the configured model
roles differ (doc `14-MODULAR-TIERS-AND-PARALLEL-ENRICHMENT.md`).

```
bun run evals/tier-ladder/src/run.ts --mock --scale quick      # hermetic, ~3 s, zero sockets
bun run evals/tier-ladder/src/run.ts --scale standard          # live roles from env, ~5 min
```

## The four tiers

| Tier | Adds | Roles in this harness | Header lights |
|---|---|---|---|
| **A** Basic | FTS5 + Auto-KG PPR + built-in CPU reranker | `DeterministicMultilingualEmbedder(256)` + `CpuCrossFeatureReranker` | `[🟢 Rerank (CPU)] [⚪ Embeddings] [⚪ LLM Graph]` |
| **B** Improved | dedicated reranker | Tier A + `HttpReranker` (`CORTEX_LLM_BASE_URL` + `CORTEX_RERANK_MODEL`) | `[🟢 Rerank (GPU)] [⚪ Embeddings] [⚪ LLM Graph]` |
| **C** Embeddings | dense neural vectors | Tier B + `HttpOpenAIEmbedder` (`CORTEX_EMBEDDING_MODEL`) and a shared per-run `(model, sha256(text))` vector cache | `[🟢 Rerank (GPU)] [🟢 Embeddings] [⚪ LLM Graph]` |
| **D** Full | parallel LLM graph + belief + community enrichment | Tier C + `GraphEnrichmentWorker` (`CORTEX_INGEST_MODEL`, `concurrency = CORTEX_INGEST_CONCURRENCY ?? 32`) + optional `HttpQueryDecomposer` | `[🟢 Rerank (GPU)] [🟢 Embeddings] [🟢 LLM Graph (32x)]` |

Role resolution is strict and total (doc 14 §2.1): a role-specific
`CORTEX_<ROLE>_BASE_URL`/`_API_KEY` wins, else the shared `CORTEX_LLM_*` pair,
else the role is **OFF** and the tier degrades explicitly (`mode.degraded`, e.g.
`rerank_endpoint_missing`) instead of claiming a capability it does not have.

## The five suites

All slices are deterministic and frozen by `deterministicSplit()` (the shared
40 % dev / 60 % test bucket rule); the report prints a `splitHash` per suite as
the reproducibility receipt. Three suites read the official datasets already in
the shared benchmark cache (`~/.local/state/cortex-bench-cache`, override with
`--cache-dir` or `CORTEX_BENCH_CACHE_DIR`); two are authored in `src/suites.ts`.

| Suite | Source | Standard slice | Primary metric |
|---|---|---|---|
| `musique_2wiki` | MuSiQue-Ans + 2WikiMultiHopQA (official) | 40 questions / ~600 passages | `0.5 * SupportRecall@5 + 0.5 * nDCG@10` |
| `beir_scifact` | BEIR SciFact (official) | 60 test queries over gold + hard-BM25 negative abstracts | `nDCG@10` (plus Recall@10, MRR@10) |
| `longmemeval` | LongMemEval oracle (official) | 40 multi-session items | `nDCG@10` (plus Session Recall@5, abstention accuracy) |
| `crosslingual_semantic` | authored | 30 EN↔DE / conceptual-paraphrase queries | `nDCG@10` (plus Recall@5, MRR@10) |
| `graphrag_governance` | authored | 30 queries over a 36-document, 6-community corpus | `mean(ThemeCoverage@8, AliasResolution@5, GovernanceGate)` |

Notes that keep the numbers honest:

- **Hard negatives.** `standard`/`full` SciFact adds, per query, the non-gold
  abstracts a real BM25 ranks highest — the exact candidates a reranker must
  defeat. `quick` uses a cheaper raw term-overlap ranking to stay inside the
  hermetic budget.
- **Cross-lingual slice.** Every topic ships an English fact document, a German
  distractor document stating a *different* fact, and an English near-miss. A
  lexical-only tier retrieves the same-language distractor; the gold document is
  reachable only through cross-lingual / conceptual matching.
- **Governance slice.** 36 documents across 6 communities with aliases,
  contradictions and one retracted treasury note (`gov:d35`). `forget()` runs
  before the post-retraction probes; **zero forbidden hits** is a hard
  invariant, and the gate also rewards surfaced contested claims.
- **Community-summary quality** is measured for every tier (0 when the tier runs
  no LLM enrichment). It compares summaries to thematic queries through a fixed
  deterministic concept vector so the yardstick never depends on hardware.
- **Abstention accuracy** = 1 − spurious-abstention rate. The frozen LongMemEval
  oracle slice has no unanswerable items, so this measures whether a tier
  abstains on questions it *can* answer.

## Mock mode (`--mock`)

`--mock` swaps every network role for a deterministic mock transport while
keeping the real `HttpReranker`, `HttpQueryDecomposer` and
`OpenAICompatibleCompilerClient` code paths (they receive an injected `fetch`).
The embedding role uses a deterministic concept-vector embedder with the same
stamped-id shape as `HttpOpenAIEmbedder` (`openai-compatible:mock-embed-concept-v1`;
the live adapter posts to the global `fetch` and is covered by core tests).
Mock chat completions answer the real extractor/summarizer/decomposer prompts,
so `GraphEnrichmentWorker` performs genuine quote-verified belief assertions and
community summaries. That is what lets the hermetic test assert a typed graph for
Tier D and a structural-only graph for A/B/C.

## Reported telemetry

Per tier: per-suite primary score and sub-metrics, macro composite (0–100) and
delta vs Tier A, ingest/build wall time (`ingestMs`, `autoGraphMs`, `enrichMs`),
query latency p50/p95, enriched graph richness (`entities`, `typedEntities`,
`relations`, `typedRelations`, `beliefs`, `communitySummaries`), and model/token
counts (`embedTexts`, `embedCacheHits`, `rerankCalls`, `llmCalls`, tokens,
`decomposerCalls`).

Artifacts:

- `results/tier-comparison.json` — machine-readable source of truth
- `results/tier-comparison.md` — headline matrix + per-tier sub-metrics

Both are **public-safe by construction**: only model names are recorded, never a
URL, host, IP or key. `writeComparisonReport()` scans the serialized JSON and
Markdown for URLs, IPv4 literals, bearer tokens and key-shaped strings and
returns any hit (`leaks`) so a regression fails loudly.

## Scales

| Scale | Slice size | Intended use |
|---|---|---|
| `quick` | 3–6 items per suite (~20 queries, ~130 docs) | hermetic CI, `bun test` (< 5 s, zero network) |
| `standard` | 30–60 items per suite (~200 queries, ~1 200 docs) | default end-to-end run |
| `full` | 120–180 items, full SciFact corpus (5 183 docs) | release evidence |

Mock-mode wall clock on a laptop: `quick` ≈ 3 s, `standard` ≈ 1 min for all four
tiers. Live runs are dominated by embedding, rerank and ingest-model latency.

## Hermetic tests

```
npx tsc --noEmit -p evals/tier-ladder/tsconfig.json
bun test evals/tier-ladder/test
```

The test runs the entire 4-tier ladder once in `--mock --scale quick` and asserts:
all four tiers execute, every metric is a probability in `[0, 1]`, composites stay
in `[0, 100]`, deltas are relative to Tier A, Tier D's graph is typed while A/B/C
stay structural, the per-run embedding cache is reused between Tier C and D,
governance retraction leaves zero forbidden hits, and the written JSON/Markdown
contain no URLs or secrets. Remaining cases cover split-hash determinism, mock
transport determinism and CLI/env parsing.

## CLI

```
--scale quick|standard|full   frozen-slice size (default: standard)
--mock                        deterministic mock transports, zero network
--tiers a,b,c,d               limit the ladder
--suites <id,...>             limit the suites
--out <dir>                   report directory (default: evals/tier-ladder/results)
--cache-dir <dir>             dataset cache
--help
```

## Write domain

This package lives entirely under `evals/tier-ladder/**`. It imports (never
modifies) `@mocaos/cortex-core`, `@mocaos/cortex-worker`, the shared
`evals/benchmarks/src/fetch.ts` cache resolver and `evals/benchmarks/src/metrics.ts`
(`ndcgAtK`, `recallAtK`, `mrrAtK`, `deterministicSplit`, `computeSplitHash`).
