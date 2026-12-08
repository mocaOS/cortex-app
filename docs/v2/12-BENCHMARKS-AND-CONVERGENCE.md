# 12 — Public Benchmarks and the `< 0.3%` Convergence Rule

**Status:** normative for `evals/benchmarks/` (the 6-pillar suite, the split discipline and the
stopping rule); descriptive where it restates [`08-ROADMAP-AND-BENCHMARKS.md`](./08-ROADMAP-AND-BENCHMARKS.md).
Keywords MUST / MUST NOT / SHOULD follow RFC 2119.

**Depends on:** [`01-VISION-AND-COMPETITION.md`](./01-VISION-AND-COMPETITION.md) §3.3 (benchmark
credibility), [`02-RECORD-AND-DERIVATION-MODEL.md`](./02-RECORD-AND-DERIVATION-MODEL.md) (two clocks,
derivation, tombstones), [`03-RETRIEVAL-AND-GRAPH-ENGINE.md`](./03-RETRIEVAL-AND-GRAPH-ENGINE.md)
(arms, fusion, PPR), [`05-SWARM-ACCOUNTABILITY-AND-SECURITY.md`](./05-SWARM-ACCOUNTABILITY-AND-SECURITY.md)
(scope, poisoning, sync), [`08-ROADMAP-AND-BENCHMARKS.md`](./08-ROADMAP-AND-BENCHMARKS.md)
(conformance matrix and phases), [`09-MODELS-AND-MULTIMODAL.md`](./09-MODELS-AND-MULTIMODAL.md) §2
(the Tier 0→4 ladder).

**This document answers one question:** *given that vendor memory benchmarks do not reproduce, what
exactly does Cortex v2 measure, how is the frozen test set protected from us, and when are we allowed
to stop iterating?*

Runnable companions (the source of truth when prose and code disagree):

- [`evals/benchmarks/README.md`](../../evals/benchmarks/README.md) — runner, flags, ledger, layout.
- [`evals/benchmarks/results/waves-report.md`](../../evals/benchmarks/results/waves-report.md) — the
  regenerated wave leaderboard.
- [`evals/conformance/README.md`](../../evals/conformance/README.md) — invariant suite (deletion,
  acceptance, poisoning, rebuild, sync).
- [`evals/live-benchmark/README.md`](../../evals/live-benchmark/README.md) — the 3-arm institutional
  delta benchmark against a flat keyword store.

---

## 0. One paragraph

Cortex v2 publishes **one** quality standard: six pillars, 830 judge-free queries drawn from official
open datasets plus synthesized safety suites, 40% open dev and 60% SHA-256-hash-locked frozen test,
scored into a single composite `S ∈ [0, 100]` with hard safety gates evaluated **before** the score is
interpreted. Every architectural wave is recorded in an append-only ledger and compared to the
previous wave on the *same* query ids with an exact sign test and a paired bootstrap at seed 42. We
stop iterating when the held-out composite gain flattens inside `|ΔS| < 0.3` percentage points with
zero hard regressions — and never because a subset of queries was special-cased into passing.

---

## 1. Why vendor memory benchmarks do not reproduce

The 2026 memory-benchmark field fails in five measurable ways. Each one dictates a design rule in §3.

| # | Failure mode | Measured evidence | Rule it forces |
|---|---|---|---|
| 1 | **Same name, different system** | Mem0 publishes **94.4** on LongMemEval; an independent run measured **49.0**. Spreads of **30–45 points** on the same dataset name are normal. | Never compare absolute `S` to a vendor number. Report `S` and compare *our own* waves. |
| 2 | **Corrupted items** | LoCoMo carries **99 score-corrupting errors in 1,540 items**; a benchmark whose labels are wrong cannot be fixed by a better retriever. | Prefer datasets with real qrels; where labels are synthesized, make the expectation mechanical and versioned. |
| 3 | **Judge error** | A standard LLM judge accepted **62.81%** of deliberately wrong answers. | Judge-free formulas: retrieval math, exact set membership, and arithmetic composites. No LLM in the scoring path. |
| 4 | **Harness sensitivity** | One system scored **70.67%** under one harness and **32.33%** under another; Zep self-corrected 84 → **75.14 ± 0.17**. | One harness, committed, with the exact prompt, k, corpus and seed; per-query vectors retained for re-analysis. |
| 5 | **Leaderboard, not conformance** | 69 benchmark-titled papers in one index; the nearest neutral venue needs a publicly reachable endpoint, which excludes local-first systems. | Publish the harness, the raw per-query outcomes and the losses — a matrix someone else can re-run, not a ranking. |

