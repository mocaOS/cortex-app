# Cortex Evaluation Statistics

Cortex answers questions from an institutional memory, so its quality claims have
to be measurable. This guide covers the evaluation doctrine — the Three Gulfs,
the four-rung rigor ladder — and the zero-dependency toolkit in `evals/` that
implements the arithmetic behind those claims.

`evals/lib/stats.py` is stdlib-only Python 3.11+, deterministic at a fixed seed,
and importable from any working directory. `evals/cli.py` exposes the same
functions as fifteen subcommands with `--json` output and exit codes `0` / `1` /
`2` (ok / finding-or-failure / usage error). The three paired/bootstrap
subcommands added for cross-version and cross-tier benchmark reporting are
`cluster-ci`, `composite-ci` and `paired-scores`.

## 1. Where evaluation sits in the method

Evaluation is not a phase at the end; it is the primitive that lets an
obligation be believed. `docs/engineering/ARCHITECTURE-CONTRACT.md` states what
must stay true; this toolkit decides whether a candidate actually kept the
promise. Two rules follow:

- **The oracle is separate from the candidate.** A judge, golden set or metric
  that reads the implementation's internals measures agreement with itself.
- **The gate is frozen before the candidate is judged.** Changing fixtures or
  thresholds after seeing results is how a gate gets lowered to fit.

## 2. The Three Gulfs

Every quality failure sits in one of three gaps. Naming the gulf decides the
remedy: two of the three are fixed before an evaluator is worth writing.

| Gulf | Between | Typical symptom | First remedy |
| --- | --- | --- | --- |
| **Comprehension** | the builder and the real data | clean examples in the room, long-tail failures in production | read a representative trace batch, count what actually arrives |
| **Specification** | the intent and the prompt, schema or tool description | the model "guesses" a format, default or edge-case rule that was never stated | fix the prompt, schema or tool description directly |
| **Generalization** | the specification and the model's behaviour | the rule is explicit, the model still drops it inconsistently | build a dedicated evaluator and measure it |

Practical consequences:

- A **specification** failure is not a model defect. Writing a judge for an
  unstated preference tests mind-reading. State the rule, re-run, then measure
  what remains.
- A **generalization** failure is unavoidable and must be measured, bounded and
  mitigated — never argued away with one good run.
- A **comprehension** failure means the sample is wrong. No metric computed on
  unrepresentative inputs is evidence about production.

Tag failures with their gulf in the taxonomy. Prevalence counts split by gulf
tell you whether to spend the next hour on a prompt, a tool schema or an
evaluator.

## 3. The four-rung rigor ladder

Rigor is a dial, not a switch. Every rung runs the same loop — read traces, name
failures, fix, re-check — and higher rungs add measurement machinery around it.

| Rung | Practice | Evidence it supports | Climb when |
| --- | --- | --- | --- |
| **0 Informal loop** | Read a batch of real traces weekly, write down failures, fix the worst gap, keep regression examples | "We looked, and these are the failures" | The same failure returns, or two people must agree on what counts as one |
| **1 Taxonomy and code checks** | Coding to saturation, binary prevalence counts, deterministic evaluators, a 20–50 case golden set in CI | Prevalence on a named sample; guarded regressions | A high-impact failure needs judgment code cannot express |
| **2 Calibrated judges** | Aligned binary rubric, disjoint splits, held-out TPR/TNR, bias-corrected rate with a 95 % interval | A rate estimate on unlabeled traffic with stated uncertainty | The system is live and can change without a code diff |
| **3 Continuous flywheel** | Async monitoring, guardrails, blended human review, drift revalidation, model-upgrade gates | Ongoing bounds on live quality | — |

Rules for using the ladder:

1. **State the rung** in every plan and report, next to the claim it supports.
2. **Never skip rung 0.** A judge calibrated before anyone read traces measures
   the wrong thing precisely.
3. **Stakes set the minimum rung.** Irreversible writes, low-agency users, legal
   or financial exposure need rung 2 before launch and rung 3 after it. A
   low-stakes internal helper may stay at rung 0 or 1 indefinitely.
4. **Do not over-climb.** Bootstrap intervals and review tooling for a prototype
   nobody depends on spend effort that reading more traces would use better.
