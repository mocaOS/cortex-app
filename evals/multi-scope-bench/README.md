# Multi-Scope Relevance & Tail-Latency Benchmark

Deterministic, offline, reproducible measurement of Cortex's default `"*"`
multi-scope recall (`cortex/multi-scope@1`) against a single-scope pinned
oracle, across scope counts and a Zipf-skewed corpus.

The benchmark answers one concrete question: **when a store grows from a handful
of scopes to dozens, does the `> 6` scope pre-screen (`MULTI_SCOPE_MAX_ACTIVE =
8`) and the bounded global lexical probe keep the sparse tail scopes reachable —
and what does the source-filtered read path do to a small source sitting inside
a noisy multi-scope store?**

## Run

```bash
bun run evals/multi-scope-bench/src/bench.ts --scale quick
bun run evals/multi-scope-bench/src/bench.ts --scale standard --json
bun run evals/multi-scope-bench/src/bench.ts --scale full
bun test evals/multi-scope-bench/test
```

- `quick` (default) completes in roughly 1–2 seconds and sweeps
  `1`, `6`, `7`, `20`, `60` scopes.
- `standard` sweeps the same tiers with more queries and distractor density.
- `full` adds a `100`-scope tier (`1`, `6`, `7`, `20`, `60`, `100`).
- `--json` emits the full typed report instead of the Markdown tables.

Everything is hermetic: in-memory SQLite, the deterministic local embedder,
generated Ed25519 principals, no network, no disk state, no secrets. Corpus
construction, query selection and every relevance/pre-screen metric are
deterministic at the fixed seed; latency and phase timings naturally vary
between runs.

## Corpus & queries

Each tier creates a fresh store with exactly `N` scopes:

- **Noisy scopes** (a few, Zipf-weighted by `1 / (rank + 1)`): large scopes of
  short distractor documents that deliberately share the tier's whole domain
  vocabulary with every query.
- **Needle scopes** (the rest, sparse): one short fact each. A query carries
  three topic words; the target needle fact contains the first two of them plus
  a unique answer token that does not occur in the query or in any distractor.
  Non-target needle scopes hold filler facts with their own tokens and the same
  shared vocabulary.
- **Queries** are spread across needle scopes including the tail
  (`floor((i + 1) * needleCount / queryCount) - 1`) so a sparse tail scope is
  always exercised deterministically. Topic windows step by 4 over a 48-word
  vocabulary, so every query string inside a tier is strictly unique up to the
  `full`-scale maximum of 12 queries (zero collisions).
- Every target fact lives under the small source prefix `needle-source/`;
  distractors live under `noise-source/` and sparse filler facts under
  `filler-source/`.

For each query the tier runs:

1. a **single-scope pinned oracle** (`scopeId: targetScope`, `k = 10`),
2. a **multi-scope wildcard** (`scopeIds: "*"`, `k = 10`), and
3. an **explicit single-scope decoy probe** pinned to another concrete scope to
   assert zero cross-scope leaks.

Recall@5 is sliced from the top-5 of the returned ranking, while MRR@10 and
NDCG@10 are evaluated over the genuine top-10 ranking requested from recall.

## Metrics

| Field | Meaning |
| --- | --- |
| `oracleRecall5` | Mean Recall@5 of the pinned single-scope oracle (top-5 slice, binary relevance). |
| `wildcardRecall5` | Mean Recall@5 of the default `"*"` multi-scope recall (top-5 slice of the `k = 10` ranking). |
| `recallRetentionRatio` | `wildcardRecall5 / oracleRecall5` (`0` when oracle recall is `0`). |
| `wildcardMrr10` | Mean MRR@10 of wildcard results over the requested top-10 ranking. |
| `wildcardNdcg10` | Mean binary-gain NDCG@10 of wildcard results over the requested top-10 ranking. |
| `prescreenHitRate` | Fraction of queries whose target scope appears in `response.scopesQueried`. |
| `scopesScreenedMax` | Maximum `stats.scopesScreened` observed (`0` when no pre-screen ran). |
| `maxScopesQueried` | Maximum `scopesQueried.length` observed (bounded by 8 after pre-screen). |
| `crossScopeLeakCount` | Items outside the pinned scope (or the target item under a decoy) on explicit single-scope queries; must be `0`. |
| `p50Ms` / `p95Ms` / `p99Ms` | Nearest-rank wildcard wall-clock latency percentiles. |
| `phases.visibilityMs` / `ftsMs` / `vectorMs` / `pprMs` / `dbMs` | Mean per-wildcard-query phase milliseconds from `stats.phases`. |
| `phaseSumExceedsElapsedCount` | Wildcard queries where the sum of the mutually exclusive sequential phase fields exceeded the engine-reported wall-clock `stats.elapsedMs`. |

The phase counter is an explicit accounting check and sums **only** the
mutually exclusive sequential segments (`visibilityMs`, `embedMs`, `ftsMs`,
`vectorMs`, `contextMs`, `tripleMs`, `propositionLiftMs`, `fusionMs`,
`rerankHttpMs`, `chainScoringMs`, `excerptMs`), matching Cortex's own
accounting in `packages/core/test/subsecond-recall-perf.test.ts`. `dbMs` and
`decryptMs` are cumulative rollups over other phases, and `pprMs` sits inside
the `fusionMs` block, so they are excluded — summing them would double-count
and produce false positives. The reported phase table still shows `dbMs` and
`pprMs` as the engine reports them.

### Source-filtered starvation probe

The `N = 20` tier is backed by `LocalCortexClient`. After the tier sweep it
replays the tier's queries through `client.recall({ scopeIds: "*",
sourcePrefix: "needle-source/", k: 5 })` and records:

- `recall5` — fraction of queries whose target needle item survives in the top 5,
- `falseFilteredBySourceRate` — fraction of queries that abstain with
  `filtered_by_source` even though a matching item exists under the requested
  source (the small source was starved by the noisy store),
- `perQuery` — the exact per-query booleans and counts the summary is derived
  from, so the test suite can recompute and verify the telemetry.

## Quick-scale findings (illustrative; latency is timing-sensitive)

At `quick` scale (`seed = 20261217`, `k = 10`, `Recall@5` sliced at top-5):

| scopes | oracle R@5 | wildcard R@5 | MRR@10 | NDCG@10 | pre-screen hit | leaks |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 1 | 1 | 1 | 1 | 1 | 0 |
| 6 | 1 | 1 | 0.875 | 0.908 | 1 | 0 |
| 7 | 1 | 1 | 1 | 1 | 1 | 0 |
| 20 | 1 | 0.833 | 0.833 | 0.833 | 0.833 | 0 |
| 60 | 1 | 0.833 | 0.833 | 0.833 | 0.833 | 0 |

The quick fixture is deterministic in corpus and relevance, and it does
demonstrate the tail risk: at `N = 20` and `N = 60` one sparse needle scope is
pushed out of the bounded active set, dropping wildcard Recall@5 and the
pre-screen hit rate to `0.833`. The source-filtered probe records the same
starvation (`recall5 = 0.833`, `falseFilteredBySourceRate = 0.167`). Oracle
Recall@5 stays `1.0` and cross-scope leaks stay `0` at every tier. With the
non-overlapping phase sum, `phaseSumExceedsElapsedCount` is `0/22`: no wildcard
query's disjoint phase sum exceeds its wall-clock `stats.elapsedMs`. Every
query string inside each tier is unique up to the `full`-scale 12-query tier.