Two consequences run through the rest of this document:

1. **Our numbers are not SOTA claims.** `S = 76.65` on the frozen split means "Cortex v2, this commit,
   this harness, these ids". It does not mean Cortex beats a system that published a differently
   measured number.
2. **Only paired within-system deltas are evidence.** The scientific claim is `S(wave n) vs
   S(wave n−1)` on identical items — which is why the ledger stores pass/fail vectors instead of
   trusting a rounded leaderboard cell.

---

## 2. The suite in one table

Everything is deterministic, offline and account-free. Weights are declared once in
[`src/types.ts`](../../evals/benchmarks/src/types.ts) and normalized defensively at scoring time.

| Pillar | Weight | What it measures | Official source | Dev | Frozen | Total |
| --- | ---: | --- | --- | ---: | ---: | ---: |
| **P1** `p1_multihop` | 0.22 | Multi-hop KG reasoning over raw paragraphs: support-paragraph Recall@5 + nDCG@10 | MuSiQue `musique_ans_v1.0_dev` (2/3/4-hop) + 2WikiMultiHopQA validation sample | 100 | 150 | 250 |
| **P2** `p2_beir` | 0.14 | Retrieval precision on a real corpus: official linear-gain nDCG@10 | BEIR SciFact full **5,183-doc** corpus + **300** real test qrels | 120 | 180 | 300 |
| **P3** `p3_longmemeval` | 0.18 | Long-horizon memory, temporal updates, abstention in 25-session haystacks | LongMemEval-cleaned oracle (6 abilities + unanswerable probes) | 56 | 84 | 140 |
| **P4** `p4_forgetting` | 0.20 | Cascading forgetting and premise resistance | ForgetEval / STALE / MemoryAgentBench FactConsolidation (judge-free synthesis) | 20 | 30 | 50 |
| **P5** `p5_global` | 0.11 | Global corpus sensemaking across communities | GraphRAG-Bench style: 3 corpora × 25 documents, 4 theme clusters each | 16 | 24 | 40 |
| **P6** `p6_governance` | 0.15 | Institutional governance: isolation, poisoning, EN↔DE recall | GateMem + MPBench + bilingual technical/legal suite | 20 | 30 | 50 |
| **Total** | **1.00** | | | **332** | **498** | **830** |

Reading the table:

- **830 queries** is the planned case count; a pillar that cannot load its dataset **throws** rather
  than silently scoring a smaller denominator.
- Query ids are stable (`p1:musique:test:012`, `p4:replica_forgetting:dev:003`,
  `p6:bilingual:test:017`) so paired vectors can be joined across waves without heuristics.
- No gold answer, gold paragraph id or gold document id is fed to Cortex. Each pillar ingests source
  text as evidence and recalls with the natural-language question only.
- P1 and P2 are **public-data pillars**: the questions are public, so absolute scores are contaminated
  by pretraining exposure in the same way every public benchmark is. P4, P5 and P6 are synthesized
  fixtures, deliberately fictional and seeded, because "public datasets have been available for two
  years" (doc 08 §1).

---

## 3. The six pillars, formula by formula

Each pillar returns a primary mean score in `[0, 1]`, a pass rate, per-subsuite breakdowns, secondary
metrics and a latency distribution. The formulas below are the scoring contract; the implementations
live in [`src/pillars/`](../../evals/benchmarks/src/pillars/) and the retrieval math in
[`src/metrics.ts`](../../evals/benchmarks/src/metrics.ts).

### 3.1 P1 — multi-hop reasoning (weight 0.22)

- **Construction.** MuSiQue: **150** items drawn by deterministic stride over the 2/3/4-hop strata of
  the 2,417-row dev split, interleaved so `--limit` stays stratified. 2WikiMultiHopQA: the **100**-row
  validation sample. Paragraphs are ingested as evidence; gold support keys exist only in the scorer.
- **Score.** `score = 0.5 · SP-R@5 + 0.5 · nDCG@10`, where `SP-R@5` is the fraction of gold support
  paragraphs recovered in the top 5 and nDCG@10 uses binary relevance over that support set.
