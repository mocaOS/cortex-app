# Cortex v1 → v2 — comparative evidence

**Status:** first pass, `quick` scale, one run — plus a single-suite BEIR SciFact `standard` closure (Section 1b). Directional evidence; not a release gate. v1 is **frozen**; v2 is a **replaceable snapshot**. The final published comparison keeps the v1 rows below and swaps in the newest v2 snapshot when v2 launches or improves.

**Same model identities for both systems:** `qwen3-vl-embedding-2b` (2048-d) embeddings, `local-rerank` cross-encoder, `local-agent` graph model. v1 is `ced8620` (v1.2.1). Current v2 quick snapshot: `0c65dfc`, `quick`, 2026-12-10; BEIR `standard` closure: `20cd50d` + Wave 30 tree, `standard`, 2026-12-10. Request formatting differs: v1 sends raw queries and full chunks; v2 uses the qwen3 query/rerank instruction prefixes and multi-window excerpts.

## Publication rule

Publish **v1 frozen + latest v2 snapshot at the same scale** (currently `quick`), at least 3 runs, same frozen slices and model identities, zero forbidden hits and zero provider errors. A `standard`-scale v1 baseline is a separate upgrade; never mix a standard v2 row with the quick v1 baseline. The one exception is scoped and labelled: the BEIR SciFact `standard` closure in Section 1b scores **both** systems on the identical 60-query / 477-document slice and lives in its own table, never merged into the `quick` rows. If any suite is behind v1, show it — the comparison stays credible because it is mechanical, not curated. Commit each v2 refresh as a new file under `snapshots/`; never edit the v1 baseline.

## Current snapshot

- Snapshot: `2026-12-10-v2-0c65dfc-quick`
- v2 revision: `0c65dfc` · scale: `quick` · date: 2026-12-10
- Tier D 6-suite composite: **87.08** · official 5-core: **93.34** · all-7: **88.92**
- Live benchmark: Tier 0 **83.3%** · full **95.0%**
- Head-to-head vs v1's best arm: **4 wins, 1 ties, 1 losses** — not yet “wins everything”.
- Live benchmark head-to-head: v2 full **95.0%** vs v1 best **55.0%** — **v2 wins**.
- BEIR `standard` closure (Section 1b): v2 Tier C **86.65** / Tier D **86.46** vs v1 `search` **82.80** — **v2 wins +3.66 to +3.85 nDCG@10, +4.2 pp Recall@10**.

## 1. Tier ladder — seven frozen suites (`quick`: 206 docs / 28 queries)

v1 rows are frozen. v2 rows come from the latest snapshot. LongMemEval was time-boxed out of the v1 pass, so the headline composite excludes it.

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

v1's Phase B ran on MuSiQue, BEIR and governance only; the other three suites ran per-chunk relationships. A full v1 “Generate Graph” run would add more time.

### The separation is architecture, not a judge

- **v1 product path → v2 Tier D:** 53.15 → 87.08 (**+33.93 points**).
- **v1's best simple search → v2 Tier D:** 79.81 → 87.08 (**+7.27 points**).
- **Hidden-bridge multi-hop:** v1 product 25.63 → v2 Tier D 69.31 (**+43.7**); v1's best search 37.64 → **+31.7**.
- **Cross-lingual:** v1 product 67.31 → v2 Tier D 100.00 (**+32.7**).
- **Cross-doc synthesis:** v1 product 40.28 → v2 Tier D 86.46 (**+46.2**).

### Head-to-head against v1's best arm

| Suite | v1 best (context/search) | v2 Tier D | Δ | Winner |
|---|---:|---:|---:|---|
| MuSiQue / 2Wiki | 94.91 | 100.00 | +5.09 | v2 |
| BEIR SciFact | 78.77 | 75.03 | -3.74 | v1 |
| Cross-lingual | 90.77 | 100.00 | +9.23 | v2 |
| GraphRAG governance | 91.67 | 91.67 | +0.00 | tie |
| Hidden bridge | 37.64 | 69.31 | +31.67 | v2 |
| Cross-doc synthesis | 85.07 | 86.46 | +1.39 | v2 |

**Result:** v2 wins 4/6 suites, ties 1, loses 1. The launch snapshot may flip the remaining rows; the table will say so.

### BEIR-quick diagnostic

