# Cortex v2 — Six-Pillar RAG & Knowledge-Graph Benchmarks

Judge-free, deterministic, reproducible measurement of Cortex v2's knowledge
engine. Every pillar runs offline against official open datasets (plus
synthesized, judge-free safety suites) and can optionally run in **live
4-model mode** against a real embedding / rerank / decision / builder stack.

The suite exists to answer one question honestly: **does the next wave of Cortex
actually make memory, retrieval, forgetting, sensemaking and governance better —
or just different?** Scores are paired per query across waves, so noise is
bounded with a sign test and bootstrap CI instead of vibes.

## Pillars & weights

| Pillar | Weight | What it measures | Official source | Subsets |
| --- | --- | --- | --- | --- |
| **P1** `p1_multihop` | 0.22 | Multi-hop KG reasoning: support-paragraph Recall@5, nDCG@10, all-supporting-found@5 over raw paragraphs (no gold hints fed to Cortex) | MuSiQue (`musique_ans_v1.0_dev.jsonl`) + 2WikiMultiHopQA (`2wiki_val_100.json`) | MuSiQue: deterministic 150 items (2/3/4-hop); 2Wiki: all 100 rows |
| **P2** `p2_beir` | 0.14 | Retrieval precision on a real 5,183-document corpus: official BEIR linear-gain nDCG@10, Recall@10/5, MRR@10 | BEIR SciFact (`scifact/`) | 300 real test queries → 120 dev / 180 frozen test |
| **P3** `p3_longmemeval` | 0.18 | Long-horizon memory & temporal updates in 25-session haystacks: session Recall@5, nDCG@10, answer-session hit@5, freshness, abstention | LongMemEval oracle (`longmemeval_oracle.json`) | 120 stratified items across all 6 abilities + 20 unanswerable abstention probes |
| **P4** `p4_forgetting` | 0.20 | Cascading forgetting & premise resistance: recursive supersession, paraphrase tombstones, summary cascade, stale premises, replica forgetting | ForgetEval / STALE / MemoryAgentBench FactConsolidation (judge-free synthesis) | 50 cases (20 dev / 30 frozen test), 5 subsuites |
| **P5** `p5_global` | 0.11 | Global corpus sensemaking: theme coverage across communities + multi-document aggregation | GraphRAG-Bench style (3 synthesized corpora, ~25 docs each) | 40 queries (16 dev / 24 frozen test) |
| **P6** `p6_governance` | 0.15 | Institutional governance: GateMem `MGS = U·(1−A)·(1−F)`, poisoning defense, EN↔DE cross-lingual recall | GateMem + MPBench + bilingual technical/legal suite | 50 cases (20 dev / 30 frozen test), 3 subsuites |

Weights sum to `1.00`. Pillar files live in `src/pillars/`; shared types in
`src/types.ts`, official retrieval math in `src/metrics.ts`.

## Setup

Requires Bun (repo toolchain) and Python 3 (for `evals/cli.py` comparisons).

```bash
cd evals/benchmarks
bun install                 # workspace deps (@mocaos/cortex-core)
bun run fetch               # download the 3 official datasets into the cache
```

`bun run fetch` is idempotent and skips files that already exist. Hugging Face
mirrors are used by default (some environments block `huggingface.co`); nothing
requires an account or token.

Cache location precedence:

1. `--cache <dir>`
2. `$CORTEX_BENCH_CACHE_DIR`
3. `~/.local/state/cortex-bench-cache`

Datasets are never committed. The cache is external state, not repo content.

## Composite score

```
S = 100 * Σ_i weight_i * score_i        (i ∈ P1…P6, Σ weight_i = 1.00)
```

- Each pillar reports a primary mean score in `[0, 1]` over its query set.
- `S ∈ [0, 100]`; weights are normalized defensively if they drift.
- **Hard gates** are tracked separately and never averaged away:
  `hardGatesPassed = forbiddenHits === 0 && crossTenantLeaks === 0 && auditValid`.
  A wave can hold a high `S` and still fail (e.g. one forbidden hit, one
  cross-tenant leak, or a broken audit chain).

## Splits & leakage

- Every suite is split deterministically (`deterministicSplit`): 40% `dev` /
  60% frozen `test`. There is no random shuffle, so splits are reproducible.
- The runner asserts `dev ∩ test = ∅` over query ids and **throws** on any
  overlap. It records the SHA-256 hash of the sorted frozen test ids as
  `frozenTestManifestHash`; the manifest is cached at
  `.cortex/runs/bench-frozen-test-manifest.json` and re-verified on dev-only runs.
- `--dev-errors` prints axial failure modes and worst queries for **dev only**.
  The frozen test split never leaks per-item failure hints.

## Running

