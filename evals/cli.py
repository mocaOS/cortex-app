#!/usr/bin/env python3
"""Cortex Evaluation Statistics CLI — zero-dependency diagnostic toolkit.

Runs the `evals.lib.stats` engine over JSON/JSONL files and prints human-readable
lines or `--json` payloads. Exit codes: 0 success, 1 failed check or invalid
input, 2 usage error.

  iaa            Inter-annotator agreement (Cohen, Fleiss, Krippendorff's Alpha,
                 quadratic-weighted Kappa, raw percent agreement; per-criterion
                 results when the input carries 'criteria').
  judge-rate     Held-out TPR/TNR, Rogan-Gladen correction, bootstrap 95% CI.
  retrieval      Precision@k, Recall@k, HitRate@k, MRR@k, NDCG@k.
  heatmap        Transition failure heatmap plus a reach-based failure funnel.
  cascade        Offline cascade threshold calibration for tier routing.
  check-leakage  Golden/dev/test leakage against prompt templates and splits.
  slice          Per-group outcome rates with Wilson 95% intervals.
  outliers       Distribution summary, IQR fences and a percentile review cut.
  compare        Paired before/after comparison with sign test and CI.
  stability      Verdict stability across reruns (flip rate, k-of-n, hard gate).
  brittleness    Median perturbations to failure with censored survivors.
  sample         Blended human-review sample (failure/uncertain/random).
  cluster-ci     Cluster-aware bootstrap 95% CI for correlated per-item scores.
  composite-ci   Suite-weighted composite bootstrap 95% CI.
  paired-scores  Continuous paired before/after scores with sign test and CI.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from typing import Any

# Allow both `python3 evals/cli.py` and `python3 -m evals.cli` from any cwd.
_ROOT = Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from evals.lib.io import load_json_or_jsonl  # noqa: E402
from evals.lib.stats import (  # noqa: E402
    EvalStatsError,
    assess_stability,
    blended_sample,
    brittleness_score,
    build_heatmap,
    calibrate_cascade,
    check_leakage,
    cluster_bootstrap_ci,
    compare_paired,
    composite_bootstrap_ci,
    compute_iaa,
    estimate_judge_rate,
    evaluate_retrieval,
    find_outliers,
    load_pairs_from_records,
    load_pairs_from_sides,
    paired_continuous_compare,
    parse_blend,
    parse_test_pairs,
    slice_rates,
    to_binary,
)

EXIT_OK = 0
EXIT_FAIL = 1
EXIT_USAGE = 2


def _emit(payload: dict[str, Any], as_json: bool) -> None:
    if as_json:
        print(json.dumps(payload, indent=2, ensure_ascii=False))
        return
    for key, value in payload.items():
        if isinstance(value, (dict, list)):
            print(f"{key}: {json.dumps(value, ensure_ascii=False)}")
        else:
            print(f"{key}: {value}")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=__doc__,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_iaa = sub.add_parser("iaa", help="Compute inter-annotator agreement (Cohen, Fleiss, Krippendorff's Alpha, weighted)")
    p_iaa.add_argument("--input", type=Path, required=True, help="JSON file of rater annotations")
    p_iaa.add_argument("--metric", choices=("auto", "cohen", "fleiss", "alpha", "weighted"), default="auto",
                       help="Agreement metric; 'weighted' is quadratic-weighted Cohen's Kappa for two raters")
    p_iaa.add_argument("--scale", choices=("nominal", "ordinal"), default="nominal")
    p_iaa.add_argument("--json", action="store_true")

    p_jr = sub.add_parser("judge-rate", help="TPR/TNR, Rogan-Gladen correction, and bootstrap 95%% CI")
    p_jr.add_argument("--test", type=Path, required=True, help="JSON/JSONL held-out (human, judge) pairs")
    p_jr.add_argument("--unlabeled", type=Path, help="JSON/JSONL unlabeled judge predictions or {pass_count, total}")
    p_jr.add_argument("--unlabeled-pass", type=int, help="Count judged Pass on unlabeled batch")
    p_jr.add_argument("--unlabeled-total", type=int, help="Total unlabeled traces scored")
    p_jr.add_argument("--bootstraps", type=int, default=20000)
    p_jr.add_argument("--seed", type=int, default=42)
    p_jr.add_argument("--threshold", type=float, help="Optional minimum acceptable pass-rate bar")
    p_jr.add_argument("--include-unlabeled-uncertainty", action="store_true")
    p_jr.add_argument("--json", action="store_true")

    p_ret = sub.add_parser("retrieval", help="Compute Precision@k, Recall@k, HitRate@k, MRR@k, NDCG@k")
    p_ret.add_argument("--input", type=Path, required=True, help="JSON/JSONL retrieval evaluation queries")
    p_ret.add_argument("--k", type=int, default=5)
    p_ret.add_argument("--binary-threshold", type=float, default=0.0,
                       help="Relevance grade strictly above this counts as binary-relevant (default: 0.0)")
    p_ret.add_argument("--idcg", choices=("judged", "retrieved"), default="judged",
                       help="IDCG convention: 'judged' uses every graded document (default); "
                            "'retrieved' uses only documents retrieved in the top k")
    p_ret.add_argument("--group-by", default=None,
                       help="Optional column that defines query groups for per-group means")
    p_ret.add_argument("--json", action="store_true")

    p_hm = sub.add_parser("heatmap", help="Build a transition failure heatmap and failure funnel from agent traces")
    p_hm.add_argument("--input", type=Path, required=True, help="JSON/JSONL trace records (passing and failing)")
    p_hm.add_argument("--json", action="store_true")

    p_cas = sub.add_parser("cascade", help="Calibrate offline model cascade confidence threshold")
    p_cas.add_argument("--input", type=Path, required=True, help="JSON/JSONL proxy vs. oracle examples")
    p_cas.add_argument("--target-agreement", type=float, default=0.95)
    p_cas.add_argument("--json", action="store_true")

    p_leak = sub.add_parser("check-leakage", help="Check examples against prompt files and other splits for leaks and near-duplicates")
    p_leak.add_argument("--dataset", type=Path, required=True, help="JSON/JSONL golden, dev, or test dataset")
    p_leak.add_argument("--prompts", type=Path, nargs="+", default=None,
                        help="Prompt files or directories (optional when --against is given)")
    p_leak.add_argument("--against", type=Path, nargs="+", default=None,
                        help="Other datasets (for example train and dev splits) to check for overlaps")
    p_leak.add_argument("--fields", nargs="+", default=None,
                        help="Text fields to extract (default: input, query, prompt, text, user_query)")
    p_leak.add_argument("--min-chars", type=int, default=20)
    p_leak.add_argument("--near-threshold", type=float, default=None,
                        help="Report near-duplicates at or above this Jaccard similarity (0 < t <= 1)")
    p_leak.add_argument("--fail-on-near", action="store_true",
                        help="Treat near-duplicates as unclean (exit code 1)")
    p_leak.add_argument("--json", action="store_true")

    p_slice = sub.add_parser("slice", help="Compute per-group outcome rates with Wilson 95%% intervals")
    p_slice.add_argument("--input", type=Path, required=True, help="JSON/JSONL labeled records")
    p_slice.add_argument("--field", default="outcome", help="Binary outcome column (default: outcome)")
    p_slice.add_argument("--group-by", required=True, help="Column that defines the slice")
    p_slice.add_argument("--stratify-by", default=None, help="Optional column to stratify groups by")
    p_slice.add_argument("--min-n", type=int, default=20, help="Flag groups smaller than this (default: 20)")
    p_slice.add_argument("--json", action="store_true")

    p_out = sub.add_parser("outliers", help="Summarise a distribution and flag IQR and percentile outliers")
    p_out.add_argument("--input", type=Path, required=True, help="JSON/JSONL records with a numeric field")
    p_out.add_argument("--field", required=True, help="Numeric field to analyse")
    p_out.add_argument("--id-field", default=None,
                       help="Identifier column (default: trace_id, then id, then row index)")
    p_out.add_argument("--pct", type=float, default=1.0, help="Percent per side for the review cut (default: 1.0)")
    p_out.add_argument("--json", action="store_true")

    p_cmp = sub.add_parser("compare", help="Paired before/after comparison with sign test and bootstrap interval")
    p_cmp.add_argument("--input", type=Path, help="JSON/JSONL paired records {id, before, after, hard?}")
    p_cmp.add_argument("--before", type=Path, help="JSON/JSONL baseline records {id, outcome, hard?}")
    p_cmp.add_argument("--after", type=Path, help="JSON/JSONL candidate records {id, outcome, hard?}")
    p_cmp.add_argument("--bootstraps", type=int, default=10000)
    p_cmp.add_argument("--seed", type=int, default=42)
    p_cmp.add_argument("--json", action="store_true")

    p_stab = sub.add_parser("stability", help="Verdict stability across reruns: flip rate, k-of-n rule, hard gate")
    p_stab.add_argument("--input", type=Path, required=True,
                        help="JSON/JSONL items {id, outcomes: [...], hard?}")
    p_stab.add_argument("--k", type=int, default=None,
                        help="Passes needed per item (default: majority, n//2 + 1)")
    p_stab.add_argument("--min-pass-rate", type=float, default=None,
                        help="Optional minimum pass rate for the gate")
    p_stab.add_argument("--json", action="store_true")

    p_brit = sub.add_parser("brittleness", help="Median perturbations to failure, with censored survivors")
    p_brit.add_argument("--input", type=Path, required=True,
                        help="JSON/JSONL traces {id, perturbations_to_failure, perturbations_applied?}")
    p_brit.add_argument("--budget", type=int, default=None,
                        help="Perturbations applied to survivors that do not state their own")
    p_brit.add_argument("--json", action="store_true")

    p_samp = sub.add_parser("sample", help="Blended human-review sample: failure, uncertainty, and random strata")
    p_samp.add_argument("--input", type=Path, required=True, help="JSON/JSONL trace records")
    p_samp.add_argument("--size", type=int, required=True, help="Number of traces to review")
    p_samp.add_argument("--blend", default="50/30/20",
                        help="failure/uncertain/random percentages (default: 50/30/20)")
    p_samp.add_argument("--auto-blend", action="store_true",
                        help="Adjust the blend to the observed failure share")
    p_samp.add_argument("--seed", type=int, default=42)
    p_samp.add_argument("--id-field", default=None,
                        help="Identifier column (default: trace_id, then id, then row index)")
    p_samp.add_argument("--failure-field", default="failure")
    p_samp.add_argument("--uncertain-field", default="uncertain")
    p_samp.add_argument("--passed-field", default="all_checks_passed")
    p_samp.add_argument("--json", action="store_true")

    p_cc = sub.add_parser("cluster-ci", help="Cluster-aware bootstrap 95%% CI for correlated per-item scores")
    p_cc.add_argument("--input", type=Path, required=True,
                      help="JSON/JSONL items {cluster, value} or [cluster, value]")
    p_cc.add_argument("--seed", type=int, default=42)
    p_cc.add_argument("--resamples", type=int, default=2000)
    p_cc.add_argument("--alpha", type=float, default=0.05)
    p_cc.add_argument("--json", action="store_true")

    p_comp = sub.add_parser("composite-ci", help="Suite-weighted composite bootstrap 95%% CI")
    p_comp.add_argument("--input", type=Path, required=True,
                        help="JSON mapping suite -> {weight, scores} (or {suites: {...}})")
    p_comp.add_argument("--seed", type=int, default=42)
    p_comp.add_argument("--resamples", type=int, default=2000)
    p_comp.add_argument("--alpha", type=float, default=0.05)
    p_comp.add_argument("--json", action="store_true")

    p_ps = sub.add_parser("paired-scores",
                          help="Continuous paired before/after scores with sign test and bootstrap CI")
    p_ps.add_argument("--before", type=Path, required=True,
                      help="Before scores: mapping id -> score, or records {id, score}")
    p_ps.add_argument("--after", type=Path, required=True,
                      help="After scores: mapping id -> score, or records {id, score}")
    p_ps.add_argument("--seed", type=int, default=42)
    p_ps.add_argument("--resamples", type=int, default=2000)
    p_ps.add_argument("--tie-eps", type=float, default=1e-6)
    p_ps.add_argument("--json", action="store_true")

    return parser


def _coerce_cli_score(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise EvalStatsError(f"{label} must be numeric, got {value!r}")
    number = float(value)
    if number != number or number in (float("inf"), float("-inf")):
        raise EvalStatsError(f"{label} must be finite, got {value!r}")
    return number


def _load_score_map(data: Any, side: str) -> dict[str, float]:
    """Load a key -> score map from a JSON mapping or JSON/JSONL record list."""
    if isinstance(data, dict):
        for key in ("scores", "records"):
            if key in data and isinstance(data[key], (dict, list)):
                data = data[key]
                break
    if isinstance(data, dict):
        scores: dict[str, float] = {}
        for raw_key, raw_value in data.items():
            key = str(raw_key)
            if key in scores:
                raise EvalStatsError(f"duplicate key {key!r} in --{side}")
            scores[key] = _coerce_cli_score(raw_value, f"--{side}[{key!r}]")
        if not scores:
            raise EvalStatsError(f"--{side} score mapping is empty")
        return scores
    if isinstance(data, list):
        scores = {}
        for idx, row in enumerate(data):
            if not isinstance(row, dict):
                raise EvalStatsError(f"--{side} record index {idx} must be a JSON object")
            raw_key = row.get("id", row.get("query_id"))
            if raw_key is None:
                raise EvalStatsError(f"--{side} record index {idx} needs an 'id'")
            raw_value = row.get("score", row.get("value"))
            if raw_value is None:
                raise EvalStatsError(f"--{side} record index {idx} needs a 'score'")
            key = str(raw_key)
            if key in scores:
                raise EvalStatsError(f"duplicate key {key!r} in --{side}")
            scores[key] = _coerce_cli_score(raw_value, f"--{side}[{key!r}]")
        if not scores:
            raise EvalStatsError(f"--{side} score records are empty")
        return scores
    raise EvalStatsError(
        f"--{side} must be a JSON mapping of id -> score or a JSON/JSONL list of {{id, score}} records"
    )


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "iaa":
            result = compute_iaa(load_json_or_jsonl(args.input), metric=args.metric, scale=args.scale)
            _emit(result, args.json)
            return EXIT_OK

        if args.command == "judge-rate":
            humans, judges = parse_test_pairs(load_json_or_jsonl(args.test))
            if args.unlabeled is not None:
                u_data = load_json_or_jsonl(args.unlabeled)
                if isinstance(u_data, dict) and "pass_count" in u_data and "total" in u_data:
                    u_pass, u_total = int(u_data["pass_count"]), int(u_data["total"])
                elif isinstance(u_data, list):
                    u_bins = [to_binary(v, "unlabeled_pred") for v in u_data]
                    u_pass, u_total = sum(u_bins), len(u_bins)
                else:
                    raise EvalStatsError("--unlabeled must be a list of binary predictions or {pass_count, total}")
            elif args.unlabeled_pass is not None and args.unlabeled_total is not None:
                u_pass, u_total = args.unlabeled_pass, args.unlabeled_total
            else:
                parser.error("judge-rate requires --unlabeled or both --unlabeled-pass and --unlabeled-total")
            result = estimate_judge_rate(
                humans, judges, u_pass, u_total,
                bootstraps=args.bootstraps,
                seed=args.seed,
                threshold=args.threshold,
                include_unlabeled_uncertainty=args.include_unlabeled_uncertainty,
            )
            _emit(result, args.json)
            return EXIT_OK

        if args.command == "retrieval":
            result = evaluate_retrieval(load_json_or_jsonl(args.input), k=args.k,
                                        binary_threshold=args.binary_threshold,
                                        idcg=args.idcg, group_by=args.group_by)
            _emit(result, args.json)
            return EXIT_OK

        if args.command == "heatmap":
            result = build_heatmap(load_json_or_jsonl(args.input))
            _emit(result, args.json)
            return EXIT_OK

        if args.command == "cascade":
            result = calibrate_cascade(load_json_or_jsonl(args.input), target_agreement=args.target_agreement)
            _emit(result, args.json)
            return EXIT_OK

        if args.command == "check-leakage":
            result = check_leakage(
                args.dataset,
                args.prompts,
                min_chars=args.min_chars,
                against=args.against,
                fields=args.fields,
                near_threshold=args.near_threshold,
                fail_on_near=args.fail_on_near,
            )
            _emit(result, args.json)
            return EXIT_OK if result["clean"] else EXIT_FAIL

        if args.command == "slice":
            result = slice_rates(
                load_json_or_jsonl(args.input),
                field=args.field,
                group_by=args.group_by,
                stratify_by=args.stratify_by,
                min_n=args.min_n,
            )
            _emit(result, args.json)
            return EXIT_OK

        if args.command == "outliers":
            result = find_outliers(
                load_json_or_jsonl(args.input),
                field=args.field,
                id_field=args.id_field,
                pct=args.pct,
            )
            _emit(result, args.json)
            return EXIT_OK

        if args.command == "compare":
            if args.input is not None:
                if args.before is not None or args.after is not None:
                    raise EvalStatsError("compare takes either --input or --before/--after, not both")
                pairs = load_pairs_from_records(load_json_or_jsonl(args.input))
            else:
                if args.before is None or args.after is None:
                    raise EvalStatsError("compare needs --input or both --before and --after")
                pairs = load_pairs_from_sides(
                    load_json_or_jsonl(args.before),
                    load_json_or_jsonl(args.after),
                )
            result = compare_paired(pairs, bootstraps=args.bootstraps, seed=args.seed)
            _emit(result, args.json)
            return EXIT_FAIL if result["verdict"] in ("regressed", "hard-regression") else EXIT_OK

        if args.command == "stability":
            result = assess_stability(
                load_json_or_jsonl(args.input),
                k=args.k,
                min_pass_rate=args.min_pass_rate,
            )
            _emit(result, args.json)
            return EXIT_FAIL if result["gate"] == "fail" else EXIT_OK

        if args.command == "brittleness":
            result = brittleness_score(load_json_or_jsonl(args.input), budget=args.budget)
            _emit(result, args.json)
            return EXIT_OK

        if args.command == "sample":
            result = blended_sample(
                load_json_or_jsonl(args.input),
                size=args.size,
                blend=parse_blend(args.blend),
                seed=args.seed,
                id_field=args.id_field,
                failure_field=args.failure_field,
                uncertain_field=args.uncertain_field,
                passed_field=args.passed_field,
                auto_blend=args.auto_blend,
            )
            _emit(result, args.json)
            return EXIT_OK

        if args.command == "cluster-ci":
            result = cluster_bootstrap_ci(
                load_json_or_jsonl(args.input),
                seed=args.seed,
                resamples=args.resamples,
                alpha=args.alpha,
            )
            _emit(result, args.json)
            return EXIT_OK

        if args.command == "composite-ci":
            result = composite_bootstrap_ci(
                load_json_or_jsonl(args.input),
                seed=args.seed,
                resamples=args.resamples,
                alpha=args.alpha,
            )
            _emit(result, args.json)
            return EXIT_OK

        if args.command == "paired-scores":
            before_map = _load_score_map(load_json_or_jsonl(args.before), "before")
            after_map = _load_score_map(load_json_or_jsonl(args.after), "after")
            result = paired_continuous_compare(
                before_map,
                after_map,
                seed=args.seed,
                resamples=args.resamples,
                tie_eps=args.tie_eps,
            )
            _emit(result, args.json)
            return EXIT_FAIL if result["verdict"] == "regressed" else EXIT_OK

    except EvalStatsError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return EXIT_FAIL
    return EXIT_OK


if __name__ == "__main__":
    raise SystemExit(main())
