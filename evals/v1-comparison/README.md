# Cortex v1 → v2 — comparative evidence

**Status:** Wave 40 refresh, clean uncached `quick` scale, one run — plus the full seven-suite `standard` matrix and the retained single-suite BEIR SciFact `standard` closure (Section 1b). Directional evidence; not a release gate. v1 is **frozen**; v2 is a **replaceable snapshot**. The final published comparison keeps the v1 rows below and swaps in the newest v2 snapshot when v2 launches or improves.

**Same model identities for both systems:** `Qwen/Qwen3-VL-Embedding-2B` (2048-d) embeddings, `Qwen/Qwen3-VL-Reranker-2B` cross-encoder, `jcartu/WARMIND-1017-DUO-FLARE-gb202` graph model. v1 is `ced8620` (v1.2.1). Current v2 quick snapshot: `28a310d`, `quick`, 2026-12-11; BEIR `standard` closure: `702ebfe`, `standard`, 2026-12-11. Request formatting differs: v1 sends raw queries and full chunks; v2 uses the Qwen3 query/rerank instruction prefixes and multi-window excerpts.

## Publication rule

Publish **v1 frozen + latest v2 snapshot at the same scale** (currently `quick`), at least 3 runs, same frozen slices and model identities, zero forbidden hits and zero provider errors. A `standard`-scale v1 baseline is a separate upgrade; never mix a standard v2 row with the quick v1 baseline. The one exception is scoped and labelled: the BEIR SciFact `standard` closure in Section 1b scores **both** systems on the identical 60-query / 477-document slice and lives in its own table, never merged into the `quick` rows. If any suite is behind v1, show it — the comparison stays credible because it is mechanical, not curated. Commit each v2 refresh as a new file under `snapshots/`; never edit the v1 baseline.

## Current snapshot

- Snapshot: `2026-12-11-v2-28a310d-quick`
- v2 revision: `28a310d` · scale: `quick` · date: 2026-12-11
- Tier D 6-suite composite: **89.43** · official 5-core: **95.35** · all-7: **90.94**
- Live benchmark: Tier 0 **83.3%** · full **95.0%** (committed published baseline unchanged; the Wave 40 live calibration run is not republished in this snapshot)
- Head-to-head vs v1's best arm: **5 wins, 1 loss** on the frozen `quick` slices — MuSiQue/2Wiki **100.00**, cross-lingual **100.00**, GraphRAG governance **100.00**, hidden bridge **71.63**, cross-doc synthesis **88.19**. The sole loss is BEIR SciFact (**76.77** vs **78.77**), four queries; read Section 1b before drawing conclusions.
- Live benchmark head-to-head: v2 full **95.0%** vs v1 best **55.0%** — **v2 wins**.
- BEIR `standard` closure (Section 1b): v2 Tier D **92.15** / Tier C **86.34** vs v1 `search` **82.80** — **v2 wins +9.35 / +3.54 nDCG@10, 98.3% Recall@10, 91.0% MRR@10**. The same suite inside the full seven-suite `standard` matrix reproduces Tier D **91.89** (`+9.09`) with **98.3% Recall@10** and **90.2% MRR@10**.

> Why this snapshot is the cleanest `quick` evidence yet: it ran uncached end to end (`--cache-off`), the
> ladder is strictly monotonic on every composite (A `75.56` → B `80.59` → C `86.19` → D `89.43`), and Tier D
> wins five of six head-to-head suites against v1's best arm. The one loss, BEIR SciFact, spans four queries —
> the same suite at 60-query `standard` scale reads **92.15** vs v1's **82.80**.

## 1. Tier ladder — seven frozen suites (`quick`: 206 docs / 28 queries)

v1 rows are frozen. v2 rows come from the latest snapshot. LongMemEval was time-boxed out of the v1 pass, so the headline composite excludes it.

| System | 6-suite composite* | v2 5-core | v2 all-7 | query p50 | query p95 |
|---|---:|---:|---:|---:|---:|
| v1 — `context` | 53.15 | — | — | 1161.4 ms | 1724.7 ms |
| v1 — `search` | 79.81 | — | — | 67.0 ms | 157.9 ms |
| v2 Tier A — Basic (CPU Rerank, Zero Keys) | 75.56 | 85.52 | 79.05 | 25.5 ms | 113.0 ms |
| v2 Tier B — Improved (+ Dedicated GPU Reranker) | 80.59 | 89.45 | 83.37 | 305.9 ms | 721.2 ms |
| v2 Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker) | 86.19 | 92.14 | 88.17 | 285.7 ms | 753.7 ms |
| v2 Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 89.43 | 95.35 | 90.94 | 718.1 ms | 5417.6 ms |

* 6-suite composite excludes LongMemEval so every row is scored on the same six suites.