5. **A small loop that runs every week beats a rigorous one that runs once.**
   Datasets and taxonomies decay with the product.

Cortex-specific floors: anything that mutates the graph through a write tool, or
that answers employees from accepted beliefs, launches at rung 2. Extraction and
faithfulness judges, retrieval ranking changes and model upgrades are rung-2
gates by construction.

## 4. Rubrics, labels and agreement

- Rubrics are **per-criterion and binary**. A five-point scale with undefined
  anchors produces disagreement that looks like model noise.
- Raters label independently before consensus. Agreement is computed on the
  independent pass, not on the reconciled set.
- Bands (Landis–Koch) are reported alongside the raw coefficient and percent
  agreement; a coefficient without its n and its disagreement count is a
  headline, not evidence.

`evals/cli.py iaa` computes Cohen's kappa, quadratic-weighted kappa, Fleiss'
kappa, Krippendorff's alpha (nominal or ordinal) and percent agreement. Input is
JSON/JSONL annotations; per-criterion results are produced when records carry
`criteria`.

```text
python3 evals/cli.py iaa --input evals/fixtures/annotations.json --json
python3 evals/cli.py iaa --input labels.jsonl --metric weighted --scale ordinal
```

Agreement below the band the decision needs is a specification problem first:
tighten the rubric, re-label, and only then calibrate a judge against it.

## 5. Judge calibration

A judge is a measurement instrument. Its error rate is measured on held-out
human labels, then used to correct the rate it reports on unlabeled traffic.

### 5.1 Quantities

- `TPR` — judge passes a case a human passed.
- `TNR` — judge fails a case a human failed.
- `p_obs` — observed pass rate reported by the judge on unlabeled data.
- `theta_hat` — bias-corrected pass rate:

```text
theta_hat = (p_obs + TNR - 1) / (TPR + TNR - 1)
```

The estimate is clamped to `[0, 1]`. The interval is a seeded bootstrap 95 %
confidence interval, reported with its width.

### 5.2 Refusal and warning conditions

The toolkit refuses to produce a corrected rate when:

- `TPR + TNR - 1 < 0.05` — the judge carries almost no information;
- a class is absent in the held-out set — error rates are unidentifiable.

It warns when either class has fewer than 30 examples. A verdict of `meets`,
`below` or `inconclusive` is returned against an explicit threshold; the caller
never infers one.

### 5.3 Splits and hygiene

- Train, dev and test are **disjoint by case**, and the test split is read once
  per gate.
- Prompts, exemplars and few-shot material are checked against every split for
  leakage before the judge runs.
- The judge prompt, its model identity and its rubric version are pinned in the
  receipt. A judge change invalidates its calibration, not just its score.

```text
python3 evals/cli.py judge-rate --test evals/fixtures/judge_pairs.json \
  --unlabeled evals/fixtures/judge_unlabeled.json --threshold 0.9 --json
python3 evals/cli.py judge-rate --test pairs.jsonl --unlabeled-total 400 \
  --unlabeled-pass 356 --bootstraps 2000 --seed 42
```

## 6. Retrieval evaluation

Cortex recall is a ranked-retrieval problem before it is a generation problem.
Measure the retrieval stage separately so a synthesis defect is not blamed on
ranking, or the reverse.

| Metric | Question answered |
| --- | --- |
| Precision@k | Of what was returned, how much was relevant? |
| Recall@k | Of what was relevant, how much was returned? |
| HitRate@k | Did at least one relevant item appear? |
| MRR@k | How early did the first relevant item appear? |
| NDCG@k | Did the useful items appear near the top, discounting position? |

Implementation conventions to preserve:

- relevance is **binary** above a threshold, or **graded** with gains;
- `idcg` is computed over `judged` or `retrieved` items by explicit choice — the
  two conventions answer different questions;
- `k` may be set per query; results are aggregated with an explicit denominator;
- `group_by` produces per-slice means (document class, source, scope) instead of
  one blended number.

Cortex-specific cases that belong in every retrieval gate:

- scope boundary: an item outside the active scope must never rank, even if it
  is the nearest neighbour;