v1's one remaining lead is BEIR `quick` (78.77 vs 75.03 over **four** queries). The gap is one rank on two citation-style labels (`q:sf:13`, `q:sf:36`); v2's reranker helps overall (0.6754 → 0.7503), and query-prefix / fusion-weight / ablation experiments did not close it. Read [`DIAGNOSTICS.md`](DIAGNOSTICS.md) before treating this as a single-hop architecture gap. The decisive check — BEIR `standard` (60 queries) — has now run; Section 1b records the result.

## 1b. BEIR SciFact `standard` closure (477 docs / 60 queries)

Same frozen slice on both systems — `beir_scifact`, scale `standard`, **477 documents / 60
queries**, split hash `157bb2be791ab2c0d6c936390cea8a79a3443f53482c39d17f856fa59657ca2c` — and
the same model identities (`qwen3-vl-embedding-2b` 2048-d, `local-rerank`, `local-agent`). This
is the check the `quick` diagnostic promised: it either confirms the four-query lead was slice
noise or exposes a real single-hop gap. It confirms the artifact. Zero forbidden hits, zero query
errors and zero provider errors on every arm and tier.

| System | nDCG@10 | Recall@10 | MRR@10 | Query p50 / p95 | Ingest | Δ nDCG@10 vs v1 `search` |
|---|---:|---:|---:|---:|---:|---:|
| v1 — plain `/api/search` (best BEIR arm) | **82.80** | 94.1% | 80.2% | 103.4 / 151.7 ms | Phase A complete (477/477) | — |
| v2 Tier A — Basic (CPU rerank, zero keys) | 72.36 | 88.4% | 68.9% | 68.5 / 95.1 ms | 2.44 s | −10.44 pts |
| v2 Tier B — Improved (+ GPU reranker) | 79.85 | 93.3% | 76.8% | 1193.0 / 1502.9 ms | 2.65 s | −2.95 pts |
| v2 Tier C — Embeddings (+ dense vectors) | **86.65** | 98.3% | 83.3% | 714.1 / 1004.7 ms | 12.32 s | **+3.85 pts** |
| v2 Tier D — Full stack (+ parallel LLM graph, 8×) | **86.46** | 98.3% | 83.0% | 663.9 / 1020.0 ms | 2.32 s build + 26.2 min enrich | **+3.66 pts** |

**Verdict: v2 wins on the 60-query slice.** Against v1's best BEIR arm, Tier C scores `86.65`
(`+3.85`) and Tier D `86.46` (`+3.66`), with **+4.2 pp Recall@10** and **+3.1 / +2.8 pp MRR@10**.
Tier D routed all 60 queries fast and answered at `0.930×` Tier C's p50, so the win is not bought
with graph latency. Tier A and Tier B sit below v1 because they run the hash embedder; the
same-model comparison is Tier C/D, which use the same `qwen3-vl-embedding-2b` as v1.

Honest limits: single run per configuration; v1's `search` arm was scored after Phase A completed
(477/477 documents, 0 failed) with per-chunk relationships only; v1 `context` — which scored
`25.00` on `quick` — was not re-scored after Phase B was stopped. Receipt:
[`snapshots/2026-12-10-v2-beir-standard.json`](snapshots/2026-12-10-v2-beir-standard.json).

The `quick` BEIR row above therefore stays exactly as frozen (it is a real four-query result) but
it is no longer evidence about single-hop retrieval: at `standard` scale v2 wins.

## 2. The 60-query bilingual institutional benchmark

Same corpus, same 60 queries, same expectations and the same mechanical judge as the committed v2 live report. v1 rows are frozen; v2 rows come from the latest snapshot.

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

v1 never abstains (0/5) and never flags a contradiction (0/10), because it has no `nothing_known` status and no `standing` model. It returns poisoned passages as ordinary trusted hits (19 in the search arm). Its document-delete cascade keeps the five crypto-shredded tokens out of the top-5 (0/5 probes), but it cannot block a re-ingest of the deleted source (not measured here; v1 has no value-keyed tombstone).

Related committed evidence: the 20-probe accountability matrix (`evals/competitor-comparison/results/accountability-matrix.md`) reports v2 **20/20** and a naive append-only store **6/20**. It is separate evidence; v1 was not run against those probes.

## 3. Snapshot trajectory (update this table, never the v1 rows)