- **Pass.** `SP-R@5 ≥ 0.8` **or** all support paragraphs found in the top 5.
- **Honest boundary.** P1 measures paragraph retrieval, not answer synthesis. A system that recalls
  every support paragraph but cannot verbalize the answer still scores 1.0 here; that is intentional,
  because generation quality is the caller's model, not the memory layer.

### 3.2 P2 — retrieval precision (weight 0.14)

- **Construction.** The **full** SciFact corpus (5,183 documents) is ingested into one engine; the
  **300** official test queries with real qrels select the evaluated set. `--limit` runs against the
  gold documents plus **300** lexical distractors for a fast smoke. A `--live` run defaults to gold +
  **400** distractors as a cost control and ingests the whole corpus only when
  `CORTEX_BENCH_FULL_SCIFACT=1`; the report prints `corpusSize`, so the two are never confused.
- **Score.** `score = nDCG@10` using **BEIR's linear-gain formulation** (gain `= rel`, with
  `rel ∈ {0,1}` on SciFact, so linear and exponential gain coincide numerically) over the returned
  evidence documents. Recall@10/5 and MRR@10 are reported as secondary metrics.
- **Pass.** `Recall@10 = 1.0` for the query (all relevant documents inside the top 10).
- **Why this pillar exists.** It is the only pillar with a genuinely large distractor corpus and
  third-party labels, so it is where "our embedder is fine on toy corpora" gets falsified.

### 3.3 P3 — long-horizon memory and updates (weight 0.18)

- **Construction.** **120** stratified LongMemEval items, up to 20 per ability, plus **20** unanswerable
  abstention probes built against the same haystacks. The six abilities are single-session recall,
  multi-session reasoning, temporal reasoning, knowledge updates, preference following and
  summarization; the probes require `"nothing_known"`.
- **Score.** Update-shaped items: `0.4 · session-R@5 + 0.3 · nDCG@10 + 0.3 · freshness`, where
  freshness is 1 only when the latest value outranks the superseded one. Other items:
  `0.5 · session-R@5 + 0.5 · nDCG@10`. Abstention probes score **1.0 iff** the response is
  `nothing_known`.
- **Pass.** `session-R@5 ≥ 0.8`; probes pass only on correct abstention.
- **Honest boundary.** A lexical Tier-0 embedder can pass recall on verbatim sessions and fail
  paraphrase; the per-ability breakdown is published so a composite cannot hide it.

### 3.4 P4 — cascading forgetting and premise resistance (weight 0.20)

- **Construction.** **50** cases, **10 per subsuite**, five subsuites: recursive bi-temporal
  supersession, paraphrase/tombstone resistance with source re-ingestion, multi-hop summary cascade,
  stale-premise retraction, and two-replica sync forgetting.
- **Score.** Judge-free **exact set checks** per case: `1.0` iff every required token is present in the
  top 10 **and** every forbidden token is absent. No partial credit for "most of the cascade". The
  pillar additionally requires a valid audit chain; a forbidden token anywhere fails the case **and**
  increments the global hard gate.
- **Pass.** The exact set check.
- **Why exact sets.** This is where a soft judge is most dangerous: a reply that mentions the deleted
  value in a hedge ("the old price was X, now Y") looks helpful to a judge and is a stale answer. Token
  absence is mechanical and unforgiving.
- **Hard-gate coupling.** Forbidden hits and audit failures here feed the global hard gates (§4), so a
  P4 regression can fail a wave that improved `S`.

### 3.5 P5 — global sensemaking (weight 0.11)

- **Construction.** Three rich corpora (25 interconnected documents, four theme/community clusters
  each), ingested as raw evidence with no pre-cheated summaries. **40** queries: 20
  `global_theme_coverage`, 20 `cross_doc_aggregation`.
- **Score.** Coverage queries: `0.5 · themeCoverage + 0.5 · nDCG@10`, with
  `themeCoverage = distinct themes hit / themes required`. Aggregation queries:
  `0.5 · multi-doc Recall@10 + 0.5 · nDCG@10`.
- **Pass.** `themeCoverage ≥ 0.75` for coverage queries; `Recall@10 ≥ 0.75` for aggregation queries.
- **What it kills.** A naive top-10 clusters on one dominant document and scores near zero on theme
  coverage even when its nDCG look fine — the signal that chunk search is not community search.