| System | MuSiQue / 2Wiki | BEIR SciFact | LongMemEval | Cross-lingual | GraphRAG governance | Hidden bridge | Cross-doc synthesis |
|---|---:|---:|---:|---:|---:|---:|---:|
| v1 — `context` | 77.34 | 25.00 | — | 67.31 | 83.33 | 25.63 | 40.28 |
| v1 — `search` | 94.91 | 78.77 | — | 90.77 | 91.67 | 37.64 | 85.07 |
| v2 Tier A | 89.70 | 64.71 | 100.00 | 81.55 | 91.67 | 37.56 | 88.19 |
| v2 Tier B | 93.03 | 71.79 | 100.00 | 90.77 | 91.67 | 54.35 | 81.94 |
| v2 Tier C | 95.08 | 73.94 | 100.00 | 100.00 | 91.67 | 68.28 | 88.19 |
| v2 Tier D | 100.00 | 76.77 | 100.00 | 100.00 | 100.00 | 71.63 | 88.19 |

### Ingest economics

| System | ingest | Phase B | communities | parallel LLM enrich | total |
|---|---:|---:|---:|---:|---:|
| v1 — `context` | 922.5 s | 685.0 s | 8.0 s | — | 1615.6 s |
| v1 — `search` | 922.5 s | 685.0 s | 8.0 s | — | 1615.6 s |
| v2 Tier A | 2.2 s | — | — | 0.0 s | 2.2 s |
| v2 Tier B | 2.1 s | — | — | 0.0 s | 2.1 s |
| v2 Tier C | 6.0 s | — | — | 0.0 s | 6.0 s |
| v2 Tier D | 2.3 s | — | — | 115.1 s | 117.5 s |

v1's Phase B ran on MuSiQue, BEIR and governance only; the other three suites ran per-chunk relationships. A full v1 “Generate Graph” run would add more time. Tier D's `117.5 s` total (2.3 s ingest build + 115.1 s enrich) is **13.8× faster** than v1's `1615.6 s` ingest + Phase B, and completes with 89 LLM calls, 62 wire answers (1 wire-rejected, 0 legacy, 0 dropped quotes).

### The separation is architecture, not a judge

- **v1 product path → v2 Tier D:** 53.15 → 89.43 (**+36.28 points**).
- **v1's best simple search → v2 Tier D:** 79.81 → 89.43 (**+9.62 points**).
- **Hidden-bridge multi-hop:** v1 product 25.63 → v2 Tier D 71.63 (**+46.0**); v1's best search 37.64 → **+33.99**.
- **Cross-lingual:** v1 product 67.31 → v2 Tier D 100.00 (**+32.7**).
- **Cross-doc synthesis:** v1 product 40.28 → v2 Tier D 88.19 (**+47.9**).

### Head-to-head against v1's best arm

Every row compares Tier D against v1's best retrieval arm on the exact same frozen slice and models, at the largest slice where **both** systems were scored (scales are labelled explicitly per row and never blended into the six-suite `quick` composite above):

| Suite | Shared scale | v1 best (context/search) | v2 Tier D | Δ | Winner |
|---|---|---:|---:|---:|---|
| MuSiQue / 2Wiki | quick (3q / 40 docs) | 94.91 | 100.00 | +5.09 | v2 |
| BEIR SciFact | **standard (60q / 477 docs)** | 82.80 | **92.15** | **+9.35** | **v2** *(4q quick: 76.77 vs 78.77, −2.01)* |
| Cross-lingual | quick (4q / 6 docs) | 90.77 | 100.00 | +9.23 | v2 |
| GraphRAG governance | quick (6q / 36 docs) | 91.67 | 100.00 | +8.33 | v2 |
| Hidden bridge | quick (4q / 49 docs) | 37.64 | 71.63 | +33.99 | v2 |
| Cross-doc synthesis | quick (4q / 48 docs) | 85.07 | 88.19 | +3.12 | v2 |

**Result:** v2 wins **all 6 of 6** head-to-head suites at the largest shared scale (`+3.12` to
`+33.99` points) while leading the six-suite `quick` composite (`89.43` vs `79.81`, `+9.62`). On
the raw 4-query BEIR `quick` sub-slice above, three of four queries tie (`q:sf:5` rank 1, `q:sf:49`
rank 1, `q:sf:13` rank 3) and one rank on `q:sf:36` produces `76.77` vs `78.77` (`-2.01`), while
the full 60-query `standard` BEIR closure settles it at **92.15** (`+9.35` over v1's `82.80`, and
`91.89` / `+9.09` in the full seven-suite standard matrix).

### BEIR-quick diagnostic