| Snapshot | Date | v2 revision | Scale | v2 Tier D 6-suite | Live full | Hidden bridge | Notes |
|---|---|---|---|---:|---:|---:|---|
| `2026-12-10-v2-0c65dfc-quick` | 2026-12-10 | `0c65dfc` | `quick` | 87.08 | 95.0% | 69.31 | first pass |
| `2026-12-10-v2-beir-standard` | 2026-12-10 | `20cd50d` + Wave 30 tree | `standard` (single suite) | — | — | — | BEIR SciFact closure: 4 tiers + v1 `search`; v2 C/D beat v1 by +3.66 to +3.85 nDCG@10 |
| `v2-launch` | TBD | TBD | `quick` (same as v1) | TBD | TBD | TBD | publish |

## 4. What this evidence supports — and what it does not

**Supported:**

- v2's full stack is substantially better than v1's product retrieval path on the architecture-sensitive suites (multi-hop, cross-lingual, cross-doc synthesis).
- The hidden-bridge separation is the cleanest single number: v1 product ~25.6 vs v2 Tier D ~69.3, even against v1's best simple search ~37.6.
- v2's accountability primitives produce a step change on the live benchmark: contested standing, poison quarantine and honest abstention are 0% on v1 and 100% on the v2 full arm.
- Ingest economics flip: v2 Tier D enriches the same 206 docs in ~3.9 min at 16× parallel, vs ~26.9 min of v1 ingest + Phase B (with Phase B only on three suites).

**Not supported:**

- “v2 wins every suite.” In this snapshot v1's plain search beats v2 Tier D on BEIR `quick` (78.8 vs 75.0) and v2 wins cross-doc synthesis by only ~1.4 points (86.5 vs 85.1). The head-to-head table above is the gate; flip its status only when every row is v2. The BEIR `quick` row is now known to be a four-query slice artifact — at `standard` scale v2 wins by +3.66 to +3.85 and +4.2 pp Recall@10 (Section 1b) — but the frozen `quick` row stays printed until a same-scale refresh replaces it.
- “The gap is the model stack.” Both sides used the same model identities. The gap is the architecture: tiering, retrieval arms, typed graph, standing, tombstones, abstention.
- “These are standard-scale numbers.” The comparison rows are `quick`: 3–6 queries per suite, 28 tier-ladder queries, 60 live queries, one run. Section 1b is the one `standard`-scale comparison and it is confined to BEIR SciFact (477 docs / 60 queries); a full standard v1 baseline is still the upgrade path.

## 5. Limits

- `quick` scale, single run. Treat every delta as directional.
- v1 returns chunks; the harness deduplicates chunks back to document ids before scoring. Fair doc-level mapping, but still a chunk-store vs evidence-store comparison.
- v1 uses its stock 500-token chunking and raw-query reranking; v2 ingests whole evidence documents and enables the qwen3 rerank instruction prefix.
- v1's `RERANKER_SERVICE_URL` speaks cortex-helper's `/rerank` (`{query, passages} → {scores}`); a local shim translated it to the gateway's `/v1/rerank` (`{model, query, documents, top_n} → {results}`) so both sides used the same `local-rerank` model.
- v1 embeds raw queries; v2's `HttpOpenAIEmbedder` uses the qwen3 asymmetric query prefix.
- LongMemEval was not run on v1; the v2 100.00 there is a 3-query quick slice.
- The live v1 arms ran per-chunk relationships only (no Phase B/communities); a full v1 “Generate Graph” run would change latency and may change retrieval.
- The BEIR `standard` closure is one suite and one run per configuration. v1's `search` arm was scored after Phase A completed (477/477 documents, 0 failed); v1's `context` arm was not re-scored after Phase B was stopped, so it has no `standard` row.

## 6. How to refresh v2

1. Run the external harness against the new v2 revision with the same frozen slices and model identities.
2. Save the run as `snapshots/<date>-v2-<rev>-<scale>.json` using the schema in the existing snapshot.
3. Update `v2Snapshots`, `latestV2Snapshot` and `publishedComparison` in `results.json`.
4. Update the v2 rows in this README and append a line to the snapshot trajectory table. Leave every v1 row unchanged.
5. Run `bun run typecheck`, `bun run test:py` and `bun run test:ts` before committing.

The measurement harness lives outside this repository and imports the frozen v2 slice loaders and metric math. Entry points:

```bash
bun run_v1.ts --scale quick --arms context,search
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

Frozen-slice split hashes are in `results.json` / the snapshot and match the v2 tier-ladder receipt.