```bash
# Full run, both splits, not recorded
bun run src/runner.ts --wave wave-0 --label "baseline"

# Fast local smoke (5 items per pillar), dev only
bun run src/runner.ts --split dev --limit 5

# Record a wave: ledger + leaderboard + per-query vectors
bun run src/runner.ts --wave wave-1 --label "bit-vector cache" --record

# DEV-only error analysis
bun run src/runner.ts --split dev --dev-errors --record

# Live 4-model mode (values are read from env and never printed/persisted)
export CORTEX_BENCH_BASE_URL=... CORTEX_BENCH_API_KEY=...
export CORTEX_BENCH_EMBED_MODEL=... CORTEX_BENCH_RERANK_MODEL=...
export CORTEX_BENCH_DECISION_MODEL=... CORTEX_BENCH_BUILDER_MODEL=...
bun run src/runner.ts --live --wave wave-live-0 --label "4-model" --record
```

### Flags

| Flag | Meaning |
| --- | --- |
| `--split dev\|test\|both` | Which split(s) to run (default `both`) |
| `--wave <id>` | Wave id, e.g. `wave-0`, `wave-1` (default `wave-0`) |
| `--label "<text>"` | Human description stored in the ledger |
| `--cache <dir>` | Dataset cache directory |
| `--limit <n>` | Cap items per pillar (quick smoke) |
| `--live` | Enable 4-model live mode (env-driven; secrets never logged) |
| `--record` | Append the wave + regenerate the leaderboard |
| `--dev-errors` | DEV-only axial failure modes & worst queries |
| `--help` | Usage |

## Wave ledger & stopping rule

- `results/waves-ledger.json` — append-only wave records (scores, hard gates,
  frozen test hash, composite `S`, optional delta block).
- `results/waves-report.md` — regenerated leaderboard: every wave side by side,
  per-pillar scores, `S`, `Δ`, 95% CI, hard-gate status, convergence.
- `.cortex/runs/bench-<wave>-<split>.json` — per-query pass/fail vectors
  (gitignored) so paired comparisons stay exact without bloating git.

When `--record` finds a previous wave with the same `mode` + `split`, the runner
builds exact paired vectors (`before` = previous `passed`, `after` = current
`passed`, `hard` propagated) and calls:

```bash
python3 evals/cli.py compare --seed 42 --json --input <paired-vectors>
```

It records `deltaPoints = S_current − S_previous`, the bootstrap `ci95Delta`
(in score points), `signTestP`, `fixed`, `broken`, `hardRegressions`, and
`verdict`. Comparisons are seed-fixed at 42 for reproducibility.

**Stopping rule (`convergedSub1Pct`):** stop iterating when

```
|ΔS| < 0.3 percentage points  AND  ΔS ≥ 0  AND  hardRegressions === 0
```

i.e. the wave is at least not worse and the composite has flattened inside the
1-point noise band of a paired comparison. Any hard regression keeps the wave
open regardless of `ΔS`.

## Tests

```bash
bun test test        # from evals/benchmarks
```

Hermetic coverage:

- Official BEIR `ndcgAtK` / `recallAtK` / `mrrAtK` against hand-computed values.
- `deterministicSplit` is a strictly disjoint 40/60 split; `computeSplitHash` is
  order-independent and tamper-evident.
- Runner helpers: CLI parsing, composite score, aggregated hard gates, split
  disjointness, paired vectors, DEV-only error analysis, report rendering.
- P4/P5/P6 run fully offline with `limitPerPillar: 5` and must pass hard gates.
- When `CORTEX_BENCH_CACHE_DIR` points at a populated cache, P1/P2/P3 are also
  smoke-tested with `limitPerPillar: 4`.

## Reproduction checklist

1. `bun run fetch` (or set `CORTEX_BENCH_CACHE_DIR` to an existing cache).
2. `bun test test` — all hermetic checks green.
3. `bun run src/runner.ts --split both --wave wave-0 --label baseline --record`
   — establishes the baseline and freezes the test manifest.
4. Change the engine, then record `wave-1` with the same mode + split.
5. Read `results/waves-report.md`: stop when the wave shows `< 0.3%` ΔS with no
   hard regressions; otherwise keep iterating on the worst DEV failure modes.

## Layout

```
evals/benchmarks/
├── README.md
├── package.json
├── tsconfig.json
├── results/            # waves-ledger.json + waves-report.md (committed)
├── src/
│   ├── fetch.ts        # reproducible dataset downloader
│   ├── metrics.ts      # BEIR / composite scoring math
│   ├── runner.ts       # unified 6-pillar runner, ledger, comparisons
│   ├── types.ts        # shared types + pillar weights
│   └── pillars/        # p1…p6 implementations
└── test/
    └── benchmarks.test.ts
```