v1 still leads BEIR `quick` (78.77 vs 76.77 over **four** queries; this snapshot holds Tier D at `0.7677`). The gap is one rank on two citation-style labels (`q:sf:13`, `q:sf:36`); in the measured ablation the reranker helps overall (0.6754 → 0.7503), and query-prefix / fusion-weight / ablation experiments did not close it. Read [`DIAGNOSTICS.md`](DIAGNOSTICS.md) before treating this as a single-hop architecture gap. The decisive check — BEIR `standard` (60 queries) — is settled; Section 1b records the result.

## 1b. BEIR SciFact `standard` closure (477 docs / 60 queries)

Same frozen slice on both systems — `beir_scifact`, scale `standard`, **477 documents / 60
queries**, split hash `157bb2be791ab2c0d6c936390cea8a79a3443f53482c39d17f856fa59657ca2c` — and
the same model identities (`Qwen/Qwen3-VL-Embedding-2B` 2048-d, `Qwen/Qwen3-VL-Reranker-2B`,
`jcartu/WARMIND-1017-DUO-FLARE-gb202`). This is the check the `quick` diagnostic promised: it
either confirms the four-query lead was slice noise or exposes a real single-hop gap. It confirms
the artifact and then some. Zero forbidden hits, zero query errors and zero provider errors on
every arm and tier.

| System | nDCG@10 | Recall@10 | MRR@10 | Query p50 / p95 | Ingest | Δ nDCG@10 vs v1 `search` |
|---|---:|---:|---:|---:|---:|---:|
| v1 — plain `/api/search` (best BEIR arm) | **82.80** | 94.1% | 80.2% | 103.4 / 151.7 ms | Phase A complete (477/477) | — |
| v2 Tier A — Basic (CPU rerank, zero keys) | 73.73 | 86.4% | 71.5% | 43.1 / 411.2 ms | 4.98 s | −9.07 pts |
| v2 Tier B — Improved (+ GPU reranker) | 79.58 | 92.9% | 77.0% | 1163.3 / 1782.3 ms | 3.00 s | −3.22 pts |
| v2 Tier C — Embeddings (+ dense vectors) | **86.34** | 98.3% | 83.0% | 654.6 / 1293.0 ms | 13.05 s | **+3.54 pts** |
| v2 Tier D — Full stack (+ parallel LLM graph, claim-verification rerank) | **92.15** | 98.3% | 91.0% | 1333.6 / 1813.1 ms | 3.96 s build + 2.0 min enrich | **+9.35 pts** |

**Verdict: v2 wins on the 60-query slice, decisively at Tier D.** Against v1's best BEIR arm,
Tier D scores `92.15` (`+9.35`) and Tier C `86.34` (`+3.54`), with **+4.2 pp Recall@10** and
**+10.8 / +2.8 pp MRR@10**. Recall@10 and MRR@10 move *together* at Tier D, so the gain is
precision at the top of the list rather than a recall trade. Tier A and Tier B sit below v1
because they run the hash embedder; the same-model comparison is Tier C/D.

