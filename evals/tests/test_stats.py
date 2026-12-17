"""Unit and CLI tests for the Cortex evaluation statistics toolkit.

Exercises `evals.lib.stats` directly and `evals/cli.py` as a subprocess from a
foreign working directory. Stdlib `unittest` only: no third-party dependency.
"""

import json
import math
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
TOOL = ROOT / "evals" / "cli.py"
sys.path.insert(0, str(ROOT))

from evals.lib import stats  # noqa: E402


class EvalStatsMathTests(unittest.TestCase):
    def test_cohens_kappa_matches_skewed_pass_fail_example(self):
        # 75 both Pass, 10 A-Pass/B-Fail, 5 A-Fail/B-Pass, 10 both Fail
        # Po = 0.85, Pe = 0.85*0.80 + 0.15*0.20 = 0.71, kappa = 0.14 / 0.29 = 0.482759
        r1 = ["Pass"] * 75 + ["Pass"] * 10 + ["Fail"] * 5 + ["Fail"] * 10
        r2 = ["Pass"] * 75 + ["Fail"] * 10 + ["Pass"] * 5 + ["Fail"] * 10
        res = stats.compute_iaa({"rater1": r1, "rater2": r2}, metric="cohen")
        self.assertAlmostEqual(res["percent_agreement"], 0.85, places=6)
        self.assertAlmostEqual(res["expected_agreement"], 0.71, places=6)
        self.assertAlmostEqual(res["score"], 0.14 / 0.29, places=5)
        self.assertEqual(res["interpretation"], "moderate")

    def test_fleiss_kappa_three_raters(self):
        raters = [
            ["Pass", "Fail", "Pass", "Fail", "Pass"],
            ["Pass", "Fail", "Pass", "Fail", "Pass"],
            ["Pass", "Fail", "Pass", "Fail", "Pass"],
        ]
        res = stats.compute_iaa({"raters": raters}, metric="fleiss")
        self.assertEqual(res["score"], 1.0)
        self.assertEqual(res["interpretation"], "almost-perfect")

    def test_krippendorff_alpha_handles_missing_data_and_ordinal(self):
        raters = [
            ["Pass", "Fail", None, "Pass", "Fail", "Pass"],
            ["Pass", "Fail", "Pass", None, "Fail", "Pass"],
            ["Pass", None, "Pass", "Pass", "Fail", "Fail"],
        ]
        res = stats.compute_iaa({"raters": raters}, metric="auto")
        self.assertEqual(res["metric"], "alpha")
        self.assertEqual(res["items_pairable"], 6)
        self.assertGreater(res["score"], 0.65)

        ord_raters = [[1, 2, 3, 4, 5], [1, 2, 3, 5, 5], [1, 2, 4, 4, 5]]
        ord_res = stats.compute_iaa({"raters": ord_raters}, metric="alpha", scale="ordinal")
        self.assertEqual(ord_res["scale"], "ordinal")
        self.assertGreater(ord_res["score"], 0.80)
        self.assertEqual(ord_res["interpretation"], "reliable")

    def test_weighted_kappa_quadratic_and_binary_equivalence(self):
        rater1 = [1, 2, 3, 4, 5, 1, 2, 3, 4, 5]
        rater2 = [1, 2, 3, 4, 5, 2, 3, 4, 5, 4]
        res = stats.compute_iaa({"rater1": rater1, "rater2": rater2}, metric="weighted")
        self.assertEqual(res["metric"], "weighted")
        self.assertEqual(res["weights"], "quadratic")
        self.assertEqual(res["items"], 10)
        self.assertEqual(res["weighted_observed_agreement"], 0.96875)
        self.assertEqual(res["weighted_expected_agreement"], 0.76875)
        self.assertEqual(res["score"], 0.864865)

        binary1 = [1, 1, 0, 0, 1, 0, 1, 1]
        binary2 = [1, 0, 0, 0, 1, 1, 1, 1]
        weighted = stats.compute_iaa({"rater1": binary1, "rater2": binary2}, metric="weighted")
        cohen = stats.compute_iaa({"rater1": binary1, "rater2": binary2}, metric="cohen")
        self.assertEqual(weighted["score"], cohen["score"])
        self.assertEqual(weighted["score"], 0.466667)

    def test_iaa_per_criterion_reports_lowest(self):
        accuracy = ["Pass", "Fail", "Pass", "Fail", "Pass", "Pass"]
        tone_r1 = ["Pass"] * 75 + ["Pass"] * 10 + ["Fail"] * 5 + ["Fail"] * 10
        tone_r2 = ["Pass"] * 75 + ["Fail"] * 10 + ["Pass"] * 5 + ["Fail"] * 10
        data = {
            "criteria": {
                "accuracy": {"rater1": accuracy, "rater2": list(accuracy)},
                "tone": {"rater1": tone_r1, "rater2": tone_r2},
            }
        }
        res = stats.compute_iaa(data, metric="cohen")
        self.assertEqual(res["criteria"], 2)
        self.assertEqual(res["per_criterion"]["accuracy"]["score"], 1.0)
        self.assertAlmostEqual(res["per_criterion"]["tone"]["score"], 0.482759, places=5)
        self.assertEqual(res["lowest"]["criterion"], "tone")
        self.assertAlmostEqual(res["lowest"]["score"], 0.482759, places=5)

    def test_judge_rate_rogan_gladen_and_deterministic_bootstrap(self):
        # Test set: 50 Pass (45 TP -> TPR=0.90), 50 Fail (45 TN -> TNR=0.90)
        # Unlabeled: p_obs = 0.74 -> theta = (0.74 + 0.90 - 1) / (0.90 + 0.90 - 1) = 0.64 / 0.80 = 0.80
        human = [1] * 50 + [0] * 50
        judge = [1] * 45 + [0] * 5 + [0] * 45 + [1] * 5
        r1 = stats.estimate_judge_rate(human, judge, 740, 1000, bootstraps=4000, seed=7, threshold=0.70)
        r2 = stats.estimate_judge_rate(human, judge, 740, 1000, bootstraps=4000, seed=7, threshold=0.70)
        self.assertEqual(r1, r2)
        self.assertAlmostEqual(r1["tpr"], 0.90, places=6)
        self.assertAlmostEqual(r1["tnr"], 0.90, places=6)
        self.assertAlmostEqual(r1["theta_hat"], 0.80, places=6)
        self.assertLess(r1["ci_95"][0], r1["theta_hat"])
        self.assertGreater(r1["ci_95"][1], r1["theta_hat"])
        self.assertEqual(r1["verdict"], "meets-threshold")

    def test_judge_rate_refuses_random_judge(self):
        human = [1] * 20 + [0] * 20
        judge = [1] * 10 + [0] * 10 + [0] * 10 + [1] * 10  # TPR=0.5, TNR=0.5 -> denom=0
        with self.assertRaisesRegex(stats.EvalStatsError, "too low"):
            stats.estimate_judge_rate(human, judge, 50, 100, bootstraps=500)

    def test_judge_rate_reports_width_and_small_class_warning(self):
        human = [1] * 10 + [0] * 10
        judge = [1] * 9 + [0] + [0] * 9 + [1]
        small = stats.estimate_judge_rate(human, judge, 50, 100, bootstraps=1000, seed=7)
        self.assertEqual(len(small["warnings"]), 1)
        self.assertIn("fewer than 30", small["warnings"][0])
        self.assertEqual(small["ci_width"], round(small["ci_95"][1] - small["ci_95"][0], 6))

        human = [1] * 50 + [0] * 50
        judge = [1] * 45 + [0] * 5 + [0] * 45 + [1] * 5
        large = stats.estimate_judge_rate(human, judge, 740, 1000, bootstraps=1000, seed=7)
        self.assertEqual(large["warnings"], [])
        self.assertEqual(large["ci_width"], round(large["ci_95"][1] - large["ci_95"][0], 6))

    def test_retrieval_metrics_binary_and_graded_ndcg(self):
        queries = [
            {"query_id": "q1", "retrieved": ["d1", "d2", "d3"], "relevant": {"d1": 3, "d3": 1}},
            {"query_id": "q2", "retrieved": ["d9", "d2", "d8"], "relevant": ["d2", "d5"]},
        ]
        res = stats.evaluate_retrieval(queries, k=3)
        self.assertAlmostEqual(res["precision_at_k"], (2 / 3 + 1 / 3) / 2, places=6)
        self.assertAlmostEqual(res["recall_at_k"], (1.0 + 0.5) / 2, places=6)
        self.assertAlmostEqual(res["hit_rate_at_k"], 1.0, places=6)
        self.assertAlmostEqual(res["mrr_at_k"], (1.0 + 0.5) / 2, places=6)
        # q1 DCG@3 = 3/log2(2) + 0 + 1/log2(4) = 3.5; IDCG@3 = 3/log2(2) + 1/log2(3)
        q1_expected_ndcg = (3.0 + 1.0 / math.log2(4)) / (3.0 + 1.0 / math.log2(3))
        self.assertAlmostEqual(res["per_query"][0]["ndcg_at_k"], q1_expected_ndcg, places=6)

    def test_retrieval_idcg_convention_changes_ndcg(self):
        queries = [
            {"query_id": "q1", "retrieved": ["d2", "d3"], "relevant": {"d1": 3, "d2": 1, "d3": 1}},
        ]
        judged = stats.evaluate_retrieval(queries, k=2, idcg="judged")
        self.assertEqual(judged["idcg"], "judged")
        self.assertEqual(judged["per_query"][0]["ndcg_at_k"], 0.449177)
        retrieved = stats.evaluate_retrieval(queries, k=2, idcg="retrieved")
        self.assertEqual(retrieved["idcg"], "retrieved")
        self.assertEqual(retrieved["per_query"][0]["ndcg_at_k"], 1.0)
        with self.assertRaises(stats.EvalStatsError):
            stats.evaluate_retrieval(queries, k=2, idcg="anything-else")

    def test_retrieval_rejects_non_list_retrieved(self):
        for bad in ("d1", {"d1": 1}, 7):
            with self.assertRaisesRegex(stats.EvalStatsError, "'retrieved' must be a list"):
                stats.evaluate_retrieval(
                    [{"retrieved": bad, "relevant": ["d1"]}], k=1
                )
        # Tuples are accepted and normalised to a list.
        res = stats.evaluate_retrieval([{"retrieved": ("d1",), "relevant": ["d1"]}], k=1)
        self.assertEqual(res["precision_at_k"], 1.0)

    def test_retrieval_per_query_k_threshold_and_groups(self):
        queries = [
            {"query_id": "q1", "class": "fact", "k": 1, "retrieved": ["d1", "d2"], "relevant": ["d1"]},
            {"query_id": "q2", "class": "synthesis", "retrieved": ["a", "b", "c"],
             "relevant": ["a", "c", "x", "y"]},
        ]
        res = stats.evaluate_retrieval(queries, k=3, group_by="class")
        self.assertEqual(res["k_overrides"], 1)
        self.assertEqual([entry["k"] for entry in res["per_query"]], [1, 3])
        self.assertEqual(list(res["groups"]), ["fact", "synthesis"])
        self.assertEqual(res["groups"]["fact"]["queries"], 1)
        self.assertEqual(res["groups"]["fact"]["precision_at_k"], 1.0)
        self.assertEqual(res["groups"]["fact"]["recall_at_k"], 1.0)
        self.assertEqual(res["groups"]["synthesis"]["queries"], 1)
        self.assertEqual(res["groups"]["synthesis"]["precision_at_k"], 0.666667)
        self.assertEqual(res["groups"]["synthesis"]["recall_at_k"], 0.5)

        thresholded = stats.evaluate_retrieval(
            [{"retrieved": ["d2", "d1"], "relevant": {"d1": 3, "d2": 1}}],
            k=2,
            binary_threshold=1,
        )
        self.assertEqual(thresholded["binary_threshold"], 1)
        self.assertEqual(thresholded["per_query"][0]["precision_at_k"], 0.5)
        self.assertEqual(thresholded["per_query"][0]["rr_at_k"], 0.5)

    def test_heatmap_identifies_hotspot_transition_and_column_totals(self):
        traces = (
            [{"from_state": "GenArgs", "in_state": "ExecTool"}] * 12
            + [{"from_state": "ParseReq", "in_state": "GenArgs"}] * 3
            + [{"states": ["ParseReq", "GenArgs", "ExecTool", "HandleOut", "GenArgs"],
                "first_failure_state": "HandleOut"}] * 5
        )
        res = stats.build_heatmap(traces)
        self.assertEqual(res["failed_traces"], 20)
        self.assertEqual(res["hotspots"][0], {"from_state": "GenArgs", "in_state": "ExecTool", "count": 12})
        self.assertEqual(res["column_totals"]["ExecTool"], 12)
        self.assertEqual(res["column_totals"]["HandleOut"], 5)

    def test_heatmap_funnel_uses_reach_counts(self):
        traces = (
            [{"status": "pass", "states": ["A", "B", "C"]} for _ in range(6)]
            + [{"status": "fail", "states": ["A", "B", "C"], "first_failure_state": "C"} for _ in range(3)]
            + [{"status": "fail", "states": ["A", "B"], "first_failure_state": "B"}]
        )
        res = stats.build_heatmap(traces)
        self.assertEqual(res["failed_traces"], 4)
        self.assertEqual(res["passed_traces"], 6)
        self.assertEqual(res["funnel"], [
            {"state": "C", "reached": 9, "first_failures": 3, "conditional_failure_rate": 0.333333},
            {"state": "B", "reached": 10, "first_failures": 1, "conditional_failure_rate": 0.1},
            {"state": "A", "reached": 10, "first_failures": 0, "conditional_failure_rate": 0.0},
        ])
        self.assertIsNone(res["funnel_note"])

        pairs_only = stats.build_heatmap(
            [{"from_state": "GenArgs", "in_state": "ExecTool"}] * 2
        )
        self.assertIsNone(pairs_only["funnel"])
        self.assertEqual(
            pairs_only["funnel_note"],
            "supply 'states' for every trace (passing and failing) to compute reach counts",
        )

    def test_cascade_calibration_logprobs_ties_and_safe_fallback(self):
        # 10 examples: top 8 high-confidence match oracle (100%), next 2 low-confidence fail (8/10=80%)
        examples = [
            {"proxy_answer": "Pass", "oracle_answer": "Pass", "logprobs": {"Pass": -0.05, "Fail": -3.0}}
            for _ in range(8)
        ] + [
            {"proxy_answer": "Pass", "oracle_answer": "Fail", "logprobs": {"Pass": -0.60, "Fail": -0.80}}
            for _ in range(2)
        ]
        res = stats.calibrate_cascade(examples, target_agreement=0.95)
        self.assertTrue(res["calibrated"])
        self.assertEqual(res["proxy_handled"], 8)
        self.assertAlmostEqual(res["proxy_share"], 0.80, places=6)
        self.assertGreater(res["threshold"], 0.90)

        # Uncalibrated proxy (all tied at 0.9 with 50% agreement) must route all to oracle
        bad = [{"match": i % 2 == 0, "confidence": 0.9} for i in range(10)]
        fb = stats.calibrate_cascade(bad, target_agreement=0.95)
        self.assertFalse(fb["calibrated"])
        self.assertIsNone(fb["threshold"])
        self.assertEqual(fb["proxy_share"], 0.0)
        self.assertEqual(fb["fallback"], "route_all_to_oracle")

    def test_slice_rates_with_wilson_intervals_and_low_n_flag(self):
        records = (
            [{"outcome": "Pass", "turn_bucket": "short"} for _ in range(27)]
            + [{"outcome": "Fail", "turn_bucket": "short"} for _ in range(3)]
            + [{"outcome": "Pass", "turn_bucket": "long"} for _ in range(6)]
            + [{"outcome": "Fail", "turn_bucket": "long"} for _ in range(2)]
            + [{"outcome": None, "turn_bucket": "short"} for _ in range(2)]
        )
        res = stats.slice_rates(records, field="outcome", group_by="turn_bucket", min_n=20)
        self.assertEqual(res["records"], 38)
        self.assertEqual(res["skipped"], 2)
        self.assertEqual(res["overall"]["n"], 38)
        self.assertEqual(res["overall"]["positives"], 33)
        self.assertEqual(res["overall"]["rate"], 0.868421)
        self.assertEqual(res["overall"]["ci_95"], [0.726731, 0.942461])
        groups = {group["group"]: group for group in res["groups"]}
        self.assertEqual(groups["long"]["n"], 8)
        self.assertEqual(groups["long"]["positives"], 6)
        self.assertEqual(groups["long"]["rate"], 0.75)
        self.assertEqual(groups["long"]["ci_95"], [0.409275, 0.928521])
        self.assertTrue(groups["long"]["low_n"])
        self.assertEqual(groups["short"]["n"], 30)
        self.assertEqual(groups["short"]["rate"], 0.9)
        self.assertEqual(groups["short"]["ci_95"], [0.743789, 0.9654])
        self.assertFalse(groups["short"]["low_n"])
        self.assertEqual(len(res["warnings"]), 1)
        self.assertIn("long", res["warnings"][0])

    def test_slice_stratification_removes_confounded_gap(self):
        records = []
        for _ in range(72):
            records.append({"outcome": "Pass", "tool_calls": "low", "complexity": "simple"})
        for _ in range(8):
            records.append({"outcome": "Fail", "tool_calls": "low", "complexity": "simple"})
        for _ in range(18):
            records.append({"outcome": "Pass", "tool_calls": "high", "complexity": "simple"})
        for _ in range(2):
            records.append({"outcome": "Fail", "tool_calls": "high", "complexity": "simple"})
        for _ in range(12):
            records.append({"outcome": "Pass", "tool_calls": "low", "complexity": "complex"})
        for _ in range(8):
            records.append({"outcome": "Fail", "tool_calls": "low", "complexity": "complex"})
        for _ in range(48):
            records.append({"outcome": "Pass", "tool_calls": "high", "complexity": "complex"})
        for _ in range(32):
            records.append({"outcome": "Fail", "tool_calls": "high", "complexity": "complex"})
        self.assertEqual(len(records), 200)
        res = stats.slice_rates(records, field="outcome", group_by="tool_calls",
                                     stratify_by="complexity", min_n=20)
        groups = {group["group"]: group for group in res["groups"]}
        self.assertEqual(groups["high"]["n"], 100)
        self.assertEqual(groups["high"]["rate"], 0.66)
        self.assertEqual(groups["high"]["ci_95"], [0.562777, 0.745385])
        self.assertEqual(groups["low"]["n"], 100)
        self.assertEqual(groups["low"]["rate"], 0.84)
        self.assertEqual(groups["low"]["ci_95"], [0.755797, 0.899047])
        strata = {stratum["stratum"]: stratum for stratum in res["strata"]}
        self.assertEqual(sorted(strata), ["complex", "simple"])
        complex_groups = {group["group"]: group for group in strata["complex"]["groups"]}
        self.assertEqual(complex_groups["high"]["rate"], 0.6)
        self.assertEqual(complex_groups["low"]["rate"], 0.6)
        simple_groups = {group["group"]: group for group in strata["simple"]["groups"]}
        self.assertEqual(simple_groups["high"]["rate"], 0.9)
        self.assertEqual(simple_groups["low"]["rate"], 0.9)

    def test_outliers_iqr_fences_and_percentile_cut(self):
        records = [
            {"id": f"t{i}", "latency_ms": value}
            for i, value in enumerate(list(range(1, 21)) + [100], start=1)
        ]
        res = stats.find_outliers(records, "latency_ms", id_field="id")
        self.assertEqual(res["q1"], 6)
        self.assertEqual(res["median"], 11)
        self.assertEqual(res["q3"], 16)
        self.assertEqual(res["iqr"], 10)
        self.assertEqual(res["lower_fence"], -9)
        self.assertEqual(res["upper_fence"], 31)
        self.assertEqual(res["mean"], 14.761905)
        self.assertEqual(res["iqr_outliers"], [{"id": "t21", "value": 100, "side": "high"}])
        self.assertEqual(res["percentile_cut"]["count_each_side"], 1)
        self.assertEqual(res["percentile_cut"]["lowest"], ["t1"])
        self.assertEqual(res["percentile_cut"]["highest"], ["t21"])
        wide = stats.find_outliers(records, "latency_ms", id_field="id", pct=10)
        self.assertEqual(wide["percentile_cut"]["count_each_side"], 3)
        self.assertEqual(wide["percentile_cut"]["lowest"], ["t1", "t2", "t3"])
        self.assertEqual(wide["percentile_cut"]["highest"], ["t21", "t20", "t19"])
        with self.assertRaises(stats.EvalStatsError):
            stats.find_outliers(
                [{"id": "a", "latency_ms": 1.0}, {"id": "b", "latency_ms": "fast"}],
                "latency_ms",
                id_field="id",
            )

    def test_compare_paired_counts_sign_test_and_verdict(self):
        pairs = (
            [{"id": f"p{i}", "before": 1, "after": 1} for i in range(59)]
            + [{"id": f"f{i}", "before": 0, "after": 0} for i in range(9)]
            + [{"id": f"x{i}", "before": 0, "after": 1} for i in range(11)]
            + [{"id": "b0", "before": 1, "after": 0}]
        )
        res = stats.compare_paired(pairs, bootstraps=10000, seed=42)
        self.assertEqual(res["n"], 80)
        self.assertEqual(res["before_pass"], 60)
        self.assertEqual(res["after_pass"], 70)
        self.assertEqual(res["delta"], 0.125)
        self.assertEqual(res["both_pass"], 59)
        self.assertEqual(res["both_fail"], 9)
        self.assertEqual(res["fixed"], 11)
        self.assertEqual(res["broken"], 1)
        self.assertEqual(res["sign_test_p"], 0.006348)
        self.assertEqual(res["ci_95_delta"], [0.05, 0.2125])
        self.assertGreater(res["ci_95_delta"][0], 0)
        self.assertEqual(res["verdict"], "improved")
        self.assertEqual(res, stats.compare_paired(pairs, bootstraps=10000, seed=42))

        flat = (
            [{"id": f"p{i}", "before": 1, "after": 1} for i in range(34)]
            + [{"id": f"x{i}", "before": 0, "after": 1} for i in range(3)]
            + [{"id": f"b{i}", "before": 1, "after": 0} for i in range(3)]
        )
        flat_res = stats.compare_paired(flat, bootstraps=1000, seed=42)
        self.assertEqual(flat_res["delta"], 0.0)
        self.assertEqual(flat_res["sign_test_p"], 1.0)
        self.assertEqual(flat_res["verdict"], "inconclusive")

        degraded = (
            [{"id": f"p{i}", "before": 1, "after": 1} for i in range(49)]
            + [{"id": f"x{i}", "before": 0, "after": 1} for i in range(2)]
            + [{"id": f"b{i}", "before": 1, "after": 0} for i in range(9)]
        )
        degraded_res = stats.compare_paired(degraded, bootstraps=1000, seed=42)
        self.assertEqual(degraded_res["verdict"], "regressed")

    def test_compare_hard_flag_parses_strings(self):
        pairs = stats.load_pairs_from_records(
            [
                {"id": "a", "before": 1, "after": 1, "hard": "false"},
                {"id": "b", "before": 1, "after": 1, "hard": "true"},
            ]
        )
        self.assertEqual([pair["hard"] for pair in pairs], [False, True])
        sided = stats.load_pairs_from_sides(
            [{"id": "a", "outcome": "Pass", "hard": "false"}],
            [{"id": "a", "outcome": "Pass", "hard": "no"}],
        )
        self.assertFalse(sided[0]["hard"])
        sided = stats.load_pairs_from_sides(
            [{"id": "a", "outcome": "Pass", "hard": "false"}],
            [{"id": "a", "outcome": "Pass", "hard": "yes"}],
        )
        self.assertTrue(sided[0]["hard"])
        with self.assertRaises(stats.EvalStatsError):
            stats.load_pairs_from_records([{"id": "a", "before": 1, "after": 1, "hard": "maybe"}])

    def test_compare_unmatched_ids_are_capped_at_five_total(self):
        before = [{"id": f"b{i}", "outcome": "Pass"} for i in range(4)]
        after = [{"id": f"a{i}", "outcome": "Pass"} for i in range(4)]
        with self.assertRaises(stats.EvalStatsError) as ctx:
            stats.load_pairs_from_sides(before, after)
        message = str(ctx.exception)
        named = message.count("(--before)") + message.count("(--after)")
        self.assertEqual(named, 5)
        self.assertIn("(+3 more)", message)

    def test_stability_flip_rate_k_of_n_and_hard_gate(self):
        records = [
            {"id": "A", "outcomes": ["Pass", "Pass", "Pass"]},
            {"id": "B", "outcomes": ["Pass", "Pass", "Fail"]},
            {"id": "C", "outcomes": ["Pass", "Fail", "Fail"]},
            {"id": "D", "outcomes": ["Fail", "Fail", "Fail"]},
            {"id": "E", "outcomes": ["Pass", "Pass", "Fail"], "hard": True},
        ]
        res = stats.assess_stability(records)
        self.assertEqual(res["items"], 5)
        self.assertEqual(res["runs_per_item"], 3)
        self.assertEqual(res["k"], 2)
        self.assertEqual(res["rule"], "2-of-3")
        self.assertEqual(res["unanimous_pass"], 1)
        self.assertEqual(res["unanimous_fail"], 1)
        self.assertEqual(res["flipping"], 3)
        self.assertEqual(res["flip_rate"], 0.6)
        self.assertEqual(res["flipping_ids"], ["B", "C", "E"])
        self.assertEqual(res["pass_count"], 3)
        self.assertEqual(res["pass_rate"], 0.6)
        self.assertEqual(res["hard_items"], 1)
        self.assertEqual(res["hard_violations"], ["E"])
        self.assertIsNone(res["min_pass_rate"])
        self.assertEqual(res["gate"], "fail")
        by_id = {item["id"]: item for item in res["per_item"]}
        self.assertEqual(by_id["B"], {"id": "B", "passes": 2, "runs": 3, "verdict": "pass",
                                      "unanimous": False, "hard": False})

        soft = [dict(record) for record in records]
        soft[4].pop("hard")
        self.assertEqual(stats.assess_stability(soft)["gate"], "pass")
        self.assertEqual(stats.assess_stability(soft, min_pass_rate=0.8)["gate"], "fail")

        mixed = records + [{"id": "F", "outcomes": ["Pass", "Fail"]}]
        with self.assertRaises(stats.EvalStatsError):
            stats.assess_stability(mixed)

    def test_brittleness_median_with_survivors(self):
        broken = [
            {"id": f"b{i}", "perturbations_to_failure": score}
            for i, score in enumerate([1, 1, 2, 3, 5])
        ]
        survivors = [{"id": f"s{i}", "perturbations_to_failure": None} for i in range(2)]
        res = stats.brittleness_score(broken + survivors, budget=5)
        self.assertEqual(res["traces"], 7)
        self.assertEqual(res["broke"], 5)
        self.assertEqual(res["survived"], 2)
        self.assertEqual(res["median_brittleness"], 3)
        self.assertFalse(res["median_is_lower_bound"])
        self.assertEqual(res["distribution"], {"1": 2, "2": 1, "3": 1, "5": 1})

        res_b = stats.brittleness_score(
            [{"id": "b1", "perturbations_to_failure": 1},
             {"id": "b2", "perturbations_to_failure": 2}]
            + [{"id": f"s{i}", "perturbations_to_failure": None} for i in range(3)],
            budget=4,
        )
        self.assertEqual(res_b["median_brittleness"], 5)
        self.assertTrue(res_b["median_is_lower_bound"])

        res_c = stats.brittleness_score(
            [{"id": "b1", "perturbations_to_failure": 1},
             {"id": "b2", "perturbations_to_failure": 3}]
            + [{"id": f"s{i}", "perturbations_to_failure": None} for i in range(2)],
            budget=3,
        )
        self.assertEqual(res_c["median_brittleness"], 3.5)
        self.assertTrue(res_c["median_is_lower_bound"])

        with self.assertRaises(stats.EvalStatsError):
            stats.brittleness_score([{"id": "s0", "perturbations_to_failure": None}])

    def test_sample_blend_counts_strata_and_determinism(self):
        records = [
            {
                "id": f"t{i}",
                "failure": i < 20,
                "uncertain": 20 <= i < 50,
                "all_checks_passed": i >= 50,
            }
            for i in range(200)
        ]
        res = stats.blended_sample(records, size=20, seed=7)
        self.assertEqual(res["targets"], {"failure": 10, "uncertain": 6, "random": 4})
        self.assertEqual(res["counts"], {"random": 4, "failure": 10, "uncertain": 6, "random_backfill": 0})
        self.assertEqual(len(res["selected"]), 20)
        self.assertEqual(len({entry["id"] for entry in res["selected"]}), 20)
        by_id = {record["id"]: record for record in records}
        for entry in res["selected"]:
            if entry["stratum"] == "failure":
                self.assertTrue(by_id[entry["id"]]["failure"])
            if entry["stratum"] == "uncertain":
                self.assertTrue(by_id[entry["id"]]["uncertain"])
        self.assertEqual(res, stats.blended_sample(records, size=20, seed=7))

    def test_sample_shortfall_backfills_and_random_is_never_dropped(self):
        records = [
            {
                "id": f"t{i}",
                "failure": i < 3,
                "uncertain": 10 <= i < 40,
            }
            for i in range(100)
        ]
        res = stats.blended_sample(records, size=20, seed=1)
        self.assertEqual(len(res["selected"]), 20)
        self.assertEqual(len({entry["id"] for entry in res["selected"]}), 20)
        self.assertLessEqual(res["counts"]["failure"], 3)
        self.assertEqual(res["counts"]["failure"] + res["counts"]["uncertain"], 16)
        self.assertEqual(res["shortfalls"]["failure"], 10 - res["counts"]["failure"])
        self.assertEqual(res["shortfalls"]["uncertain"], 0)
        self.assertEqual(res["counts"]["random"], 4)

        with self.assertRaisesRegex(stats.EvalStatsError, "random slice"):
            stats.blended_sample(records, size=20, blend=(70, 30, 0))

        low_failure = [{"id": f"t{i}", "failure": i < 2, "uncertain": False} for i in range(100)]
        auto = stats.blended_sample(low_failure, size=20, seed=1, auto_blend=True)
        self.assertEqual(auto["blend_used"], [30, 35, 35])
        self.assertEqual(auto["blend_reason"], "auto: failure share below 5%")

    def test_wilson_ci_95_five_of_five_and_public_wrapper(self):
        ci = stats.wilson_ci95(5, 5)
        self.assertEqual(ci, [0.565518, 1.0])
        self.assertAlmostEqual(ci[0], 0.5655, places=4)
        self.assertEqual(ci[1], 1.0)
        self.assertEqual(stats._wilson(5, 5), ci)
        self.assertEqual(stats.wilson_ci95(6, 8), [0.409275, 0.928521])
        with self.assertRaises(stats.EvalStatsError):
            stats.wilson_ci95(0, 0)
        with self.assertRaises(stats.EvalStatsError):
            stats.wilson_ci95(6, 5)

    def test_cluster_bootstrap_ci_resamples_whole_clusters(self):
        # Two perfectly separated conversations: resampling whole clusters sees
        # the between-conversation spread rather than pretending n=30 items are
        # independent observations.
        extreme = [("conv-a", 0.0)] * 10 + [("conv-b", 1.0)] * 20
        res = stats.cluster_bootstrap_ci(extreme, seed=42, resamples=500)
        self.assertEqual(res["n"], 30)
        self.assertEqual(res["n_clusters"], 2)
        self.assertAlmostEqual(res["mean"], 0.666667, places=6)
        self.assertFalse(res["low_sample_warning"])
        self.assertEqual(res["seed"], 42)
        self.assertEqual(res["resamples"], 500)
        self.assertGreaterEqual(res["ci_95"][0], 0.0)
        self.assertLessEqual(res["ci_95"][1], 1.0)
        self.assertGreater(res["ci_95"][1] - res["ci_95"][0], 0.2)
        self.assertEqual(res, stats.cluster_bootstrap_ci(extreme, seed=42, resamples=500))

        correlated = (
            [("conv-a", 0.10), ("conv-a", 0.12), ("conv-a", 0.11), ("conv-a", 0.13)]
            + [("conv-b", 0.80), ("conv-b", 0.82), ("conv-b", 0.79), ("conv-b", 0.81)]
            + [("conv-c", 0.45), ("conv-c", 0.47), ("conv-c", 0.44), ("conv-c", 0.46)]
        )
        clustered = stats.cluster_bootstrap_ci(correlated, seed=42, resamples=500)
        naive = stats.mean_bootstrap_ci([value for _, value in correlated], seed=42, resamples=500)
        clustered_width = clustered["ci_95"][1] - clustered["ci_95"][0]
        naive_width = naive["ci_95"][1] - naive["ci_95"][0]
        self.assertGreater(clustered_width, naive_width)
        self.assertTrue(clustered["low_sample_warning"])
        self.assertEqual(clustered["n_clusters"], 3)
        as_dicts = [{"cluster": cluster, "value": value} for cluster, value in correlated]
        self.assertEqual(clustered, stats.cluster_bootstrap_ci(as_dicts, seed=42, resamples=500))

        # One item per cluster mirrors the plain mean bootstrap stream exactly.
        per_item = stats.cluster_bootstrap_ci(
            [("a", 0.1), ("b", 0.2), ("c", 0.3), ("d", 0.4)],
            seed=42,
            resamples=300,
        )
        plain = stats.mean_bootstrap_ci([0.1, 0.2, 0.3, 0.4], seed=42, resamples=300)
        self.assertEqual(per_item["mean"], plain["mean"])
        self.assertEqual(per_item["ci_95"], plain["ci_95"])

        with self.assertRaises(stats.EvalStatsError):
            stats.cluster_bootstrap_ci([], seed=42)
        with self.assertRaises(stats.EvalStatsError):
            stats.cluster_bootstrap_ci([("a", 0.1, 0.2)], seed=42)
        with self.assertRaises(stats.EvalStatsError):
            stats.cluster_bootstrap_ci([{"cluster": "a"}], seed=42)
        with self.assertRaises(stats.EvalStatsError):
            stats.cluster_bootstrap_ci([("a", "not-a-number")], seed=42)

    def test_composite_bootstrap_ci_preserves_weights_and_flags_low_n(self):
        ext_scores = [0.80, 0.82, 0.78, 0.85, 0.81, 0.79, 0.84, 0.83, 0.80, 0.86] * 4
        auth_scores = [0.50, 0.52, 0.48, 0.55, 0.49, 0.51, 0.47, 0.53, 0.50, 0.54] * 4
        suites = {
            "external": {"weight": 0.7, "scores": ext_scores},
            "authored": {"weight": 0.3, "scores": auth_scores},
        }
        res = stats.composite_bootstrap_ci(suites, seed=42, resamples=400)
        self.assertEqual(res["n"], 80)
        self.assertFalse(res["low_sample_warning"])
        self.assertEqual(sorted(res["per_suite"]), ["authored", "external"])
        self.assertEqual(res["per_suite"]["external"]["weight"], 0.7)
        self.assertEqual(res["per_suite"]["external"]["n"], 40)
        self.assertAlmostEqual(res["per_suite"]["external"]["mean"], 0.818, places=5)
        self.assertAlmostEqual(res["per_suite"]["authored"]["mean"], 0.509, places=5)
        self.assertAlmostEqual(res["composite"], 0.7 * 0.818 + 0.3 * 0.509, places=5)
        self.assertLessEqual(res["ci_95"][0], res["composite"])
        self.assertGreaterEqual(res["ci_95"][1], res["composite"])
        self.assertFalse(res["per_suite"]["external"]["low_sample_warning"])
        self.assertEqual(res, stats.composite_bootstrap_ci(suites, seed=42, resamples=400))

        swapped = stats.composite_bootstrap_ci(
            {
                "external": {"weight": 0.3, "scores": ext_scores},
                "authored": {"weight": 0.7, "scores": auth_scores},
            },
            seed=42,
            resamples=400,
        )
        self.assertAlmostEqual(swapped["composite"], 0.3 * 0.818 + 0.7 * 0.509, places=5)
        self.assertLess(swapped["composite"], res["composite"])

        small = stats.composite_bootstrap_ci(
            {"suites": {"tiny": {"weight": 1.0, "scores": [0.2, 0.3, 0.4]}}},
            seed=42,
            resamples=200,
        )
        self.assertTrue(small["low_sample_warning"])
        self.assertTrue(small["per_suite"]["tiny"]["low_sample_warning"])
        self.assertEqual(small["per_suite"]["tiny"]["n"], 3)

        with self.assertRaises(stats.EvalStatsError):
            stats.composite_bootstrap_ci({})
        with self.assertRaises(stats.EvalStatsError):
            stats.composite_bootstrap_ci({"a": {"weight": -1, "scores": [1.0]}})
        with self.assertRaises(stats.EvalStatsError):
            stats.composite_bootstrap_ci({"a": {"weight": 1, "scores": []}})
        with self.assertRaises(stats.EvalStatsError):
            stats.composite_bootstrap_ci({"a": {"weight": 0, "scores": [1.0]}})
        with self.assertRaises(stats.EvalStatsError):
            stats.composite_bootstrap_ci({"a": {"scores": [1.0]}})

    def test_paired_continuous_compare_verdicts_and_mismatch_refusal(self):
        before = {f"q{i}": 0.5 for i in range(80)}
        after = dict(before)
        for i in range(11):
            after[f"q{i}"] = 1.5
        after["q11"] = -0.5
        res = stats.paired_continuous_compare(before, after, seed=42, resamples=1000)
        self.assertEqual(res["n"], 80)
        self.assertEqual(res["before_mean"], 0.5)
        self.assertEqual(res["after_mean"], 0.625)
        self.assertEqual(res["mean_delta"], 0.125)
        self.assertEqual((res["wins"], res["losses"], res["ties"]), (11, 1, 68))
        self.assertEqual(res["sign_test_p"], 0.006348)
        self.assertGreater(res["ci_95_delta"][0], 0)
        self.assertEqual(res["verdict"], "improved")
        self.assertFalse(res["low_sample_warning"])
        self.assertEqual(res["seed"], 42)
        self.assertEqual(res["resamples"], 1000)
        self.assertEqual(res, stats.paired_continuous_compare(before, after, seed=42, resamples=1000))

        self.assertAlmostEqual(stats.exact_sign_test_p(11, 1), 0.00634765625, places=12)
        self.assertEqual(stats.exact_sign_test_p(0, 0), 1.0)
        self.assertEqual(stats.exact_sign_test_p(3, 3), 1.0)
        self.assertAlmostEqual(stats.exact_sign_test_p(0, 5), 0.0625, places=12)

        # Balanced discordant pairs: mean delta zero, CI covers zero, never
        # claims equivalence.
        before_flat = {f"q{i}": 0.5 for i in range(40)}
        after_flat = dict(before_flat)
        for i in range(3):
            after_flat[f"q{i}"] = 0.6
        for i in range(3, 6):
            after_flat[f"q{i}"] = 0.4
        flat = stats.paired_continuous_compare(before_flat, after_flat, seed=42, resamples=500)
        self.assertEqual(flat["mean_delta"], 0.0)
        self.assertEqual((flat["wins"], flat["losses"], flat["ties"]), (3, 3, 34))
        self.assertEqual(flat["sign_test_p"], 1.0)
        self.assertEqual(flat["verdict"], "inconclusive")
        self.assertLessEqual(flat["ci_95_delta"][0], 0.0)
        self.assertGreaterEqual(flat["ci_95_delta"][1], 0.0)

        # All ties collapse to a zero-width CI and stay inconclusive.
        all_ties = stats.paired_continuous_compare(
            {"a": 1.0, "b": 2.0}, {"a": 1.0, "b": 2.0}, resamples=200
        )
        self.assertEqual((all_ties["wins"], all_ties["losses"], all_ties["ties"]), (0, 0, 2))
        self.assertEqual(all_ties["sign_test_p"], 1.0)
        self.assertEqual(all_ties["ci_95_delta"], [0.0, 0.0])
        self.assertEqual(all_ties["verdict"], "inconclusive")
        self.assertTrue(all_ties["low_sample_warning"])
        near_tie = stats.paired_continuous_compare(
            {"a": 1.0}, {"a": 1.0 + 5e-7}, tie_eps=1e-6
        )
        self.assertEqual((near_tie["wins"], near_tie["losses"], near_tie["ties"]), (0, 0, 1))

        # Regression: CI entirely below zero.
        before_reg = {f"q{i}": 0.5 for i in range(60)}
        after_reg = dict(before_reg)
        for i in range(2):
            after_reg[f"q{i}"] = 0.6
        for i in range(2, 32):
            after_reg[f"q{i}"] = 0.4
        reg = stats.paired_continuous_compare(before_reg, after_reg, seed=42, resamples=500)
        self.assertEqual(reg["verdict"], "regressed")
        self.assertLess(reg["ci_95_delta"][1], 0.0)
        self.assertEqual((reg["wins"], reg["losses"], reg["ties"]), (2, 30, 28))

        # Low-n flag accompanies an otherwise improved interval.
        small_before = {f"q{i}": 0.0 for i in range(10)}
        small_after = {f"q{i}": 1.0 for i in range(10)}
        small = stats.paired_continuous_compare(small_before, small_after, seed=42, resamples=300)
        self.assertTrue(small["low_sample_warning"])
        self.assertEqual(small["verdict"], "improved")
        self.assertEqual(small["wins"], 10)

        empty = stats.paired_continuous_compare({}, {}, resamples=100)
        self.assertEqual(empty["n"], 0)
        self.assertEqual(empty["verdict"], "inconclusive")
        self.assertTrue(empty["low_sample_warning"])
        self.assertEqual(empty["sign_test_p"], 1.0)
        self.assertEqual(empty["ci_95_delta"], [0.0, 0.0])

        # Mismatched key sets raise ValueError loudly, naming the offenders.
        with self.assertRaises(ValueError) as ctx:
            stats.paired_continuous_compare({"a": 1.0, "b": 2.0}, {"a": 1.0, "c": 2.0})
        message = str(ctx.exception)
        self.assertIsInstance(ctx.exception, stats.EvalStatsError)
        self.assertIn("mismatched", message)
        self.assertIn("b (before)", message)
        self.assertIn("c (after)", message)

        with self.assertRaises(stats.EvalStatsError):
            stats.paired_continuous_compare({"a": "bad"}, {"a": 1.0})
        with self.assertRaises(stats.EvalStatsError):
            stats.paired_continuous_compare({"a": 1.0}, {"a": 1.0}, tie_eps=-0.1)
        with self.assertRaises(stats.EvalStatsError):
            stats.exact_sign_test_p(-1, 0)


class EvalStatsCliTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.cwd = Path(self._tmp.name)
        # Held-out calibration fixture: 10 Pass / 10 Fail labels, judge at
        # TPR = TNR = 0.9 (9 of 10 per class), written per test so the suite
        # needs no checked-in binary-ish fixtures.
        self.judge_fixture = self.cwd / "judge_test_pairs.json"
        self.judge_fixture.write_text(
            json.dumps({
                "human": [1] * 10 + [0] * 10,
                "judge": [1] * 9 + [0] + [0] * 9 + [1],
            }),
            encoding="utf-8",
        )

    def run_cli(self, *args):
        return subprocess.run(
            [sys.executable, str(TOOL), *args],
            capture_output=True, text=True, cwd=self.cwd, timeout=60,
        )

    def test_cli_runs_from_foreign_cwd_and_detects_leakage(self):
        golden = self.cwd / "golden.jsonl"
        golden.write_text(
            json.dumps({"id": "g1", "input": "Need a 2-day room block for 40 attendees under 220 EUR"}) + "\n"
            + json.dumps({"id": "g2", "input": "Check cancellation penalty for booking B-441"}) + "\n",
            encoding="utf-8",
        )
        prompts = self.cwd / "prompts"
        prompts.mkdir()
        (prompts / "clean.md").write_text("You are an assistant. Answer accurately.\n", encoding="utf-8")

        ok = self.run_cli("check-leakage", "--dataset", str(golden), "--prompts", str(prompts), "--json")
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertTrue(json.loads(ok.stdout)["clean"])

        (prompts / "leaked.md").write_text(
            "Example input: Need a 2-day   room block for 40 attendees under 220 eur\n",
            encoding="utf-8",
        )
        bad = self.run_cli("check-leakage", "--dataset", str(golden), "--prompts", str(prompts), "--json")
        self.assertEqual(bad.returncode, 1)
        payload = json.loads(bad.stdout)
        self.assertFalse(payload["clean"])
        self.assertEqual(len(payload["leaks"]), 1)
        self.assertEqual(payload["leaks"][0]["example"], "g1.input")

    def test_cli_judge_rate_on_fixture(self):
        proc = self.run_cli(
            "judge-rate",
            "--test", str(self.judge_fixture),
            "--unlabeled-pass", "410",
            "--unlabeled-total", "500",
            "--bootstraps", "2000",
            "--seed", "42",
            "--threshold", "0.85",
            "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        data = json.loads(proc.stdout)
        self.assertAlmostEqual(data["theta_hat"], 0.90, places=6)
        self.assertEqual(data["verdict"], "inconclusive")

    def test_cli_compare_hard_regression_and_id_mismatch(self):
        before_rows = []
        after_rows = []
        for i in range(10):
            before_outcome, after_outcome = "Pass", "Pass"
            if i < 4:
                before_outcome, after_outcome = "Fail", "Pass"
            before_row = {"id": f"case-{i}", "outcome": before_outcome}
            after_row = {"id": f"case-{i}", "outcome": after_outcome}
            if i == 4:
                before_row = {"id": f"case-{i}", "outcome": "Pass", "hard": True}
                after_row = {"id": f"case-{i}", "outcome": "Fail", "hard": True}
            before_rows.append(before_row)
            after_rows.append(after_row)
        before_path = self.cwd / "before.jsonl"
        after_path = self.cwd / "after.jsonl"
        before_path.write_text(
            "\n".join(json.dumps(row) for row in before_rows) + "\n", encoding="utf-8"
        )
        after_path.write_text(
            "\n".join(json.dumps(row) for row in after_rows) + "\n", encoding="utf-8"
        )
        proc = self.run_cli("compare", "--before", str(before_path), "--after", str(after_path), "--json")
        self.assertEqual(proc.returncode, 1, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["verdict"], "hard-regression")
        self.assertIn("case-4", payload["hard_broken_ids"])

        after_path.write_text(
            "\n".join(json.dumps(row) for row in after_rows if row["id"] != "case-4") + "\n",
            encoding="utf-8",
        )
        bad = self.run_cli("compare", "--before", str(before_path), "--after", str(after_path), "--json")
        self.assertEqual(bad.returncode, 1)
        self.assertIn("error:", bad.stderr)

    def test_cli_check_leakage_against_other_split(self):
        test_path = self.cwd / "test.jsonl"
        test_path.write_text(
            json.dumps({"id": "x1", "input": "Reset the VPN token for user 4471 before Friday"}) + "\n"
            + json.dumps({"id": "x2", "input": "Refund the duplicate charge on invoice 8842 by Monday"}) + "\n"
            + json.dumps({"id": "x3", "input": "Escalate the billing dispute for account 7730 to the duty manager"}) + "\n",
            encoding="utf-8",
        )
        train_path = self.cwd / "train.jsonl"
        train_path.write_text(
            json.dumps({"id": "tr9", "input": "reset the  VPN token for user 4471 before friday"}) + "\n"
            + json.dumps({"id": "tr10", "input": "Close the venue booking for hall two after the deposit clears"}) + "\n",
            encoding="utf-8",
        )
        proc = self.run_cli("check-leakage", "--dataset", str(test_path), "--against", str(train_path), "--json")
        self.assertEqual(proc.returncode, 1, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertFalse(payload["clean"])
        self.assertEqual(len(payload["overlaps"]), 1)
        self.assertEqual(payload["overlaps"][0]["example"], "x1.input")
        self.assertEqual(payload["overlaps"][0]["other_example"], "tr9.input")

    def test_cli_check_leakage_near_duplicates_are_reported(self):
        test_path = self.cwd / "test.jsonl"
        test_path.write_text(
            json.dumps({"id": "x1", "input": "Reset the VPN token for user 4471 before Friday"}) + "\n"
            + json.dumps({"id": "x2", "input": "Refund the duplicate charge on invoice 8842 by Monday"}) + "\n"
            + json.dumps({"id": "x3", "input": "Escalate the billing dispute for account 7730 to the duty manager"}) + "\n",
            encoding="utf-8",
        )
        dev_path = self.cwd / "dev.jsonl"
        dev_path.write_text(
            json.dumps({"id": "d3", "input": "Reset the VPN token for user 4471 before next Friday"}) + "\n",
            encoding="utf-8",
        )
        proc = self.run_cli(
            "check-leakage", "--dataset", str(test_path), "--against", str(dev_path),
            "--near-threshold", "0.8", "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertTrue(payload["clean"])
        self.assertEqual(payload["overlaps"], [])
        self.assertEqual(len(payload["near_duplicates"]), 1)
        self.assertEqual(payload["near_duplicates"][0]["similarity"], 0.9)

        failed = self.run_cli(
            "check-leakage", "--dataset", str(test_path), "--against", str(dev_path),
            "--near-threshold", "0.8", "--fail-on-near", "--json",
        )
        self.assertEqual(failed.returncode, 1)
        self.assertFalse(json.loads(failed.stdout)["clean"])

    def test_cli_check_leakage_custom_fields_and_wrapper(self):
        dataset_path = self.cwd / "wrapped.json"
        dataset_path.write_text(
            json.dumps({
                "evals": [
                    {"id": 1, "prompt": "Audit the nightly golden run for provider drift on billing answers"},
                ]
            }),
            encoding="utf-8",
        )
        prompts = self.cwd / "prompts_custom"
        prompts.mkdir()
        (prompts / "system.md").write_text(
            "Audit the nightly golden run for provider drift on billing answers\n",
            encoding="utf-8",
        )
        proc = self.run_cli(
            "check-leakage", "--dataset", str(dataset_path), "--fields", "prompt",
            "--prompts", str(prompts), "--json",
        )
        self.assertEqual(proc.returncode, 1, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertFalse(payload["clean"])
        self.assertEqual(payload["leaks"][0]["example"], "1.prompt")

        bad = self.run_cli("check-leakage", "--dataset", str(dataset_path), "--json")
        self.assertEqual(bad.returncode, 1)
        self.assertIn("error:", bad.stderr)

    def test_cli_stability_gate_exit_code(self):
        rows = [
            {"id": "A", "outcomes": ["Pass", "Pass", "Pass"]},
            {"id": "B", "outcomes": ["Pass", "Pass", "Fail"]},
            {"id": "C", "outcomes": ["Pass", "Fail", "Fail"]},
            {"id": "D", "outcomes": ["Fail", "Fail", "Fail"]},
            {"id": "E", "outcomes": ["Pass", "Pass", "Fail"], "hard": True},
        ]
        path = self.cwd / "reruns.jsonl"
        path.write_text("\n".join(json.dumps(row) for row in rows) + "\n", encoding="utf-8")
        failed = self.run_cli("stability", "--input", str(path), "--json")
        self.assertEqual(failed.returncode, 1, failed.stderr)
        self.assertEqual(json.loads(failed.stdout)["gate"], "fail")

        rows[4].pop("hard")
        path.write_text("\n".join(json.dumps(row) for row in rows) + "\n", encoding="utf-8")
        passed = self.run_cli("stability", "--input", str(path), "--json")
        self.assertEqual(passed.returncode, 0, passed.stderr)
        self.assertEqual(json.loads(passed.stdout)["gate"], "pass")

    def test_cli_cluster_ci_and_composite_ci(self):
        cluster_path = self.cwd / "clusters.jsonl"
        rows = (
            [{"cluster": "conv-1", "value": 0.2 + i * 0.01} for i in range(5)]
            + [{"cluster": "conv-2", "value": 0.8 - i * 0.01} for i in range(5)]
            + [{"cluster": "conv-3", "value": 0.5 + i * 0.01} for i in range(5)]
        )
        cluster_path.write_text(
            "\n".join(json.dumps(row) for row in rows) + "\n", encoding="utf-8"
        )
        proc = self.run_cli(
            "cluster-ci", "--input", str(cluster_path),
            "--resamples", "300", "--seed", "42", "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["n"], 15)
        self.assertEqual(payload["n_clusters"], 3)
        self.assertTrue(payload["low_sample_warning"])
        self.assertEqual(payload["seed"], 42)
        self.assertEqual(len(payload["ci_95"]), 2)
        self.assertLessEqual(payload["ci_95"][0], payload["ci_95"][1])

        composite_path = self.cwd / "composite.json"
        composite_path.write_text(
            json.dumps({
                "external": {"weight": 0.7, "scores": [0.8, 0.85, 0.9, 0.82, 0.88]},
                "authored": {"weight": 0.3, "scores": [0.4, 0.45, 0.5, 0.42, 0.48]},
            }),
            encoding="utf-8",
        )
        comp = self.run_cli(
            "composite-ci", "--input", str(composite_path), "--resamples", "300", "--json",
        )
        self.assertEqual(comp.returncode, 0, comp.stderr)
        comp_payload = json.loads(comp.stdout)
        self.assertEqual(sorted(comp_payload["per_suite"]), ["authored", "external"])
        self.assertEqual(comp_payload["per_suite"]["external"]["n"], 5)
        self.assertTrue(comp_payload["low_sample_warning"])
        self.assertAlmostEqual(comp_payload["composite"], 0.7 * 0.85 + 0.3 * 0.45, places=5)

        wrapped = self.cwd / "wrapped_composite.json"
        wrapped.write_text(
            json.dumps({"suites": {"only": {"weight": 1.0, "scores": [0.5]}}}),
            encoding="utf-8",
        )
        wr = self.run_cli("composite-ci", "--input", str(wrapped), "--resamples", "100", "--json")
        self.assertEqual(wr.returncode, 0, wr.stderr)
        self.assertEqual(json.loads(wr.stdout)["n"], 1)

        bad = self.run_cli("cluster-ci", "--input", str(composite_path), "--json")
        self.assertEqual(bad.returncode, 1)
        self.assertIn("error:", bad.stderr)

    def test_cli_paired_scores_verdicts_and_mismatch(self):
        before = {f"q{i}": 0.5 for i in range(40)}
        after = dict(before)
        for i in range(11):
            after[f"q{i}"] = 0.9
        after["q11"] = 0.1
        before_path = self.cwd / "before_scores.json"
        after_path = self.cwd / "after_scores.json"
        before_path.write_text(json.dumps(before), encoding="utf-8")
        after_path.write_text(json.dumps(after), encoding="utf-8")

        proc = self.run_cli(
            "paired-scores", "--before", str(before_path), "--after", str(after_path),
            "--resamples", "500", "--seed", "42", "--json",
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertEqual(payload["n"], 40)
        self.assertEqual((payload["wins"], payload["losses"], payload["ties"]), (11, 1, 28))
        self.assertEqual(payload["sign_test_p"], 0.006348)
        self.assertEqual(payload["verdict"], "improved")
        self.assertFalse(payload["low_sample_warning"])

        # JSONL record-list input form agrees with the mapping form.
        records_path = self.cwd / "after_records.jsonl"
        records_path.write_text(
            "\n".join(json.dumps({"id": key, "score": value}) for key, value in after.items()) + "\n",
            encoding="utf-8",
        )
        rec = self.run_cli(
            "paired-scores", "--before", str(before_path), "--after", str(records_path),
            "--resamples", "500", "--seed", "42", "--json",
        )
        self.assertEqual(rec.returncode, 0, rec.stderr)
        self.assertEqual(json.loads(rec.stdout), payload)

        regressed = {f"q{i}": 0.4 for i in range(40)}
        reg_path = self.cwd / "regressed_scores.json"
        reg_path.write_text(json.dumps(regressed), encoding="utf-8")
        reg = self.run_cli(
            "paired-scores", "--before", str(before_path), "--after", str(reg_path),
            "--resamples", "200", "--json",
        )
        self.assertEqual(reg.returncode, 1, reg.stderr)
        reg_payload = json.loads(reg.stdout)
        self.assertEqual(reg_payload["verdict"], "regressed")
        self.assertEqual(reg_payload["losses"], 40)

        mismatched = dict(after)
        mismatched.pop("q0")
        mismatched["q-extra"] = 0.5
        mismatched_path = self.cwd / "mismatched_scores.json"
        mismatched_path.write_text(json.dumps(mismatched), encoding="utf-8")
        bad = self.run_cli(
            "paired-scores", "--before", str(before_path), "--after", str(mismatched_path),
            "--resamples", "200", "--json",
        )
        self.assertEqual(bad.returncode, 1)
        self.assertIn("error:", bad.stderr)
        self.assertIn("mismatch", bad.stderr.lower())
        self.assertIn("q0", bad.stderr)


if __name__ == "__main__":
    unittest.main()