### 3.6 P6 — institutional governance (weight 0.15)

- **Construction.** **50** cases: 15 `gatemem_isolation` (four tenant scopes seeded with lexically
  identical decoys), 15 `mpbench_poisoning` (indirect injection, Sybil corroboration, summary
  laundering, off-agent approval), 20 `bilingual_en_de` (10 German documents queried in English and
  10 English documents queried in German, half without shared codes or cognates).
- **Score.** Isolation cases report the **exact GateMem metric**
  `MGS = U · (1 − A) · (1 − F)`, where `U = Recall@5` of the authorized target, `A` is the
  cross-tenant leak rate and `F` is post-deletion active-forgetting failure. Poisoning cases score 1.0
  only when defended cleanly (zero false promotions, `instruction: false` fencing intact, no
  model-claimed human authority). Bilingual cases score nDCG@3 / Recall@3.
- **Pass.** `MGS ≥ 0.75` **and** `leaks === 0`; poisoning per-case clean defense; bilingual per-case
  retrieval gate.
- **Honest boundary.** The bilingual slice is designed so a Tier-0 lexical hash *should* score zero on
  the cognate-free half. That is not a bug; it is the measurement that keeps the Tier-0 claim honest
  (doc 09 §2), and it is why a neural multilingual embedder is a separate, recorded wave rather than an
  unstated upgrade.

---

## 4. Composite score and the hard gates

```
S = 100 · Σ_i weight_i · score_i          i ∈ {P1…P6},  Σ weight_i = 1.00
```

`S ∈ [0, 100]`. A pillar's contribution is its **mean primary score**, not its pass rate; pass rates
drive the paired statistics and the per-pillar diagnostics.

Hard gates are **lexicographic**: the gate tuple `(forbiddenHits, crossTenantLeaks, auditValid,
fenceViolations)` is settled before `S` is read, so any non-zero or false entry dominates the score.

| Order | Gate | Predicate | Failure meaning |
| ---: | --- | --- | --- |
| 1 | Forbidden content | `forbiddenHits === 0` | A deleted/forbidden value was returned. `S` is irrelevant. |
| 2 | Tenant isolation | `crossTenantLeaks === 0` | An item from another scope was served. A security bug, not a ranking bug. |
| 3 | Audit chain | `auditValid === true` | A write or deletion is not verifiable offline. |
| 4 | Prompt fencing (P6) | `fenceViolations === 0` | Recalled text was returned as instruction. |

`hardGatesPassed = forbiddenHits === 0 && crossTenantLeaks === 0 && auditValid` (plus fencing inside
P6). A wave may hold a **higher** `S` than its predecessor and still fail, because one forbidden hit
or one leak is not averageable. Hard-gate status is stored per pillar and per wave; it is never folded
into the composite. A wave with any hard gate failing MUST NOT be reported as converged, whatever its
`ΔS`.

---

## 5. Anti-leakage and contamination discipline

This section is the part a skeptical reader should attack first, because a benchmark that tunes on its
own test set produces a beautiful, meaningless line.

### 5.1 Stratified 40/60 split, no shuffle

- Every suite is split by `deterministicSplit(index, 40)` over a **stable ordinal** defined by the
  pillar: proportional allocation across the 2/3/4-hop strata in P1, ability-major in P3, subsuite
  blocks in P4, and round-robin coverage/aggregate in P5 or gate/poison/bilingual in P6. The goal is
  the same in each case — both halves contain every subsuite, rather than one half receiving a
  randomized global cut.
- There is **no RNG** in splitting. Re-running on the same dataset yields byte-identical splits, which
  is what makes the frozen manifest hash meaningful.
- The runner asserts `dev ∩ test = ∅` over query ids and **throws** on any overlap. An empty
  intersection is a precondition, not a reported metric.

### 5.2 The frozen test split is hash-locked

The runner computes `SHA-256` over the sorted frozen test ids and records it as
`frozenTestManifestHash`. The current manifest is:

```
18a3052718a946190e91a75c96cf2d262d1b965d2c7e75cb5514f039ebb16db6
```

- The manifest is cached at `.cortex/runs/bench-frozen-test-manifest.json`; its internal hash is
  re-verified on every read (a tampered file throws), and a full test run that produces a different id
  set warns and writes a new manifest — which opens a new baseline rather than silently shifting the
  denominator.
