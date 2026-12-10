# BEIR-quick diagnostic — why v1 plain search leads v2 Tier D on four queries

**Question.** In the first comparison, v1's plain `/api/search` scores **78.77 nDCG@10** on the
BEIR `quick` slice while v2 Tier D scores **75.03**. Is v1 genuinely better at single-hop
retrieval, or is this slice noise?

**Short answer.** It is a **four-query slice artifact** dominated by citation-style labels.
v1 wins one query (`q:sf:13`) by one rank and another (`q:sf:36`) by one rank; v2's reranker
helps overall. There is no evidence of a broad single-hop gap, and no simple prefix/weight
knob fixes it. Do not quote this as “v1 beats v2 on single-hop” without the `standard` BEIR
slice.

## Measured numbers (same 21 documents, 4 queries, same models)

| Arm | nDCG@10 | MRR@10 | Recall@10 |
|---|---:|---:|---:|
| v1 plain `/api/search` (vector + keyword + metadata, no rerank) | **0.7877** | **0.7083** | 1.000 |
| v2 Tier D (qwen3 embeddings + `local-rerank`, rerank on) | 0.7503 | 0.6458 | 1.000 |
| v2 Tier D, rerank off | 0.6754 | 0.5417 | 1.000 |
| v2 Tier D, raw-query rerank (no qwen3 instruction prefix) | 0.7317 | 0.6250 | 1.000 |

v2's reranker **helps** overall (`0.6754 → 0.7503`). It is not the cause of the gap.

## Per-query gold ranks

| Query | Gold rank — v1 search | Gold rank — v2 rerank | Gold rank — v2 no-rerank |
|---|---|---|---|
| `q:sf:5` | 1 | 1 | 1 |
| `q:sf:13` | **3** | **4** | 3 |
| `q:sf:36` | **2 and 4** | **3 and 4** | 3 and 4 |
| `q:sf:49` | 1 | 1 | 2 |

- `q:sf:13` (“5% of perinatal mortality is due to low birth weight”) has gold `sf:1606628` —
  a paper titled *“Estimates of global prevalence of childhood underweight in 1990 and 2015”*.
  The abstract contains no “birth weight”, “perinatal” or “mortality”; it is a citation-style
  label, not a semantic match. v2's reranker moves it from rank 3 to rank 4.
- `q:sf:36` (“A deficiency of vitamin B12 increases blood levels of homocysteine”) has two
  gold papers; v1 puts one at rank 2, v2 at rank 3.
- The v2 reranker fixes `q:sf:49` (gold rank 2 without rerank → rank 1 with rerank), which is
  why rerank wins overall despite the `q:sf:13` regression.

## What was ruled out

| Experiment | Result |
|---|---|
| v2 rerank on vs off | Rerank helps: 0.6754 → 0.7503. Keep it. |
| Query embedding prefix (qwen3 `Instruct: … Query: …`) vs raw | No effect on nDCG/MRR. |
| Rerank instruction prefix vs raw rerank query | Prefix helps: 0.7503 vs 0.7317. v2 already uses the better one. |
| Fusion weights: FTS `2 → 0.3`, PPR `1.4 → 0.2`, vector calibrated `1` | No change (0.7503). Not a simple weight knob. |
| `convexFusion=false` | Worse: 0.7317. |
| `fairPacking=false` / `propositionLift=false` | No change. |

## What remains plausible

1. **Citation-label vs semantic ranking.** SciFact qrels reward the paper cited as evidence,
   which can use different wording than the claim. v2's semantic reranker prefers topically
   closer papers; v1's lexical/vector fusion happens to keep the cited paper one rank higher.
2. **Different keyword indexes.** v1 uses Neo4j Lucene fulltext; v2 uses SQLite FTS5 + Porter
   BM25. On scientific claims, analyzer/tokenization differences can move one rank. Not
   isolated yet.
3. **Chunking and vector index.** v1 indexes 500-token chunks in Neo4j; v2 indexes evidence
   plus quantized in-memory vectors. Not isolated yet.
4. **Four-query noise.** One rank on one query moves this slice by ~0.07 nDCG. A 4-query
   slice cannot support a broad claim.

## Improvement hypotheses for future sessions

1. **Re-run BEIR `standard` (60 queries) before tuning.** If v2 is behind there, it is a real
   single-hop gap; if not, this diagnostic is only a quick-slice artifact.
2. **Add a citation/lexical-prior arm or analyzer experiment.** Try a Lucene-like exact-term
   arm or a citation-style prior on scientific text; measure on `standard`, not `quick`.
3. **Calibrate the rerank fusion.** A reciprocal-rank blend of pre-rerank and post-rerank
   scores could keep `q:sf:13`'s lexically strong candidate at rank 3 without losing
   `q:sf:49`'s rerank win. Test `rerankerFusionProfile` weights, not the leg weights.
4. **Add per-query dump/diff to the harness.** Future runs should emit `--dump-queries` for
   both v1 and v2 so a session can compare gold-rank distributions instead of aggregates.
5. **Test `minCosine` / candidate overfetch.** Not isolated; a calibration change could move
   the citation-label cases without touching the rest.

## Reproduction

The diagnostic scripts live with the external harness:

```bash
# v1 per-query rankings (21 BEIR quick docs)
bun diag_v1_beir.ts

# v2 rerank on/off + prefix matrix
CORTEX_LLM_API_KEY=… CORTEX_LLM_BASE_URL=… bun diag_beir_matrix.ts

# v2 fusion-weight variant (copied core)
CORTEX_LLM_API_KEY=… CORTEX_LLM_BASE_URL=… bun diag_beir_weights.ts

# v2 ablations (convexFusion / fairPacking / propositionLift)
CORTEX_LLM_API_KEY=… CORTEX_LLM_BASE_URL=… bun diag_beir_ablate.ts
```

The decisive next run is `--suite beir_scifact --scale standard` on both systems; do not
promote the quick-slice delta into the published comparison.
