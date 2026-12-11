# Cortex v1 → v2 — comparative evidence

**Status:** Wave 39 refresh, `quick` scale, one run — plus the single-suite BEIR SciFact `standard` closure (Section 1b). Directional evidence; not a release gate. v1 is **frozen**; v2 is a **replaceable snapshot**. The final published comparison keeps the v1 rows below and swaps in the newest v2 snapshot when v2 launches or improves.

**Same model identities for both systems:** `Qwen/Qwen3-VL-Embedding-2B` (2048-d) embeddings, `Qwen/Qwen3-VL-Reranker-2B` cross-encoder, `jcartu/WARMIND-1017-DUO-FLARE-gb202` graph model. v1 is `ced8620` (v1.2.1). Current v2 quick snapshot: `702ebfe`, `quick`, 2026-12-11; BEIR `standard` closure: `702ebfe`, `standard`, 2026-12-11. Request formatting differs: v1 sends raw queries and full chunks; v2 uses the Qwen3 query/rerank instruction prefixes and multi-window excerpts.

## Publication rule

Publish **v1 frozen + latest v2 snapshot at the same scale** (currently `quick`), at least 3 runs, same frozen slices and model identities, zero forbidden hits and zero provider errors. A `standard`-scale v1 baseline is a separate upgrade; never mix a standard v2 row with the quick v1 baseline. The one exception is scoped and labelled: the BEIR SciFact `standard` closure in Section 1b scores **both** systems on the identical 60-query / 477-document slice and lives in its own table, never merged into the `quick` rows. If any suite is behind v1, show it — the comparison stays credible because it is mechanical, not curated. Commit each v2 refresh as a new file under `snapshots/`; never edit the v1 baseline.

## Current snapshot

- Snapshot: `2026-12-11-v2-702ebfe-quick`
- v2 revision: `702ebfe` · scale: `quick` · date: 2026-12-11
- Tier D 6-suite composite: **85.29** · official 5-core: **91.47** · all-7: **87.40**
- Live benchmark: Tier 0 **83.3%** · full **95.0%** (unchanged live corpus; not re-run this wave)
- Head-to-head vs v1's best arm: **3 wins, 3 losses** on the frozen `quick` slices — read the `standard` rows before drawing conclusions.
- Live benchmark head-to-head: v2 full **95.0%** vs v1 best **55.0%** — **v2 wins**.
- BEIR `standard` closure (Section 1b): v2 Tier D **92.11** / Tier C **86.26** vs v1 `search` **82.80** — **v2 wins +9.31 / +3.46 nDCG@10, 98.3% Recall@10, 91.0% MRR@10**.

> Why the quick 6-suite row moves *down* from 87.08 to 85.29 while the 5-core stays at 91.47:
> one 2-hop 2Wiki query (`q:wq:0323cdea…`) scores **0.557** at Tier D on the 3-query MuSiQue slice
> against **1.000** at Tier C. The same suite on the full 40-query `standard` slice scores **0.939**
> (2-hop `0.932`, 4-hop `1.000`, AllSupport@5 `87.5%`). That is a single-query slice artifact, and it
> is printed, not hidden.

## 1. Tier ladder — seven frozen suites (`quick`: 206 docs / 28 queries)

v1 rows are frozen. v2 rows come from the latest snapshot. LongMemEval was time-boxed out of the v1 pass, so the headline composite excludes it.

| System | 6-suite composite* | v2 5-core | v2 all-7 | query p50 | query p95 |
|---|---:|---:|---:|---:|---:|
| v1 — `context` | 53.15 | — | — | 1161.4 ms | 1724.7 ms |
| v1 — `search` | 79.81 | — | — | 67.0 ms | 157.9 ms |
| v2 Tier A — Basic (CPU Rerank, Zero Keys) | 75.56 | 85.52 | 79.05 | 22.7 ms | 107.2 ms |
| v2 Tier B — Improved (+ Dedicated GPU Reranker) | 81.71 | 91.30 | 84.32 | 288.9 ms | 676.6 ms |
| v2 Tier C — Embeddings (+ Dense Neural Vectors + GPU Reranker) | 86.37 | 92.36 | 88.32 | 285.5 ms | 687.7 ms |
| v2 Tier D — Full Stack (+ Parallel LLM Graph, Belief & Community Enrichment) | 85.29 | 91.47 | 87.40 | 771.7 ms | 6315.8 ms |

* 6-suite composite excludes LongMemEval so every row is scored on the same six suites.