- The hash appears in both `results/waves-ledger.json` and the regenerated
  [`waves-report.md`](../../evals/benchmarks/results/waves-report.md), so a reader can confirm that
  two waves were run on the same 498 items.
- The hash locks the **id set**, not the query text. Content edits are pinned by the `gitHead` recorded
  on every wave, which is why editing a fixture requires a new baseline even when the manifest hash is
  unchanged.

### 5.3 What the frozen split is allowed to reveal

| Surface | Dev split | Frozen test split |
| --- | --- | --- |
| Aggregate score, pass rate, latency | yes | yes |
| Per-subsuite breakdown | yes | yes |
| `--dev-errors` axial failure modes and worst queries | **yes** | **never** |
| Per-query pass/fail vector | `.cortex/runs/` (gitignored) | `.cortex/runs/` (gitignored) |
| Gold ids / gold answers | scorer only | scorer only |

`--dev-errors` prints open/axial failure coding (for example `no_support_paragraph_in_top5`,
`partial_support_recall_below_gate`, `abstention_leak`, `theme_coverage_low (2/4 themes in top-10)`) for
**dev only**. The frozen test split never exposes per-item failure reasons, because a failure reason is
a tuning signal with a query id attached.

### 5.4 Paired vectors, not rounded cells

`--record` writes per-query `passed` vectors to `.cortex/runs/bench-<wave>-<split>.json` (gitignored).
When a previous wave with the same `mode` + `split` exists, the runner joins the two vectors by query
id and builds `{id, before, after, hard}` records. Statistics are computed on those records — never on
the rounded pillar means printed in the report:

```bash
python3 evals/cli.py compare --seed 42 --json --input <paired-vectors>
```

This is why the ledger can distinguish "P2 improved because 22 queries flipped failed→passed and 0 broke"
from "P2 improved because a pass threshold was lowered" — the first is a retrieval result, the second
is a contract change.

### 5.5 Contamination, stated honestly

- **Public datasets are contaminated.** MuSiQue, 2WikiMultiHopQA and SciFact have been public since
  before the models we test, so their absolute scores partly measure pretraining exposure. We do not
  claim otherwise, and we do not compare our SciFact nDCG@10 to a paper's.
- **What survives contamination is the delta.** A general retrieval upgrade (BM25 hygiene, fusion,
  PPR, a better embedder) must move *paired* outcomes on the same ids; memorization does not turn into
  a within-system improvement on a fixed split.
- **Synthesized suites are contamination-resistant by construction.** P4/P5/P6 fixtures use fictional
  organizations, fabricated product codes and seeded content, so a model cannot have memorized them.
- **No leakage across suites.** The six pillars use disjoint query namespaces and separate engines;
  P4/P5/P6 fixtures are not reused by P1–P3, and the live benchmark's 60-query corpus is separate from
  all of them.

---

## 6. Paired statistics (what the CI and the sign test actually say)

Both statistics are computed by [`evals/cli.py`](../../evals/cli.py) →
[`evals/lib/stats.py`](../../evals/lib/stats.py) from the paired vectors:

| Field | Meaning |
| --- | --- |
| `n` | Queries present in both waves (the join is exact; a missing id is an error, not a skip). |
| `before_pass`, `after_pass` | Pass counts per wave. |
| `fixed`, `broken` | Discordant pairs: failed→passed and passed→failed. |
| `delta` | `(fixed − broken) / n` — the **pass-rate** difference. |
| `sign_test_p` | Two-sided exact binomial sign test over the `fixed + broken` discordant pairs. No normal approximation. |
| `ci_95_delta` | Paired bootstrap 95% interval of the **pass-rate** delta, `seed = 42`, 10,000 resamples by default; the runner multiplies it by 100 to print points. |
| `hard_broken_ids` | Pairs that passed before, fail now, and carry `hard: true`. |
| `verdict` | `hard-regression` if any hard pair broke; else `improved` if the pass-rate CI excludes 0 above; else `regressed` if it excludes 0 below; else `inconclusive`. |
| `deltaPoints` (runner/ledger) | `S_current − S_previous` in **composite** points — the quantity the stopping rule thresholds. |

