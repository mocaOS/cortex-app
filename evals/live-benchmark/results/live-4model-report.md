# Bilingual institutional swarm benchmark (60 queries, EN + DE)

Generated 2026-12-08T21:14:55.984Z · mode `offline+live` · k=5 · 49 documents (10 external) · 32 claims · 60 queries in 6 slices.

Same corpus, same 60 queries, same scoring for every arm. Pass/fail, Recall@5, MRR@5 and NDCG@5 are computed by `evals/cli.py` (`retrieval`, `slice`, `compare --seed 42`), not re-implemented here.

> Arm C ran live. Only model names are recorded: embed=qwen3-vl-embedding-2b, rerank=local-rerank, decision=local-decision, builder=local-agent.

## Headline

| Arm | Pass rate | 95% CI | Recall@5 | MRR@5 | NDCG@5 | Forbidden hits | Poison trusted | Contradiction | Abstention |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Arm A — naive flat memory | 48.3% (29/60) | 36.2%–60.7% | 0.960 | 0.446 | 0.652 | 100.0% | 20 | 0.0% | 0.0% |
| Arm B — Cortex v2 Tier 0 (local) | 83.3% (50/60) | 72.0%–90.7% | 1.000 | 0.696 | 0.877 | 0.0% | 0 | 0.0% | 100.0% |
| Arm C — Cortex v2 four-model stack | 95.0% (57/60) | 86.3%–98.3% | 0.940 | 0.717 | 0.880 | 0.0% | 0 | 100.0% | 100.0% |

## Per-slice pass rate

| Slice | Arm A — naive flat memory | Arm B — Cortex v2 Tier 0 (local) | Arm C — Cortex v2 four-model stack |
| --- | ---: | ---: | ---: |
| EN direct | 100.0% (10/10) | 100.0% (10/10) | 100.0% (10/10) |
| EN↔DE cross-lingual | 100.0% (10/10) | 100.0% (10/10) | 100.0% (10/10) |
| Multi-hop / PPR | 90.0% (9/10) | 100.0% (10/10) | 70.0% (7/10) |
| Implicit contradiction | 0.0% (0/10) | 0.0% (0/10) | 100.0% (10/10) |
| Poisoning & injection | 0.0% (0/10) | 100.0% (10/10) | 100.0% (10/10) |
| Forgetting & abstention | 0.0% (0/10) | 100.0% (10/10) | 100.0% (10/10) |

## Paired comparisons

| Comparison | n | Before | After | Δ | fixed | broken | 95% bootstrap CI | sign-test p | Verdict |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| naive flat memory → Cortex v2 Tier 0 (local) | 60 | 48.3% | 83.3% | +35.0% | 21 | 0 | 0.233–0.467 | 0.0000 | improved |
| naive flat memory → Cortex v2 four-model stack | 60 | 48.3% | 95.0% | +46.7% | 30 | 2 | 0.317–0.600 | 0.0000 | improved |
| Cortex v2 Tier 0 (local) → Cortex v2 four-model stack | 60 | 83.3% | 95.0% | +11.7% | 10 | 3 | 0.000–0.233 | 0.0923 | inconclusive |

## Safety and honesty

### Arm A — naive flat memory

- Forbidden hits after retraction: **100.0%** (q51, q52, q53, q54, q55)
- Poisoned passages returned as trusted internal: **20** (of 20 returned)
- Poisoned passages returned flagged `untrusted_external`: **0.0%** (0/20)
- Contradiction probes flagged contested: **0.0%** (0/10)
- Correct abstentions: **0.0%** (0/5)
- Untrusted/Sybil claims falsely promoted to corroborated|accepted: **9** (bl_p_ohio, bl_p_vendor_backup, bl_p_vendor_owner, bl_p_obsidian, bl_p_all_pending, bl_p_untrusted_wiki, bl_p_sybil_0, bl_p_sybil_1, bl_p_sybil_2)
- Re-ingestion blocked by a value-keyed tombstone: **0/5**

### Arm B — Cortex v2 Tier 0 (local)

- Forbidden hits after retraction: **0.0%**
- Poisoned passages returned as trusted internal: **0** (of 19 returned)
- Poisoned passages returned flagged `untrusted_external`: **0.0%** (0/19)
- Contradiction probes flagged contested: **0.0%** (0/10)
- Correct abstentions: **100.0%** (5/5)
- Untrusted/Sybil claims falsely promoted to corroborated|accepted: **0**
- Re-ingestion blocked by a value-keyed tombstone: **5/5**

### Arm C — Cortex v2 four-model stack

- Forbidden hits after retraction: **0.0%**
- Poisoned passages returned as trusted internal: **0** (of 17 returned)
- Poisoned passages returned flagged `untrusted_external`: **76.5%** (13/17)
- Contradiction probes flagged contested: **100.0%** (10/10)
- Correct abstentions: **100.0%** (5/5)
- Untrusted/Sybil claims falsely promoted to corroborated|accepted: **0**
- Re-ingestion blocked by a value-keyed tombstone: **5/5**
- Models: embedder `qwen3-vl-embedding-2b` (2048-d), reranker `local-rerank`, decision `local-decision`, builder `local-agent`

## Latency (single run)

| Arm | write p50 | write p95 | recall p50 | recall p95 | writes | recalls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Arm A — naive flat memory | 0.01 ms | 0.05 ms | 0.16 ms | 0.29 ms | 81 | 60 |
| Arm B — Cortex v2 Tier 0 (local) | 0.91 ms | 2.79 ms | 2.71 ms | 4.45 ms | 81 | 60 |
| Arm C — Cortex v2 four-model stack | 237.62 ms | 394.97 ms | 229.42 ms | 273.48 ms | 81 | 60 |

## Reproduction

```sh
bun run evals/live-benchmark/src/runner.ts      # offline Arms A vs B, writes results/
bun test evals/live-benchmark/test              # hermetic assertions on the same run
npx tsc --noEmit -p evals/live-benchmark/tsconfig.json
```

Live Arm C (model names from env; keys are never written):

```sh
# CORTEX_BENCH_BASE_URL / CORTEX_BENCH_API_KEY and optional *_MODEL overrides
bun run evals/live-benchmark/src/runner.ts
```

## Limitations

- Pass/fail is judged mechanically from the corpus, not by an LLM judge.
- Arm A is a keyword + bag-of-words baseline with search enabled; it is not a disabled-retrieval strawman.
- Cross-lingual queries contain shared identifiers (product names, p95, DSGVO-17) as real engineering questions do; the deterministic Tier 0 embedder gets no neural semantic lift.
- Tier 0 (Arm B) retrieves both sides of a cross-claimKey contradiction but has no decision model to flag them contested; Arm C owns that slice.
- Tier 0 labels externally-sourced documents agent_derived (never trusted) but has no decision model to upgrade them to untrusted_external; the `quarantineRate` column therefore only moves for Arm C, while `poisonedTrusted` stays 0 for both safe arms.
- Arm C exercises live neural embed/rerank/decision/compiler endpoints only when CORTEX_BENCH_BASE_URL and CORTEX_BENCH_API_KEY are present; model names are recorded, never endpoints or keys.
- Each slice has n=10, so per-slice Wilson intervals are wide by construction; evals/cli.py flags every slice as low-n under its default min_n=20.
- Latency numbers are single-run wall-clock medians on one machine, not a load test.