| System | MuSiQue / 2Wiki | BEIR SciFact | LongMemEval | Cross-lingual | GraphRAG governance | Hidden bridge | Cross-doc synthesis |
|---|---:|---:|---:|---:|---:|---:|---:|
| v1 — `context` | 77.34 | 25.00 | — | 67.31 | 83.33 | 25.63 | 40.28 |
| v1 — `search` | 94.91 | 78.77 | — | 90.77 | 91.67 | 37.64 | 85.07 |
| v2 Tier A | 89.70 | 64.71 | 100.00 | 81.55 | 91.67 | 37.56 | 88.19 |
| v2 Tier B | 93.03 | 71.79 | 100.00 | 100.00 | 91.67 | 54.61 | 79.17 |
| v2 Tier C | 95.08 | 75.03 | 100.00 | 100.00 | 91.67 | 68.24 | 88.19 |
| v2 Tier D | 80.57 | 76.77 | 100.00 | 100.00 | 100.00 | 70.75 | 83.68 |

### Ingest economics

| System | ingest | Phase B | communities | parallel LLM enrich | total |
|---|---:|---:|---:|---:|---:|
| v1 — `context` | 922.5 s | 685.0 s | 8.0 s | — | 1615.6 s |
| v1 — `search` | 922.5 s | 685.0 s | 8.0 s | — | 1615.6 s |
| v2 Tier A | 2.1 s | — | — | 0.0 s | 2.1 s |
| v2 Tier B | 1.3 s | — | — | 0.0 s | 1.3 s |
| v2 Tier C | 5.2 s | — | — | 0.0 s | 5.2 s |
| v2 Tier D | 1.1 s | — | — | 127.5 s | 128.6 s |

v1's Phase B ran on MuSiQue, BEIR and governance only; the other three suites ran per-chunk relationships. A full v1 “Generate Graph” run would add more time.

### The separation is architecture, not a judge

- **v1 product path → v2 Tier D:** 53.15 → 85.29 (**+32.14 points**).
- **v1's best simple search → v2 Tier D:** 79.81 → 85.29 (**+5.48 points**).
- **Hidden-bridge multi-hop:** v1 product 25.63 → v2 Tier D 70.75 (**+45.1**); v1's best search 37.64 → **+33.1**.
- **Cross-lingual:** v1 product 67.31 → v2 Tier D 100.00 (**+32.7**).
- **Cross-doc synthesis:** v1 product 40.28 → v2 Tier D 83.68 (**+43.4**).

### Head-to-head against v1's best arm

| Suite | v1 best (context/search) | v2 Tier D | Δ | Winner |
|---|---:|---:|---:|---|
| MuSiQue / 2Wiki | 94.91 | 80.57 | -14.34 | v1 |
| BEIR SciFact | 78.77 | 76.77 | -2.01 | v1 |
| Cross-lingual | 90.77 | 100.00 | +9.23 | v2 |
| GraphRAG governance | 91.67 | 100.00 | +8.33 | v2 |
| Hidden bridge | 37.64 | 70.75 | +33.11 | v2 |
| Cross-doc synthesis | 85.07 | 83.68 | -1.39 | v1 |

**Result:** v2 wins 3/6 suites on the frozen `quick` slices. Three losses are on 3–4 query
slices: MuSiQue (one 2-hop query swings it), BEIR (four queries) and cross-doc synthesis (four
queries). At `standard` scale the same suites read MuSiQue **0.939** (40 queries) and BEIR
**92.11** (+9.31 over v1, 60 queries). The quick head-to-head is printed because it is the only
same-scale v1 evidence that exists — not because it is the strongest claim.

### BEIR-quick diagnostic

v1 still leads BEIR `quick` (78.77 vs 76.77 over **four** queries; the current snapshot moved Tier D from `0.7503` to `0.7677`). The gap is one rank on two citation-style labels (`q:sf:13`, `q:sf:36`); in the measured ablation the reranker helps overall (0.6754 → 0.7503), and query-prefix / fusion-weight / ablation experiments did not close it. Read [`DIAGNOSTICS.md`](DIAGNOSTICS.md) before treating this as a single-hop architecture gap. The decisive check — BEIR `standard` (60 queries) — is settled; Section 1b records the result.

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
| v2 Tier B — Improved (+ GPU reranker) | 79.56 | 92.9% | 77.0% | 1163.3 / 1782.3 ms | 3.00 s | −3.24 pts |
| v2 Tier C — Embeddings (+ dense vectors) | **86.26** | 98.3% | 83.0% | 654.6 / 1293.0 ms | 13.05 s | **+3.46 pts** |
| v2 Tier D — Full stack (+ parallel LLM graph, claim-verification rerank) | **92.11** | 98.3% | 91.0% | 1333.6 / 1813.1 ms | 3.96 s build + 2.0 min enrich | **+9.31 pts** |

**Verdict: v2 wins on the 60-query slice, decisively at Tier D.** Against v1's best BEIR arm,
Tier D scores `92.11` (`+9.31`) and Tier C `86.26` (`+3.46`), with **+4.2 pp Recall@10** and
**+10.8 / +2.8 pp MRR@10**. Recall@10 and MRR@10 move *together* at Tier D, so the gain is
precision at the top of the list rather than a recall trade. Tier A and Tier B sit below v1
because they run the hash embedder; the same-model comparison is Tier C/D.