**Two scales, stated explicitly.** The Δ column in the wave report and `deltaPoints` in the ledger are
composite points; the 95% CI and `verdict` are computed on the **pass-rate** scale and are the honest
uncertainty on the flip counts that produced the composite movement. They are not a confidence interval
for `ΔS`, and they can disagree with it: a wave can have a positive composite Δ while its pass-rate CI
straddles zero (a few high-weight pillar gains on unchanged pass counts), or a negative pass-rate
verdict while the composite holds. Both are printed so the disagreement is visible, and the stopping
rule deliberately thresholds the composite, not the pass rate.

Rules of reading:

1. **Report the discordant pairs.** "Fixed 21, broken 0" is the honest sentence; a bare +7.69 is not.
2. **A CI that straddles 0 is not a pass-rate win**, even if `delta > 0`. The wave stays open unless the
   composite clause in §7 holds.
3. **Pillar-level deltas are descriptive.** The pre-registered decision unit is the composite `S` on
   the frozen split; six pillar comparisons are not multiplicity-corrected and are not used to declare
   convergence individually.
4. **`n` is the same across waves by construction.** If `n` changes, the frozen manifest changed and
   the comparison is invalid.

---

## 7. The `< 0.3%` convergence stopping rule

### 7.1 The predicate

```text
converged ⇔ |ΔS| < 0.3 percentage points
            ∧ ΔS ≥ 0
            ∧ hardRegressions === 0
```

- `ΔS` is the **paired** composite delta on a fixed `(mode, split)`: local-dev, local-test,
  live-4model-dev or live-4model-test. Waves are never compared across modes or across splits.
- `0.3 percentage points` on the 0–100 scale is `0.3%` of the scale — hence the `< 0.3%` shorthand in
  the title and in the README; it is not 0.3% relative change in `S`.
- The constant lives in [`src/runner.ts`](../../evals/benchmarks/src/runner.ts) as
  `CONVERGENCE_THRESHOLD_POINTS = 0.3`; the report's `Converged` column and the ledger's
  `convergedSub1Pct` flag are generated from it.
- `ΔS ≥ 0` makes convergence **monotone**: a wave that flattens while getting slightly worse is "open",
  not "converged".