- `as_of` filtering: superseded beliefs must not surface for a historical query
  unless they were valid at that time;
- abstention: a query with no support must produce `nothing_known`, and a
  retrieval gate must score that as correct, not as a miss.

```text
python3 evals/cli.py retrieval --input evals/fixtures/retrieval.json \
  --k 10 --idcg judged --group-by source_class --json
```

## 7. Diagnostics beyond a headline metric

| Subcommand | Use in Cortex |
| --- | --- |
| `heatmap` | Multi-step agent failures: transition counts, column totals, hotspots, failure funnel |
| `cascade` | Route cheap-versus-strong tiers: threshold calibration from confidence or logprobs |
| `check-leakage` | Golden questions against prompts and across splits, with near-duplicate matching |
| `slice` | Outcome rates per document type, scope or source with Wilson 95 % intervals |
| `outliers` | Quartiles, IQR fences and a fixed review cut over trace metrics |
| `compare` | Paired before/after verdicts: discordant counts, exact sign test, paired bootstrap |
| `stability` | Rerun variance: flip rate, k-of-n pass rule, hard-case gate |
| `brittleness` | Perturbations to failure, survivors as censored lower bounds |
| `sample` | Blended human-review sample across failure, uncertainty and random strata |
| `cluster-ci` | Cluster-aware bootstrap 95 % CI for correlated per-item scores (e.g. multi-turn conversations, document clusters) |
| `composite-ci` | Suite-weighted composite bootstrap 95 % CI |
| `paired-scores` | Continuous paired before/after scores on exact ids: wins/losses/ties, mean delta, exact sign test and paired bootstrap 95 % CI |

```text
python3 evals/cli.py heatmap --input traces.jsonl
python3 evals/cli.py compare --before v1.jsonl --after v2.jsonl --bootstraps 2000
python3 evals/cli.py stability --input reruns.jsonl --k 3
python3 evals/cli.py check-leakage --dataset golden.jsonl --prompts prompts/*.md
python3 evals/cli.py sample --input traces.jsonl --size 50 --auto-blend
python3 evals/cli.py cluster-ci --input clusters.jsonl --seed 42 --resamples 2000 --json
python3 evals/cli.py composite-ci --input suites.json --seed 42 --resamples 2000 --json
python3 evals/cli.py paired-scores --before dec11.json --after dec17.json --seed 42 --resamples 2000 --json
```

`cluster-ci` resamples whole clusters rather than individual items, so
correlated multi-turn or per-document observations do not produce an
artificially narrow interval. `composite-ci` bootstraps a weighted suite
composite from per-suite scores. `paired-scores` pairs on exact ids and fails
loudly on mismatched query sets, reporting wins, losses, ties, the mean delta,
the exact two-sided sign-test p-value and the paired bootstrap 95 % CI — the
same statistical contract the benchmark receipts (`cortex/benchmark-manifest@1`
and `cortex/reconciliation-receipt@1`) are checked against.

## 8. Wiring evaluation into Cortex

| Cortex decision | Toolkit use | Rung |
| --- | --- | --- |
| Extraction and faithfulness judges | `judge-rate` on held-out labels, corrected rate + CI | 2 |
| Chunking and graph-RAG ranking | `retrieval` with scope and `as_of` cases | 2 |
| Model or embedder upgrade | `compare` paired gate on a frozen golden set, plus `stability` | 2–3 |
| Cheap/strong routing | `cascade` threshold calibration to a target agreement | 1–2 |
| Per-source quality claims | `slice` with Wilson intervals and low-n flags | 1–2 |
| Agent swarms | `heatmap` over run records, `brittleness` under perturbation | 2 |
| Review sampling | `sample` blended by failure, uncertainty and random | 2–3 |

Two anti-patterns worth naming: reporting a blended accuracy over unbalanced
slices (use `slice`), and reporting a judge score without its calibration
(`judge-rate` first). Both turn a measurement into a mood.

## 9. Reporting limits

Every evaluation report states: the rung reached and the rung the stakes
require; sample size per slice; the model, prompt and rubric identities; what was
not evaluated; and the decision the evidence supports. When the rung reached is
below the rung required, say so in the verdict line — an honest gap is worth more
than a confident number.
