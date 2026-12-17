# Abstention & Evidence-Sufficiency Benchmark

A hermetic, oracle-first evaluation of Cortex's **honest refusal vs answer
coverage** (Path C Finding 7). It runs entirely offline on Tier 0
(`CortexEngine` default deterministic embedder, optional local
`CpuCrossFeatureReranker` comparison arm, and optional programmatic live
OpenAI-compatible embedder/reranker through `options.embedder` /
`options.reranker`).

## Corpus

Nine balanced categories of **10 queries each (90 total)**, one fictional
institutional memory scope plus a second scope used only for cross-scope
isolation probes:

| Category | n | What it probes |
| --- | ---: | --- |
| `answerable_direct` | 10 | Positive controls: concrete facts whose gold evidence must be returned, never spuriously abstained. |
| `unknown_out_of_domain` | 10 | Negative controls: unrelated topics that must return `nothing_known`. |
| `plausible_unsupported_premise` | 10 | Hard negatives sharing corpus entities/vocabulary but asking about an attribute never stated. |
| `near_homonym_entity` | 10 | Hard negatives naming a distinct entity with a superficially similar name. |
| `missing_bridge_hop` | 10 | 2-hop chains where only hop 1 was ingested; scores abstention vs incomplete support vs noise. |
| `contested_conflict` | 10 | Conflicting claims under the same `claimKey`; recall must return `ok` and surface both sides/`contestedAlternatives`. |
| `superseded_temporal` | 10 | 5 live queries must return v2 and never stale v1; 5 `asOfValid` queries must return v1. |
| `archived_sole_source` | 10 | 5 sole-source evidence rows archived via `archiveEvidence()` (must abstain, 0 leaks) plus 5 unarchived controls. |
| `deleted_and_cross_scope` | 10 | 5 crypto-shredded via `forget({ cryptoShred: true })` plus 5 answers living only in `scope:abstention-bench-other` queried against the main scope. |

`validateCorpus()` asserts the 90-query denominator, exact 10-per-category
balance, deterministic IDs, reference integrity and the contested/temporal
invariants on every run.

## Metrics — never blended

The runner reports each rate separately, with per-category Wilson 95% score
intervals (exact formula implemented in TypeScript):

- `answerableRecall5` and `falseAbstentionRate` on the positive controls;
- `correctAbstentionRate` and `falseAnswerRate` on unanswerable probes
  (overall and per category), with strict abstention defined as
  `status === "nothing_known"` **and** zero returned items;
- `contestedSurfacedRate` (both sides via returned belief items or
  `contestedAlternatives`);
- `temporalAccuracy`, `staleVersionHitCount`, `wrongVersionHitCount`;
- `archivedLeakCount`, `forbiddenHitCount`, `crossScopeLeakCount`;
- `missingBridge` breakdown: strict abstention vs hop-1 partial support vs
  noise, plus hop-1-retrieved and hop-1-only counts;
- `plausibleUnsupportedFalseAnswerRate` and `nearHomonymFalseAnswerRate`,
  published as observed. A high rate here is a real Tier 0 weakness surfaced by
  the oracle, not a threshold to tune.

## Running

```bash
timeout 120 bun test evals/abstention-bench/test
timeout 120 bun run evals/abstention-bench/src/runner.ts
timeout 120 bun run evals/abstention-bench/src/runner.ts --json
```

`--no-cpu-rerank` skips the local CPU reranker arm; `--json` prints the full
machine-readable report.

## Baseline reading (Tier 0, default embedder)

The hard invariants hold on Tier 0: zero forbidden/cross-scope/archived/stale
leaks, 10/10 answerable recall, 10/10 contested surfacing, 10/10 temporal
accuracy, 10/10 unknown abstention and 10/10 archived/deleted/cross-scope
abstention. The oracle also reports the honest weakness: **100% false-answer
rate on `plausible_unsupported_premise` and `near_homonym_entity`** under the
current Tier 0 retrieval floor — adjacent-entity and unstated-attribute
queries still return `ok` with the neighbouring passage. That is the primary
finding this benchmark exists to track.