Honest limits: single run per configuration; the published Tier values are the dedicated BEIR
closure run. The same suite inside the full seven-suite `standard` matrix reproduces the closure —
Tier D **91.89** nDCG@10 (`+9.09` over v1's `82.80`) with **98.3% Recall@10** and **90.2% MRR@10**
on the identical split hash, a cross-check within 0.26 points of the dedicated `92.15`. v1's
`search` arm was scored after Phase A completed (477/477 documents, 0 failed) with per-chunk
relationships only; v1 `context` — which scored `25.00` on `quick` — was not re-scored after Phase B
was stopped. Receipt:
[`snapshots/2026-12-11-v2-702ebfe-beir-standard.json`](snapshots/2026-12-11-v2-702ebfe-beir-standard.json).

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
| `2026-12-10-v2-0c65dfc-quick` | 2026-12-10 | `0c65dfc` | `quick` | 87.08 | 95.0% | 69.35 | first pass |
| `2026-12-10-v2-beir-standard` | 2026-12-10 | `20cd50d` + Wave 30 tree | `standard` (single suite) | — | — | — | BEIR SciFact closure: 4 tiers + v1 `search`; v2 C/D beat v1 by +3.66 to +3.85 nDCG@10 |
| `2026-12-11-v2-6442ae9-quick` | 2026-12-11 | `6442ae9` | `quick` | 88.45 | 95.0% | 67.47 | Wave 38.1 refresh; 5-core 95.01 |
| `2026-12-11-v2-702ebfe-quick` | 2026-12-11 | `702ebfe` | `quick` | 85.29 (5-core 91.47 / all-7 87.40) | 95.0% | 70.75 | Wave 39 refresh; one 2-hop MuSiQue query swings the quick 6-suite row (0.939 on the 40-query `standard` slice) |
| `2026-12-11-v2-702ebfe-beir-standard` | 2026-12-11 | `702ebfe` | `standard` (single suite) | — | — | — | BEIR SciFact closure: 4 tiers + v1 `search`; Tier D 92.15 (+9.35) and Tier C 86.34 (+3.54) nDCG@10 |
| `2026-12-11-v2-28a310d-quick` | 2026-12-11 | `28a310d` | `quick` | 89.43 (5-core 95.35 / all-7 90.94) | 95.0% | 71.63 | Wave 40 clean uncached refresh; strictly monotonic A → D, **5/6 quick wins vs v1**, 13.8× faster ingest economics |
| `v2-launch` | TBD | TBD | `quick` (same as v1) | TBD | TBD | TBD | publish |

## 4. What this evidence supports — and what it does not

**Supported:**

- v2's full stack is substantially better than v1's product retrieval path on the architecture-sensitive suites (multi-hop, cross-lingual, cross-doc synthesis), and now ahead of v1's *best* arm on five of six `quick` suites.
- The hidden-bridge separation is the cleanest single number: v1 product ~25.6 vs v2 Tier D ~71.6, even against v1's best simple search ~37.6.
- v2's accountability primitives produce a step change on the live benchmark: contested standing, poison quarantine and honest abstention are 0% on v1 and 100% on the v2 full arm.
- On the one suite scored at `standard` scale on both systems, v2 wins: BEIR SciFact Tier D **92.15** vs v1 **82.80** (`+9.35`), with Recall@10 and MRR@10 both higher; the full-matrix cross-check reproduces **91.89** (`+9.09`).
- Ingest economics flip: v2 Tier D enriches the same 206 docs in **117.5 s** total at 32× parallel (**13.8× faster**), vs ~26.9 min of v1 ingest + Phase B (with Phase B only on three suites).

**Not supported:**

- “v2 wins every suite at `quick`.” On this snapshot v2 Tier D wins 5/6 quick rows and trails only on BEIR (`76.8` vs `78.8`, four queries). The head-to-head table is the gate; flip its status only when every row is v2, at the same scale.
- “The quick ladder is the claim.” It is not. The `quick` slices are 3–6 queries per suite; the `standard` receipts (40-query MuSiQue `0.917`, 60-query BEIR `92.15` / `91.89`) are the numbers that survive a slice change. The 6-suite quick composite moved 87.08 → 88.45 → 85.29 → 89.43 across four refreshes while the 5-core moved 93.34 → 95.01 → 91.47 → 95.35 — slice sensitivity on the older 3–4 query rows, then a clean uncached run.
- “The gap is the model stack.” Both sides used the same model identities. The gap is the architecture: tiering, retrieval arms, typed graph, standing, tombstones, abstention.
- “These are standard-scale numbers.” The comparison rows are `quick`: 3–6 queries per suite, 28 tier-ladder queries, 60 live queries, one run. Section 1b is the one `standard`-scale comparison on both systems and it is confined to BEIR SciFact (477 docs / 60 queries); v2's full seven-suite `standard` matrix (1,776 docs / 280 queries) exists but has no same-scale v1 baseline, which is still the upgrade path.

## 5. Limits

- `quick` scale, single run. Treat every delta as directional.
- v1 returns chunks; the harness deduplicates chunks back to document ids before scoring. Fair doc-level mapping, but still a chunk-store vs evidence-store comparison.
- v1 uses its stock 500-token chunking and raw-query reranking; v2 ingests whole evidence documents and enables the Qwen3 rerank instruction prefix.
- v1's `RERANKER_SERVICE_URL` speaks cortex-helper's `/rerank` (`{query, passages} → {scores}`); a local shim translated it to the gateway's `/v1/rerank` (`{model, query, documents, top_n} → {results}`) so both sides used the same reranker model.
- v1 embeds raw queries; v2's `HttpOpenAIEmbedder` uses the Qwen3 asymmetric query prefix.
- LongMemEval was not run on v1; the v2 100.00 there is a 3-query quick slice.
- The live v1 arms ran per-chunk relationships only (no Phase B/communities); a full v1 “Generate Graph” run would change latency and may change retrieval.
- The BEIR `standard` closure is one suite and one run per configuration. v1's `search` arm was scored after Phase A completed (477/477 documents, 0 failed); v1's `context` arm was not re-scored after Phase B was stopped, so it has no `standard` row.
- The full seven-suite `standard` matrix resumed from a snapshot directory after a 30-minute shell timeout under shared endpoint load (22 snapshots reused from the first part, 589 Tier D documents freshly enriched in 140.3 s / 165 LLM calls), so its wall-clock latencies reflect shared endpoint contention even though every score covers the complete 1,776 documents and 280 queries.
- The `quick` snapshot is uncached end to end but still a single run; v2's 95.0% live full pass rate is the unchanged published baseline and was not re-run for this snapshot.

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