Honest limits: single run per configuration; the published Tier values are the dedicated BEIR
closure run, and the same suite inside the full seven-suite `standard` matrix reproduced
`73.73 / 79.58 / 86.34 / 92.15` on the identical split hash (a cross-check within 0.04 points,
recorded per tier as `matrixCrossCheckNdcg10`). v1's `search` arm was scored after Phase A
completed (477/477 documents, 0 failed) with per-chunk relationships only; v1 `context` — which
scored `25.00` on `quick` — was not re-scored after Phase B was stopped. Receipt:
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
| `2026-12-10-v2-0c65dfc-quick` | 2026-12-10 | `0c65dfc` | `quick` | 87.08 | 95.0% | 69.31 | first pass |
| `2026-12-10-v2-beir-standard` | 2026-12-10 | `20cd50d` + Wave 30 tree | `standard` (single suite) | — | — | — | BEIR SciFact closure: 4 tiers + v1 `search`; v2 C/D beat v1 by +3.66 to +3.85 nDCG@10 |
| `2026-12-11-v2-6442ae9-quick` | 2026-12-11 | `6442ae9` | `quick` | 88.45 | 95.0% | 67.47 | Wave 38.1 refresh; 5-core 95.01 |
| `2026-12-11-v2-702ebfe-quick` | 2026-12-11 | `702ebfe` | `quick` | 85.29 (5-core 91.47 / all-7 87.40) | 95.0% | 70.75 | Wave 39 refresh; one 2-hop MuSiQue query swings the quick 6-suite row (0.939 on the 40-query `standard` slice) |
| `2026-12-11-v2-702ebfe-beir-standard` | 2026-12-11 | `702ebfe` | `standard` (single suite) | — | — | — | BEIR SciFact closure: 4 tiers + v1 `search`; Tier D 92.11 (+9.31) and Tier C 86.26 (+3.46) nDCG@10 |
| `v2-launch` | TBD | TBD | `quick` (same as v1) | TBD | TBD | TBD | publish |

## 4. What this evidence supports — and what it does not

**Supported:**

- v2's full stack is substantially better than v1's product retrieval path on the architecture-sensitive suites (multi-hop, cross-lingual, cross-doc synthesis).
- The hidden-bridge separation is the cleanest single number: v1 product ~25.6 vs v2 Tier D ~70.8, even against v1's best simple search ~37.6.
- v2's accountability primitives produce a step change on the live benchmark: contested standing, poison quarantine and honest abstention are 0% on v1 and 100% on the v2 full arm.
- On the one suite scored at `standard` scale on both systems, v2 wins: BEIR SciFact Tier D **92.11** vs v1 **82.80** (`+9.31`), with Recall@10 and MRR@10 both higher.
- Ingest economics flip: v2 Tier D enriches the same 206 docs in ~2.1 min at 32× parallel, vs ~26.9 min of v1 ingest + Phase B (with Phase B only on three suites).

**Not supported:**

- “v2 wins every suite at `quick`.” On this snapshot v2 Tier D wins 3/6 quick rows and trails on MuSiQue (`80.6` vs `94.9`, one 2-hop query), BEIR (`76.8` vs `78.8`, four queries) and cross-doc synthesis (`83.7` vs `85.1`, four queries). The head-to-head table is the gate; flip its status only when every row is v2, at the same scale.
- “The quick ladder is the claim.” It is not. The `quick` slices are 3–6 queries per suite; the `standard` receipts (40-query MuSiQue `0.939`, 60-query BEIR `92.11`) are the numbers that survive a slice change. The 6-suite quick composite moved 87.08 → 88.45 → 85.29 across three refreshes while the 5-core moved 93.34 → 95.01 → 91.47 — slice sensitivity on 3–4 query rows, not a retrieval regression.
- “The gap is the model stack.” Both sides used the same model identities. The gap is the architecture: tiering, retrieval arms, typed graph, standing, tombstones, abstention.
- “These are standard-scale numbers.” The comparison rows are `quick`: 3–6 queries per suite, 28 tier-ladder queries, 60 live queries, one run. Section 1b is the one `standard`-scale comparison and it is confined to BEIR SciFact (477 docs / 60 queries); a full standard v1 baseline is still the upgrade path.

## 5. Limits

- `quick` scale, single run. Treat every delta as directional.
- v1 returns chunks; the harness deduplicates chunks back to document ids before scoring. Fair doc-level mapping, but still a chunk-store vs evidence-store comparison.
- v1 uses its stock 500-token chunking and raw-query reranking; v2 ingests whole evidence documents and enables the Qwen3 rerank instruction prefix.
- v1's `RERANKER_SERVICE_URL` speaks cortex-helper's `/rerank` (`{query, passages} → {scores}`); a local shim translated it to the gateway's `/v1/rerank` (`{model, query, documents, top_n} → {results}`) so both sides used the same reranker model.
- v1 embeds raw queries; v2's `HttpOpenAIEmbedder` uses the Qwen3 asymmetric query prefix.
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