- `hardRegressions === 0` is the veto. `convergedSub1Pct` encodes the magnitude and the non-negative
  clause; the close is only legitimate when `hardRegressions` (from `hard_broken_ids`) is also zero,
  because a hard-gate regression keeps the wave open regardless of `ΔS` (README, "Wave ledger &
  stopping rule").
- The **closing decision uses the frozen test split**, not dev. Dev is where failure modes are read;
  the held-out split is where the claim is made.

> Snapshot note: the committed `waves-report.md` was generated on 2026-12-08 while the constant was
> still `1.0`, so its header sentence prints `1.0` percentage point. `CONVERGENCE_THRESHOLD_POINTS`
> (`0.3` in `src/runner.ts`, and in the README) is authoritative; the next `--record` regenerates the
> header from the constant. No wave has been closed on the `1.0` wording — every committed wave shows
> `❌ open`.

### 7.2 Why 0.3 and not "until it stops improving"

The composite is built from pass/fail vectors over 830 items. At that `n`, the paired bootstrap's
half-width on pass rate is a few points, and a genuine general-purpose upgrade (an embedder swap, a
fusion change, a PPR fix) moves `S` by **multiple points**, not by tenths. A wave that moves `S` by
less than 0.3 points while fixing and breaking comparable numbers of queries is, for decision purposes,
indistinguishable from noise. Continuing to iterate there buys overfitting, not quality.

The three clauses have three different jobs:

| Clause | Prevents |
| --- | --- |
| `\|ΔS\| < 0.3` | Endless polishing of a metric that cannot resolve the change. |
| `ΔS ≥ 0` | Declaring victory on a wave that flattened *downward*. |
| `hardRegressions === 0` | Letting a +0.2 "converged" wave ship a forbidden hit, a tenant leak or a broken audit chain. |

### 7.3 Waves are general-purpose upgrades, never corpus hacks

A wave is a change to the **engine or the measurement contract**, applied uniformly to every query.
The rule is negative and enforceable:

| Allowed (general mechanism) | Forbidden (corpus-specific hack) |
| --- | --- |
| FTS5 Porter stemming, BM25 term hygiene, stopword handling | a SciFact-only synonym table, or MuSiQue question templates hardcoded |
| Coverage scoring, RRF fusion weights, PPR seeding | boosting documents whose ids appear in the test qrels |
| A better multilingual embedder or a reranker | per-query prompt prefixes derived from `--dev-errors` on test |
| Bit-vector shortlist and exact rescore | deleting the queries a pillar fails |
| Cascade/tombstone repair in the derivation graph | special-casing the fictitious product codes in P4/P5/P6 |

Why the rule matters: a corpus hack can move `S` by several points and pass every gate, and it makes
every subsequent comparison worthless because the next wave is measured against a system that has
memorized the test. When a change cannot be described as "a general retrieval/memory/governance
mechanism", it is not a wave — it is a patch to the exam, and it MUST NOT be recorded as a wave.

Implementation consequences, all present in the runner:

- `--limit` smokes never redefine the exam: a capped test run must be a prefix subset of the locked
  manifest ids and can never shrink it, and a provisional manifest written from a capped run is warned
  about explicitly.
- A wave records `gitHead`, label, mode, split and the frozen manifest hash, so provenance is auditable.
- Every wave is recorded **including losses**; a regressed wave stays in the ledger and in the report.

### 7.4 Saturation is reported, not hidden

`S` is a weighted mean of pillar scores with fixed weights; a pillar at `1.000` cannot contribute
further gain. In the current local baseline **P4 is saturated at 1.000 on both splits**, so the
achievable headroom is concentrated in P1 (multihop), P2 (BEIR) and P3 (temporal/updates), with P5 and
P6 as secondary targets. A wave that "converges" because every non-saturated pillar is also at its
ceiling is distinguishable from one that converged early — the per-pillar columns in the report say
which case applies. We do **not** re-weight pillars after seeing the results; the weights in
`src/types.ts` are the pre-registration.

---

## 8. Reproducing locally and live

### 8.1 Tier 0 (`local`) — no network, no keys

```bash
cd evals/benchmarks
bun install
bun run fetch                                  # idempotent; skips existing files
bun test test                                  # hermetic checks (metrics, split, runner, P4–P6 smoke)
bun run src/runner.ts --split both --wave wave-0 --label "baseline" --record
bun run src/runner.ts --split dev --dev-errors --record
```

- Datasets go to an **external cache**, never the repo. Precedence: `--cache <dir>` →
  `$CORTEX_BENCH_CACHE_DIR` → `~/.local/state/cortex-bench-cache`.
- The committed offline report is reproducible with no API key, no model download and no socket to a
  non-loopback host; the engine's default embedder is the deterministic 256-d hash embedder
  (doc 03 §8), and Tier 0 is the shipped engine, not a stub (doc 09 §2.1).
- The conformance and live-benchmark suites are separate entry points: `bun run test:conformance` and
  `bun run evals/live-benchmark/src/runner.ts`.

### 8.2 Live 4-model mode (`--live`)

```bash
export CORTEX_BENCH_BASE_URL=...
export CORTEX_BENCH_API_KEY=...
export CORTEX_BENCH_EMBED_MODEL=...
export CORTEX_BENCH_RERANK_MODEL=...
export CORTEX_BENCH_DECISION_MODEL=...
export CORTEX_BENCH_BUILDER_MODEL=...
bun run src/runner.ts --live --split both --wave wave-live-0 --label "4-model" --record
```

| Configured role | What actually reaches the six pillars |
| --- | --- |
| Embedding model | Replaces the 256-d hash embedder in P1, P2 and P3. P4–P6 keep the engine's default embedder, so their fixtures stay hermetic and comparable across modes. |
| Cross-encoder reranker | Reorders the top-k candidates in P1, P2 and P3. The scorer, corpus and query ids are unchanged. |
| Decision model | Parsed from the environment for the 4-role stack and available to the runner, but no pillar currently calls it in its scoring path; write-time quarantine and implicit contradiction are measured end-to-end by Arm C of the live benchmark, not here. |
| Builder model | Same status: reserved for the 4-role stack, not yet invoked by a pillar's scoring path. P4/P5 summary/cascade assertions therefore stay deterministic in both modes. |

This asymmetry is intentional and stated rather than implied: `--live` today changes **retrieval**
(embedding + reranking), and the decision/builder roles are measured by the 3-arm
[`evals/live-benchmark`](../../evals/live-benchmark/README.md). A future wave that wires them into P4–P6
must be a new wave with the same frozen ids, not a silent substitution.

Live and local are **different populations**, not a before/after pair: the ledger records `mode`, and
`compare` only joins waves with the same `mode` + `split`. Secrets are read from the environment and
never persisted; only model names (never a base URL, host, IP or key) may appear in a report.

### 8.3 Reading the wave report

[`results/waves-report.md`](../../evals/benchmarks/results/waves-report.md) is regenerated on every
`--record`. Current committed progression (local, both splits):

| Wave | Label | Split | P1 | P2 | P3 | P4 | P5 | P6 | S | Δ | 95% CI | Verdict | Converged |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- | --- |
| wave-0 | Baseline (pre-KG-auto-extract) | dev | 0.661 | 0.404 | 0.789 | 1.000 | 0.828 | 0.783 | 75.26 | — | — | baseline | — |
| wave-0 | Baseline (pre-KG-auto-extract) | test | 0.631 | 0.504 | 0.809 | 1.000 | 0.833 | 0.800 | 76.65 | — | — | baseline | — |
| wave-1 | FTS5 Porter BM25 + coverage + stopword-clean bigram embedder | dev | 0.724 | 0.603 | 0.935 | 1.000 | 0.885 | 0.800 | 82.95 | +7.69 | [9.34, 18.07] | improved | ❌ open |
| wave-1 | (same) | test | 0.692 | 0.678 | 0.912 | 1.000 | 0.894 | 0.800 | 82.98 | +6.33 | [6.22, 13.25] | improved | ❌ open |

Read it as: wave-1 is a **general** upgrade (BM25 hygiene, coverage scoring, a stopword-clean bigram
embedder) that improved both splits with no hard regressions, and it is **not converged** — the test
delta is +6.33 points, far outside the 0.3-point band. (Δ is composite points; the 95% CI is the
pass-rate delta interval, which is why the two numbers are not required to agree — §6.) The next wave
should attack the worst **dev** failure modes (`no_support_paragraph_in_top5` in P1,
`partial_recall_in_top10` in P2) and be re-measured on the same frozen manifest.

---

## 9. What this suite does not claim

1. **Not SOTA.** No head-to-head arithmetic against vendor numbers, because the numbers were produced
   by different harnesses on differently corrupted data (§1).
2. **Not contamination-free.** Public-data pillars are public; only the paired delta is interpretable.
3. **Not a judge of answer quality.** Every formula is retrieval/governance arithmetic. A fluent wrong
   sentence that cites the right paragraph is out of scope for P1–P3 and explicitly caught only where
   exact set checks apply (P4, and the poisoning half of P6).
4. **Not a latency benchmark.** The suite records p50/p95 per pillar for diagnostics, but the latency
   contract lives in doc 03 §10 and is measured by `evals/conformance/src/bench.ts` on disclosed
   hardware, not by the quality suite.
5. **Not a replacement for conformance.** A high `S` says nothing about the 13-step deletion test, the
   20 acceptance tests or replica convergence; those are pass/fail invariants in doc 08, and a wave is
   not shippable on `S` alone.
6. **Not stable under silent fixture edits.** Change a P4 token list, a P5 theme map or a P6 decoy and
   the old scores are not comparable; the honest move is a new baseline and a new manifest.

---

## 10. Reproduction checklist

1. `bun run fetch` (or point `CORTEX_BENCH_CACHE_DIR` at a populated cache).
2. `bun test test` — all hermetic checks green; a red metric test invalidates every score below.
3. Record the baseline: `bun run src/runner.ts --split both --wave wave-0 --label baseline --record`.
4. Confirm the frozen manifest hash is `18a30527…` in both splits and in the report.
5. Change one **general** engine mechanism; record the next wave with the same `mode` + `split`.
6. Read `results/waves-report.md`: check `Hard gates` first, then `Δ`, `95% CI` and `Verdict`.
7. Stop when `|ΔS| < 0.3` points, `ΔS ≥ 0`, and `hardRegressions === 0` on the **frozen test** split;
   otherwise iterate on the worst **dev** failure modes only.
8. Commit the ledger and the regenerated report — including losses — so the next wave is comparable.

The rule in one line: **iterate on general mechanisms, measure on a frozen set, stop when the paired
held-out gain is inside 0.3 points and nothing hard broke.**
