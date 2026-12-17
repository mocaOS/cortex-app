"""Cortex Evaluation Statistics — zero-dependency statistical and diagnostic toolkit.

Statistical primitives for Cortex evaluation engineering, implemented with only
Python 3.11+'s standard library. Each helper answers one question about the
quality of an evaluation, judge, retrieval arm, routing tier or review sample:

  agreement      Inter-annotator agreement (Cohen's Kappa, Fleiss's Kappa,
                 Krippendorff's Alpha, quadratic-weighted Kappa and raw percent
                 agreement; per-criterion results when the input has 'criteria').
  judge_rate     Held-out TPR/TNR, Rogan-Gladen bias correction, bootstrap 95%
                 confidence interval (with width) and small-class warnings.
  retrieval      Ranking metrics (Precision@k, Recall@k, HitRate@k, MRR@k,
                 NDCG@k) with binary or graded relevance, a selectable IDCG
                 convention, per-query k and optional grouping.
  heatmap        Multi-step transition failure heatmap (From -> In state counts,
                 column totals, hotspot transitions and a failure funnel from
                 reach counts when every trace carries states).
  cascade        Offline cascade threshold calibration for cheap-to-strong
                 routing (raw confidence scores or binary/multi-class logprobs).
  leakage        Golden/dev/test examples leaked into prompt templates or
                 repeated across splits, with optional near-duplicate matching.
  slices         Per-group outcome rates with Wilson 95% intervals, optional
                 stratification and low-n warnings.
  outliers       Distribution summary (quartiles, IQR fences, mean) with IQR
                 outliers and a fixed-budget percentile cut.
  comparison     Paired before/after comparisons: discordant counts, exact sign
                 test, paired bootstrap interval and a verdict.
  stability      Verdict stability across reruns: flip rate, k-of-n pass rule
                 and a hard-case gate.
  brittleness    Median perturbations to failure, with survivors entered as
                 censored lower bounds.
  sampling       Blended human-review sample across failure, uncertainty and
                 random strata.
  uncertainty    Cluster-aware and suite-weighted composite bootstrap 95%
                 confidence intervals, continuous paired comparisons with
                 exact sign tests, and exact Wilson intervals (Wave 45).
"""

from __future__ import annotations

from collections import Counter, defaultdict
import math
from pathlib import Path
import random
import re
from typing import Any

from .io import EvalStatsError, load_json_or_jsonl

__all__ = [
    "EvalStatsError",
    "assess_stability",
    "blended_sample",
    "brittleness_score",
    "build_heatmap",
    "calibrate_cascade",
    "check_leakage",
    "cluster_bootstrap_ci",
    "cohens_kappa",
    "compare_paired",
    "composite_bootstrap_ci",
    "compute_iaa",
    "estimate_judge_rate",
    "evaluate_retrieval",
    "exact_sign_test_p",
    "find_outliers",
    "fleiss_kappa",
    "krippendorff_alpha",
    "load_json_or_jsonl",
    "load_pairs_from_records",
    "load_pairs_from_sides",
    "mean_bootstrap_ci",
    "paired_continuous_compare",
    "parse_blend",
    "parse_test_pairs",
    "slice_rates",
    "weighted_kappa",
    "wilson_ci95",
]


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def to_binary(value: Any, field: str = "label") -> int:
    """Coerce a pass/fail label to 1 or 0, refusing anything ambiguous."""
    if isinstance(value, bool):
        return 1 if value else 0
    if isinstance(value, int) and value in (0, 1):
        return value
    if isinstance(value, str):
        norm = value.strip().lower()
        if norm in ("1", "pass", "true", "yes", "ok", "acceptable"):
            return 1
        if norm in ("0", "fail", "false", "no", "unacceptable"):
            return 0
    raise EvalStatsError(f"invalid binary {field}: {value!r} (expected 0/1, bool, or Pass/Fail)")


def as_flag(value: Any, field: str = "flag") -> bool:
    """Interpret a trace flag: booleans, 0/1, yes/no, true/false, or empty."""
    if value is None:
        return False
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        if value in (0, 1):
            return bool(value)
        raise EvalStatsError(f"invalid {field}: {value!r} (expected bool, 0/1, yes/no, true/false, or empty)")
    if isinstance(value, str):
        norm = value.strip().lower()
        if norm in ("true", "1", "yes"):
            return True
        if norm in ("false", "0", "no", ""):
            return False
    raise EvalStatsError(f"invalid {field}: {value!r} (expected bool, 0/1, yes/no, true/false, or empty)")


def _percentile(sorted_values: list[float], pct: float) -> float:
    if not sorted_values:
        raise EvalStatsError("cannot compute percentile of empty sequence")
    if len(sorted_values) == 1:
        return sorted_values[0]
    rank = (pct / 100.0) * (len(sorted_values) - 1)
    lo = math.floor(rank)
    hi = math.ceil(rank)
    if lo == hi:
        return sorted_values[lo]
    frac = rank - lo
    return sorted_values[lo] + frac * (sorted_values[hi] - sorted_values[lo])


_Z95 = 1.959963984540054


def _wilson(k: int, n: int) -> list[float]:
    """95% Wilson score interval for k positives in n observations."""
    if n < 1:
        raise EvalStatsError("Wilson interval requires n >= 1")
    if not (0 <= k <= n):
        raise EvalStatsError(f"Wilson interval requires 0 <= k <= n, got k={k}, n={n}")
    p = k / n
    z = _Z95
    d = 1 + z * z / n
    center = (p + z * z / (2 * n)) / d
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return [round(max(0.0, center - half), 6), round(min(1.0, center + half), 6)]


def _kappa_band(score: float) -> str:
    if score < 0.0:
        return "poor"
    if score <= 0.20:
        return "slight"
    if score <= 0.40:
        return "fair"
    if score <= 0.60:
        return "moderate"
    if score <= 0.80:
        return "substantial"
    return "almost-perfect"


def _alpha_band(score: float) -> str:
    if score >= 0.80:
        return "reliable"
    if score >= 0.67:
        return "tentative"
    return "low"


# ---------------------------------------------------------------------------
# 1. Inter-Annotator Agreement (IAA)
# ---------------------------------------------------------------------------


def _parse_raters(data: Any) -> list[list[Any]]:
    if isinstance(data, dict):
        if "raters" in data and isinstance(data["raters"], list):
            raters = data["raters"]
        elif "rater1" in data and "rater2" in data:
            raters = [data["rater1"], data["rater2"]]
        else:
            raise EvalStatsError("IAA input object must contain 'raters' or 'rater1'/'rater2'")
    elif isinstance(data, list) and data and all(isinstance(row, dict) for row in data):
        keys: list[str] = []
        for row in data:
            for key in row:
                if key not in ("id", "trace_id", "item_id") and key not in keys:
                    keys.append(key)
        raters = [[row.get(key) for row in data] for key in keys]
    else:
        raise EvalStatsError("IAA input must be a JSON object with raters or list of per-item rater dicts")

    if len(raters) < 2:
        raise EvalStatsError("IAA requires at least 2 raters")
    lengths = {len(r) for r in raters if isinstance(r, list)}
    if len(lengths) != 1 or not all(isinstance(r, list) for r in raters):
        raise EvalStatsError("every rater must provide a list of identical length")
    return raters


def cohens_kappa(rater1: list[Any], rater2: list[Any]) -> dict[str, Any]:
    if len(rater1) != len(rater2):
        raise EvalStatsError("rating lists must have the same length")
    if any(x is None for x in rater1) or any(x is None for x in rater2):
        raise EvalStatsError("Cohen's Kappa requires complete overlap; use --metric alpha for missing ratings")
    n = len(rater1)
    if n == 0:
        raise EvalStatsError("cannot compute Cohen's Kappa on zero items")
    agreements = sum(1 for a, b in zip(rater1, rater2) if a == b)
    p_o = agreements / n
    c1 = Counter(rater1)
    c2 = Counter(rater2)
    labels = sorted(set(c1) | set(c2), key=str)
    p_e = sum((c1[label] / n) * (c2[label] / n) for label in labels)
    if p_e == 1.0:
        if p_o == 1.0:
            kappa = 1.0
        else:
            raise EvalStatsError("expected agreement is 1.0 while observed agreement is not")
    else:
        kappa = (p_o - p_e) / (1.0 - p_e)
    confusion = {
        str(a): {str(b): sum(1 for x, y in zip(rater1, rater2) if x == a and y == b) for b in labels}
        for a in labels
    }
    return {
        "metric": "cohen",
        "raters": 2,
        "items": n,
        "percent_agreement": round(p_o, 6),
        "expected_agreement": round(p_e, 6),
        "score": round(kappa, 6),
        "interpretation": _kappa_band(kappa),
        "confusion_matrix": confusion,
    }


def _weighted_values(values: list[Any], label: str) -> list[float]:
    result = []
    for value in values:
        try:
            result.append(float(value))
        except (TypeError, ValueError) as exc:
            raise EvalStatsError(
                f"weighted Kappa requires complete numeric ratings ({label} has {value!r}); "
                "use --metric alpha for missing data"
            ) from exc
    return result


def weighted_kappa(rater1: list[Any], rater2: list[Any]) -> dict[str, Any]:
    if len(rater1) != len(rater2):
        raise EvalStatsError("rating lists must have the same length")
    n = len(rater1)
    if n == 0:
        raise EvalStatsError("cannot compute weighted Kappa on zero items")
    values1 = _weighted_values(rater1, "rater1")
    values2 = _weighted_values(rater2, "rater2")

    lo = min(values1 + values2)
    hi = max(values1 + values2)
    if hi == lo:
        return {
            "metric": "weighted",
            "weights": "quadratic",
            "raters": 2,
            "items": n,
            "weighted_observed_agreement": 1.0,
            "weighted_expected_agreement": 1.0,
            "score": 1.0,
            "interpretation": _kappa_band(1.0),
        }

    def weight(a: float, b: float) -> float:
        return 1.0 - ((a - b) / (hi - lo)) ** 2

    po_w = sum(weight(a, b) for a, b in zip(values1, values2)) / n
    c1 = Counter(values1)
    c2 = Counter(values2)
    pe_w = 0.0
    for a in c1:
        for b in c2:
            pe_w += weight(a, b) * (c1[a] / n) * (c2[b] / n)
    if pe_w == 1.0:
        if po_w == 1.0:
            score = 1.0
        else:
            raise EvalStatsError("expected weighted agreement is 1.0 while observed agreement is not")
    else:
        score = (po_w - pe_w) / (1.0 - pe_w)
    return {
        "metric": "weighted",
        "weights": "quadratic",
        "raters": 2,
        "items": n,
        "weighted_observed_agreement": round(po_w, 6),
        "weighted_expected_agreement": round(pe_w, 6),
        "score": round(score, 6),
        "interpretation": _kappa_band(score),
    }


def fleiss_kappa(raters: list[list[Any]]) -> dict[str, Any]:
    k = len(raters)
    if k < 2:
        raise EvalStatsError("Fleiss's Kappa requires at least 2 raters")
    n = len(raters[0])
    if n == 0:
        raise EvalStatsError("cannot compute Fleiss's Kappa on zero items")
    if any(v is None for r in raters for v in r):
        raise EvalStatsError("Fleiss's Kappa requires complete ratings; use --metric alpha for missing data")
    categories = sorted({v for r in raters for v in r}, key=str)
    cat_totals = Counter()
    p_items = []
    for i in range(n):
        row = Counter(r[i] for r in raters)
        cat_totals.update(row)
        p_i = (sum(count * count for count in row.values()) - k) / (k * (k - 1))
        p_items.append(p_i)
    p_o = sum(p_items) / n
    total = n * k
    p_e = sum((cat_totals[c] / total) ** 2 for c in categories)
    if p_e == 1.0:
        kappa = 1.0 if abs(p_o - 1.0) < 1e-12 else 0.0
    else:
        kappa = (p_o - p_e) / (1.0 - p_e)
    return {
        "metric": "fleiss",
        "raters": k,
        "items": n,
        "percent_agreement": round(p_o, 6),
        "expected_agreement": round(p_e, 6),
        "score": round(kappa, 6),
        "interpretation": _kappa_band(kappa),
    }


def krippendorff_alpha(raters: list[list[Any]], scale: str = "nominal") -> dict[str, Any]:
    if scale not in ("nominal", "ordinal"):
        raise EvalStatsError(f"unsupported scale for Krippendorff's Alpha: {scale!r}")
    n_items = len(raters[0])
    if n_items == 0:
        raise EvalStatsError("cannot compute Krippendorff's Alpha on zero items")
    units: list[list[Any]] = []
    for i in range(n_items):
        vals = [r[i] for r in raters if r[i] is not None]
        if len(vals) >= 2:
            units.append(vals)
    if not units:
        raise EvalStatsError("Krippendorff's Alpha needs at least one item rated by >= 2 raters")

    value_counts = Counter(v for unit in units for v in unit)
    n_total = sum(value_counts.values())
    if scale == "ordinal":
        try:
            categories = sorted(value_counts.keys(), key=float)
        except (TypeError, ValueError) as exc:
            raise EvalStatsError("ordinal Krippendorff's Alpha requires numeric categories") from exc
        idx = {cat: i for i, cat in enumerate(categories)}
        counts = [value_counts[c] for c in categories]

        def dist_sq(a: Any, b: Any) -> float:
            ia, ib = idx[a], idx[b]
            if ia == ib:
                return 0.0
            lo, hi = (ia, ib) if ia < ib else (ib, ia)
            mid = sum(counts[lo:hi + 1]) - 0.5 * (counts[lo] + counts[hi])
            return mid * mid
    else:
        categories = sorted(value_counts.keys(), key=str)

        def dist_sq(a: Any, b: Any) -> float:
            return 0.0 if a == b else 1.0

    d_o_sum = 0.0
    for unit in units:
        m_u = len(unit)
        pair_sum = 0.0
        for a_i in range(m_u):
            for b_i in range(m_u):
                if a_i != b_i:
                    pair_sum += dist_sq(unit[a_i], unit[b_i])
        d_o_sum += pair_sum / (m_u - 1)
    d_o = d_o_sum / n_total

    d_e_sum = 0.0
    for a in categories:
        for b in categories:
            if a != b:
                d_e_sum += value_counts[a] * value_counts[b] * dist_sq(a, b)
    d_e = d_e_sum / (n_total * (n_total - 1))

    if d_e == 0.0:
        alpha = 1.0 if d_o == 0.0 else 0.0
    else:
        alpha = 1.0 - (d_o / d_e)
    return {
        "metric": "alpha",
        "scale": scale,
        "raters": len(raters),
        "items_total": n_items,
        "items_pairable": len(units),
        "observed_disagreement": round(d_o, 6),
        "expected_disagreement": round(d_e, 6),
        "score": round(alpha, 6),
        "interpretation": _alpha_band(alpha),
    }


def compute_iaa(data: Any, metric: str = "auto", scale: str = "nominal") -> dict[str, Any]:
    if isinstance(data, dict) and "criteria" in data:
        criteria = data["criteria"]
        if not isinstance(criteria, dict) or not criteria:
            raise EvalStatsError("IAA 'criteria' must be a non-empty object of criterion name -> rater data")
        per_criterion = {
            name: compute_iaa(value, metric=metric, scale=scale)
            for name, value in criteria.items()
        }
        lowest_name = min(per_criterion, key=lambda name: per_criterion[name]["score"])
        return {
            "criteria": len(per_criterion),
            "per_criterion": per_criterion,
            "lowest": {"criterion": lowest_name, "score": per_criterion[lowest_name]["score"]},
        }
    raters = _parse_raters(data)
    has_missing = any(v is None for r in raters for v in r)
    if metric == "auto":
        if has_missing or scale == "ordinal":
            metric = "alpha"
        elif len(raters) == 2:
            metric = "cohen"
        else:
            metric = "fleiss"
    if metric == "cohen":
        if len(raters) != 2:
            raise EvalStatsError(f"Cohen's Kappa requires exactly 2 raters, got {len(raters)}")
        return cohens_kappa(raters[0], raters[1])
    if metric == "fleiss":
        return fleiss_kappa(raters)
    if metric == "alpha":
        return krippendorff_alpha(raters, scale=scale)
    if metric == "weighted":
        if len(raters) != 2:
            raise EvalStatsError(f"weighted Kappa requires exactly 2 raters, got {len(raters)}")
        return weighted_kappa(raters[0], raters[1])
    raise EvalStatsError(f"unknown IAA metric: {metric!r}")


# ---------------------------------------------------------------------------
# 2. Judge Calibration & Rogan-Gladen True Success Rate + Bootstrap CI
# ---------------------------------------------------------------------------


def parse_test_pairs(data: Any) -> tuple[list[int], list[int]]:
    """Read held-out (human, judge) label pairs from either supported shape."""
    if isinstance(data, dict) and "human" in data and "judge" in data:
        humans = [to_binary(v, "human") for v in data["human"]]
        judges = [to_binary(v, "judge") for v in data["judge"]]
        if len(humans) != len(judges):
            raise EvalStatsError("human and judge lists must have identical lengths")
        return humans, judges
    if isinstance(data, list) and data and all(isinstance(row, dict) for row in data):
        humans = [to_binary(row.get("human"), "human") for row in data]
        judges = [to_binary(row.get("judge"), "judge") for row in data]
        return humans, judges
    raise EvalStatsError("test set must be {'human': [...], 'judge': [...]} or list of {'human', 'judge'} dicts")


def estimate_judge_rate(
    test_human: list[int],
    test_judge: list[int],
    unlabeled_pass: int,
    unlabeled_total: int,
    *,
    bootstraps: int = 20000,
    seed: int = 42,
    threshold: float | None = None,
    include_unlabeled_uncertainty: bool = False,
) -> dict[str, Any]:
    if len(test_human) != len(test_judge) or not test_human:
        raise EvalStatsError("test set must contain non-empty matched human and judge labels")
    if unlabeled_total <= 0 or not (0 <= unlabeled_pass <= unlabeled_total):
        raise EvalStatsError("unlabeled_total must be > 0 and 0 <= unlabeled_pass <= unlabeled_total")
    if bootstraps < 100:
        raise EvalStatsError("bootstraps must be >= 100")

    n = len(test_human)
    tp = sum(1 for h, j in zip(test_human, test_judge) if h == 1 and j == 1)
    fn = sum(1 for h, j in zip(test_human, test_judge) if h == 1 and j == 0)
    tn = sum(1 for h, j in zip(test_human, test_judge) if h == 0 and j == 0)
    fp = sum(1 for h, j in zip(test_human, test_judge) if h == 0 and j == 1)
    pos = tp + fn
    neg = tn + fp
    if pos == 0 or neg == 0:
        raise EvalStatsError("test set must include both Pass (1) and Fail (0) human labels")

    tpr = tp / pos
    tnr = tn / neg
    denom = tpr + tnr - 1.0
    if denom < 0.05:
        raise EvalStatsError(
            f"judge accuracy too low for Rogan-Gladen correction: TPR={tpr:.3f}, TNR={tnr:.3f}, "
            f"TPR+TNR-1={denom:.3f} (< 0.05); improve the judge before estimating pass rates"
        )

    p_obs = unlabeled_pass / unlabeled_total
    theta_hat = max(0.0, min(1.0, (p_obs + tnr - 1.0) / denom))

    rng = random.Random(seed)
    cum_weights = (tp, tp + fn, tp + fn + tn, n)
    categories = (0, 1, 2, 3)
    samples: list[float] = []
    skipped = 0
    for _ in range(bootstraps):
        draw = rng.choices(categories, cum_weights=cum_weights, k=n)
        tp_s = draw.count(0)
        fn_s = draw.count(1)
        tn_s = draw.count(2)
        pos_s = tp_s + fn_s
        neg_s = n - pos_s
        if pos_s == 0 or neg_s == 0:
            skipped += 1
            continue
        tpr_s = tp_s / pos_s
        tnr_s = tn_s / neg_s
        denom_s = tpr_s + tnr_s - 1.0
        if denom_s < 0.05:
            skipped += 1
            continue
        if include_unlabeled_uncertainty:
            u_draw = rng.choices((1, 0), weights=(unlabeled_pass, unlabeled_total - unlabeled_pass), k=unlabeled_total)
            p_obs_s = u_draw.count(1) / unlabeled_total
        else:
            p_obs_s = p_obs
        theta_s = max(0.0, min(1.0, (p_obs_s + tnr_s - 1.0) / denom_s))
        samples.append(theta_s)

    if not samples:
        raise EvalStatsError("no valid bootstrap resamples; check judge calibration and test size")
    samples.sort()
    ci_low = _percentile(samples, 2.5)
    ci_high = _percentile(samples, 97.5)

    warnings: list[str] = []
    if pos < 30 or neg < 30:
        warnings.append(
            f"held-out test split has fewer than 30 examples in a class (Pass={pos}, Fail={neg}); "
            "expect a wide interval and treat tight launch margins as undecided"
        )

    result: dict[str, Any] = {
        "test_n": n,
        "test_pass": pos,
        "test_fail": neg,
        "confusion": {"tp": tp, "fn": fn, "tn": tn, "fp": fp},
        "tpr": round(tpr, 6),
        "tnr": round(tnr, 6),
        "denominator": round(denom, 6),
        "unlabeled_total": unlabeled_total,
        "unlabeled_pass": unlabeled_pass,
        "p_obs": round(p_obs, 6),
        "theta_hat": round(theta_hat, 6),
        "ci_95": [round(ci_low, 6), round(ci_high, 6)],
        "ci_width": round(ci_high - ci_low, 6),
        "warnings": warnings,
        "bootstraps_requested": bootstraps,
        "bootstraps_valid": len(samples),
        "bootstraps_skipped": skipped,
        "seed": seed,
    }
    if threshold is not None:
        if not (0.0 <= threshold <= 1.0):
            raise EvalStatsError("threshold must be between 0.0 and 1.0")
        if ci_low >= threshold:
            verdict = "meets-threshold"
        elif ci_high < threshold:
            verdict = "below-threshold"
        else:
            verdict = "inconclusive"
        result["threshold"] = threshold
        result["verdict"] = verdict
    return result


# ---------------------------------------------------------------------------
# 3. Retrieval Ranking Metrics
# ---------------------------------------------------------------------------


def evaluate_retrieval(
    queries: Any,
    k: int,
    binary_threshold: float = 0.0,
    idcg: str = "judged",
    group_by: str | None = None,
) -> dict[str, Any]:
    if k < 1:
        raise EvalStatsError("k must be >= 1")
    if idcg not in ("judged", "retrieved"):
        raise EvalStatsError(f"unsupported IDCG convention: {idcg!r} (expected 'judged' or 'retrieved')")
    if isinstance(queries, dict) and "queries" in queries:
        queries = queries["queries"]
    if not isinstance(queries, list) or not queries:
        raise EvalStatsError("retrieval input must be a non-empty list of query records")

    per_query = []
    precisions = []
    recalls = []
    hits = []
    mrrs = []
    ndcgs = []
    k_overrides = 0
    group_buckets: dict[str, dict[str, Any]] = {}

    for idx, row in enumerate(queries):
        if not isinstance(row, dict) or "retrieved" not in row or "relevant" not in row:
            raise EvalStatsError(f"query index {idx} must have 'retrieved' and 'relevant'")
        query_k = k
        if row.get("k") is not None:
            query_k = row["k"]
            if isinstance(query_k, bool) or not isinstance(query_k, int) or query_k < 1:
                raise EvalStatsError(f"query index {idx}: 'k' must be an integer of at least 1")
            k_overrides += 1
        raw_retrieved = row["retrieved"]
        if not isinstance(raw_retrieved, (list, tuple)):
            raise EvalStatsError(f"query index {idx}: 'retrieved' must be a list of documents")
        retrieved = list(raw_retrieved)[:query_k]
        raw_rel = row["relevant"]
        if isinstance(raw_rel, dict):
            grades = {str(doc): float(score) for doc, score in raw_rel.items()}
        elif isinstance(raw_rel, list):
            grades = {str(doc): 1.0 for doc in raw_rel}
        else:
            raise EvalStatsError(f"query index {idx}: 'relevant' must be list or doc->grade dict")

        binary_rel = {doc for doc, score in grades.items() if score > binary_threshold}
        seen = set()
        dedup_retrieved = []
        for doc in retrieved:
            s = str(doc)
            if s not in seen:
                seen.add(s)
                dedup_retrieved.append(s)

        rel_in_top_k = sum(1 for doc in dedup_retrieved if doc in binary_rel)
        precision = rel_in_top_k / query_k
        recall = (rel_in_top_k / len(binary_rel)) if binary_rel else None
        hit = 1.0 if rel_in_top_k > 0 else 0.0

        rr = 0.0
        for rank, doc in enumerate(dedup_retrieved, start=1):
            if doc in binary_rel:
                rr = 1.0 / rank
                break

        dcg = sum(grades.get(doc, 0.0) / math.log2(rank + 1) for rank, doc in enumerate(dedup_retrieved, start=1))
        if idcg == "judged":
            ideal_scores = sorted((s for s in grades.values() if s > 0.0), reverse=True)[:query_k]
        else:
            ideal_scores = sorted(
                (grades.get(doc, 0.0) for doc in dedup_retrieved if grades.get(doc, 0.0) > 0.0),
                reverse=True,
            )[:query_k]
        ideal_dcg = sum(score / math.log2(rank + 1) for rank, score in enumerate(ideal_scores, start=1))
        ndcg = (dcg / ideal_dcg) if ideal_dcg > 0.0 else None

        precisions.append(precision)
        if recall is not None:
            recalls.append(recall)
        hits.append(hit)
        mrrs.append(rr)
        if ndcg is not None:
            ndcgs.append(ndcg)

        if group_by is not None:
            raw_label = row.get(group_by)
            label = "(missing)" if raw_label is None else str(raw_label)
            bucket = group_buckets.setdefault(
                label,
                {"queries": 0, "precision": [], "recall": [], "hit": [], "rr": [], "ndcg": []},
            )
            bucket["queries"] += 1
            bucket["precision"].append(precision)
            if recall is not None:
                bucket["recall"].append(recall)
            bucket["hit"].append(hit)
            bucket["rr"].append(rr)
            if ndcg is not None:
                bucket["ndcg"].append(ndcg)

        per_query.append({
            "query_id": row.get("query_id", f"q-{idx + 1}"),
            "k": query_k,
            "precision_at_k": round(precision, 6),
            "recall_at_k": round(recall, 6) if recall is not None else None,
            "hit_at_k": hit,
            "rr_at_k": round(rr, 6),
            "ndcg_at_k": round(ndcg, 6) if ndcg is not None else None,
        })

    result: dict[str, Any] = {
        "k": k,
        "idcg": idcg,
        "binary_threshold": binary_threshold,
        "k_overrides": k_overrides,
        "queries": len(per_query),
        "precision_at_k": round(sum(precisions) / len(precisions), 6),
        "recall_at_k": round(sum(recalls) / len(recalls), 6) if recalls else None,
        "hit_rate_at_k": round(sum(hits) / len(hits), 6),
        "mrr_at_k": round(sum(mrrs) / len(mrrs), 6),
        "ndcg_at_k": round(sum(ndcgs) / len(ndcgs), 6) if ndcgs else None,
        "per_query": per_query,
    }
    if group_by is not None:
        groups: dict[str, Any] = {}
        for label in sorted(group_buckets):
            bucket = group_buckets[label]
            recall_values = bucket["recall"]
            ndcg_values = bucket["ndcg"]
            groups[label] = {
                "queries": bucket["queries"],
                "precision_at_k": round(sum(bucket["precision"]) / bucket["queries"], 6),
                "recall_at_k": round(sum(recall_values) / len(recall_values), 6) if recall_values else None,
                "hit_rate_at_k": round(sum(bucket["hit"]) / bucket["queries"], 6),
                "mrr_at_k": round(sum(bucket["rr"]) / bucket["queries"], 6),
                "ndcg_at_k": round(sum(ndcg_values) / len(ndcg_values), 6) if ndcg_values else None,
            }
        result["groups"] = groups
    return result


# ---------------------------------------------------------------------------
# 4. Transition Failure Heatmap
# ---------------------------------------------------------------------------


def build_heatmap(traces: Any) -> dict[str, Any]:
    if isinstance(traces, dict) and "traces" in traces:
        traces = traces["traces"]
    if not isinstance(traces, list) or not traces:
        raise EvalStatsError("heatmap input must be a non-empty list of trace records")

    matrix: dict[str, Counter[str]] = defaultdict(Counter)
    col_totals: Counter[str] = Counter()
    row_totals: Counter[str] = Counter()
    reach_counts: Counter[str] = Counter()
    first_failure_counts: Counter[str] = Counter()
    failed_count = 0
    passed_count = 0
    all_have_states = True

    for idx, row in enumerate(traces):
        if not isinstance(row, dict):
            raise EvalStatsError(f"trace index {idx} must be a JSON object")
        raw_states = row.get("states")
        if not isinstance(raw_states, list):
            all_have_states = False
        if row.get("status") in ("pass", "Pass", "success", True) and "in_state" not in row and "first_failure_state" not in row:
            passed_count += 1
            if isinstance(raw_states, list):
                for state in dict.fromkeys(str(s) for s in raw_states):
                    reach_counts[state] += 1
            continue
        if "from_state" in row and "in_state" in row:
            from_state = str(row["from_state"])
            in_state = str(row["in_state"])
            first_failing = in_state
        elif "states" in row and "first_failure_state" in row:
            states = [str(s) for s in row["states"]]
            in_state = str(row["first_failure_state"])
            if in_state not in states:
                raise EvalStatsError(f"trace index {idx}: first_failure_state {in_state!r} not in states")
            pos = states.index(in_state)
            from_state = "START" if pos == 0 else states[pos - 1]
            first_failing = in_state
        else:
            raise EvalStatsError(
                f"trace index {idx}: expected ('from_state', 'in_state') or ('states', 'first_failure_state')"
            )
        matrix[from_state][in_state] += 1
        col_totals[in_state] += 1
        row_totals[from_state] += 1
        failed_count += 1
        if isinstance(raw_states, list):
            label_states = [str(s) for s in raw_states]
            if first_failing in label_states:
                reached = label_states[: label_states.index(first_failing) + 1]
                first_failure_counts[first_failing] += 1
            else:
                reached = label_states
            for state in dict.fromkeys(reached):
                reach_counts[state] += 1

    transitions = [
        {"from_state": frm, "in_state": dst, "count": count}
        for frm, counter in matrix.items()
        for dst, count in counter.items()
    ]
    transitions.sort(key=lambda item: (-item["count"], item["from_state"], item["in_state"]))
    ordered_matrix = {frm: dict(sorted(counter.items())) for frm, counter in sorted(matrix.items())}
    ordered_cols = dict(sorted(col_totals.items(), key=lambda kv: (-kv[1], kv[0])))

    funnel: list[dict[str, Any]] | None = None
    funnel_note: str | None = None
    if all_have_states:
        funnel = [
            {
                "state": state,
                "reached": reached,
                "first_failures": first_failure_counts.get(state, 0),
                "conditional_failure_rate": round(first_failure_counts.get(state, 0) / reached, 6),
            }
            for state, reached in reach_counts.items()
        ]
        funnel.sort(key=lambda item: (-item["conditional_failure_rate"], item["state"]))
    else:
        funnel_note = "supply 'states' for every trace (passing and failing) to compute reach counts"

    return {
        "failed_traces": failed_count,
        "passed_traces": passed_count,
        "matrix": ordered_matrix,
        "column_totals": ordered_cols,
        "row_totals": dict(sorted(row_totals.items(), key=lambda kv: (-kv[1], kv[0]))),
        "hotspots": transitions[:10],
        "funnel": funnel,
        "funnel_note": funnel_note,
    }


# ---------------------------------------------------------------------------
# 5. Offline Cascade Calibration
# ---------------------------------------------------------------------------


def _confidence_from_logprobs(logprobs: dict[str, float]) -> float:
    if not isinstance(logprobs, dict) or len(logprobs) < 2:
        raise EvalStatsError("logprobs must map at least 2 candidate classes to numeric log-probabilities")
    vals = [float(v) for v in logprobs.values()]
    max_lp = max(vals)
    probs = [math.exp(v - max_lp) for v in vals]
    total = sum(probs)
    if total <= 0.0:
        raise EvalStatsError("invalid logprobs sum")
    return max(probs) / total


def calibrate_cascade(records: Any, target_agreement: float = 0.95) -> dict[str, Any]:
    if not (0.0 < target_agreement <= 1.0):
        raise EvalStatsError("target_agreement must be in (0.0, 1.0]")
    if isinstance(records, dict) and "examples" in records:
        records = records["examples"]
    if not isinstance(records, list) or not records:
        raise EvalStatsError("cascade input must be a non-empty list of held-out examples")

    parsed: list[tuple[float, bool]] = []
    for idx, row in enumerate(records):
        if not isinstance(row, dict):
            raise EvalStatsError(f"example index {idx} must be a JSON object")
        if "confidence" in row and row["confidence"] is not None:
            conf = float(row["confidence"])
        elif "logprobs" in row and isinstance(row["logprobs"], dict):
            conf = _confidence_from_logprobs(row["logprobs"])
        else:
            raise EvalStatsError(f"example index {idx} needs numeric 'confidence' or 'logprobs'")
        if "match" in row:
            matched = bool(row["match"])
        elif "proxy_answer" in row and "oracle_answer" in row:
            matched = row["proxy_answer"] == row["oracle_answer"]
        else:
            raise EvalStatsError(f"example index {idx} needs 'match' or ('proxy_answer', 'oracle_answer')")
        parsed.append((conf, matched))

    # Group by exact confidence value descending so the runtime rule `conf >= t`
    # includes every tied item at threshold `t` honestly.
    groups: dict[float, list[bool]] = defaultdict(list)
    for conf, matched in parsed:
        groups[conf].append(matched)

    n = len(parsed)
    best: dict[str, Any] | None = None
    seen = 0
    matches = 0
    for conf in sorted(groups.keys(), reverse=True):
        batch = groups[conf]
        seen += len(batch)
        matches += sum(1 for ok in batch if ok)
        rate = matches / seen
        if rate >= target_agreement:
            best = {
                "calibrated": True,
                "threshold": round(conf, 6),
                "target_agreement": target_agreement,
                "achieved_agreement": round(rate, 6),
                "proxy_handled": seen,
                "proxy_share": round(seen / n, 6),
                "escalated_share": round((n - seen) / n, 6),
                "n": n,
            }

    if best is None:
        return {
            "calibrated": False,
            "threshold": None,
            "target_agreement": target_agreement,
            "achieved_agreement": None,
            "proxy_handled": 0,
            "proxy_share": 0.0,
            "escalated_share": 1.0,
            "n": n,
            "fallback": "route_all_to_oracle",
        }
    return best


# ---------------------------------------------------------------------------
# 6. Golden-Set / Split Data Leakage Check
# ---------------------------------------------------------------------------


def _normalize_ws(text: str) -> str:
    return re.sub(r"\s+", " ", text).strip().lower()


def _extract_texts(data: Any, fields: list[str] | None = None) -> list[tuple[str, str]]:
    items: list[tuple[str, str]] = []
    if isinstance(data, dict):
        for key in ("examples", "evals", "items", "records"):
            if key in data and isinstance(data[key], list):
                data = data[key]
                break
    if not isinstance(data, list):
        raise EvalStatsError("dataset must be a JSON/JSONL list of examples")
    keys = list(fields) if fields else ["input", "query", "prompt", "text", "user_query"]
    for idx, row in enumerate(data):
        if isinstance(row, str):
            items.append((f"item-{idx + 1}", row))
        elif isinstance(row, dict):
            item_id = str(row.get("id", row.get("trace_id", f"item-{idx + 1}")))
            for key in keys:
                val = row.get(key)
                if isinstance(val, str) and val.strip():
                    items.append((f"{item_id}.{key}", val))
        else:
            raise EvalStatsError(f"dataset item {idx} must be a string or object")
    return items


def check_leakage(
    dataset_path: Path,
    prompt_paths: list[Path] | None = None,
    min_chars: int = 20,
    against: list[Path] | None = None,
    fields: list[str] | None = None,
    near_threshold: float | None = None,
    fail_on_near: bool = False,
) -> dict[str, Any]:
    if min_chars < 5:
        raise EvalStatsError("min_chars must be >= 5")
    if not prompt_paths and not against:
        raise EvalStatsError("check-leakage needs at least one of --prompts and --against")
    if near_threshold is not None and not (0 < near_threshold <= 1):
        raise EvalStatsError("--near-threshold must satisfy 0 < t <= 1")

    examples = _extract_texts(load_json_or_jsonl(dataset_path), fields=fields)
    normalized = [(label, text, _normalize_ws(text)) for label, text in examples]
    checked = sum(1 for _, _, norm in normalized if len(norm) >= min_chars)

    prompt_corpus: list[tuple[str, str]] = []
    if prompt_paths:
        files: list[Path] = []
        for p in prompt_paths:
            if p.is_dir():
                files.extend(sorted(f for f in p.rglob("*") if f.is_file()))
            elif p.is_file():
                files.append(p)
            else:
                raise EvalStatsError(f"prompt path does not exist: {p}")
        if not files:
            raise EvalStatsError("no prompt files found to inspect")
        for f in files:
            try:
                prompt_corpus.append((str(f), _normalize_ws(f.read_text(encoding="utf-8"))))
            except (OSError, UnicodeDecodeError):
                continue

    leaks = []
    for label, text, norm in normalized:
        if len(norm) < min_chars:
            continue
        for filename, corpus in prompt_corpus:
            if norm in corpus:
                leaks.append({
                    "example": label,
                    "prompt_file": filename,
                    "snippet": text.strip()[:120],
                })

    other_datasets: list[tuple[Path, list[tuple[str, str, str]]]] = []
    for other_path in against or []:
        other_examples = _extract_texts(load_json_or_jsonl(other_path), fields=fields)
        other_datasets.append(
            (other_path, [(label, text, _normalize_ws(text)) for label, text in other_examples])
        )

    overlaps = []
    for other_path, other_examples in other_datasets:
        other_lookup: dict[str, str] = {}
        for label, _, norm in other_examples:
            if len(norm) >= min_chars and norm not in other_lookup:
                other_lookup[norm] = label
        for label, _, norm in normalized:
            if len(norm) < min_chars:
                continue
            match = other_lookup.get(norm)
            if match is not None:
                overlaps.append({
                    "example": label,
                    "other_dataset": str(other_path),
                    "other_example": match,
                })

    near_duplicates = []
    if near_threshold is not None:
        for other_path, other_examples in other_datasets:
            for label, _, norm in normalized:
                tokens = set(re.findall(r"\w+", norm))
                if len(tokens) < 5:
                    continue
                for other_label, _, other_norm in other_examples:
                    if other_norm == norm and len(norm) >= min_chars:
                        continue
                    other_tokens = set(re.findall(r"\w+", other_norm))
                    if len(other_tokens) < 5:
                        continue
                    union = tokens | other_tokens
                    similarity = len(tokens & other_tokens) / len(union) if union else 0.0
                    if similarity >= near_threshold:
                        near_duplicates.append({
                            "example": label,
                            "other_dataset": str(other_path),
                            "other_example": other_label,
                            "similarity": round(similarity, 6),
                        })

    clean = not leaks and not overlaps and not (fail_on_near and near_duplicates)
    return {
        "clean": clean,
        "dataset": str(dataset_path),
        "examples_checked": checked,
        "prompt_files_checked": len(prompt_corpus),
        "leaks": leaks,
        "against": [str(path) for path in against or []],
        "overlaps": overlaps,
        "near_duplicates": near_duplicates,
        "near_threshold": near_threshold,
    }


# ---------------------------------------------------------------------------
# 7. Slice Rates (prevalence by group, Wilson intervals)
# ---------------------------------------------------------------------------


def _group_rates(bucket: dict[str, list[int]], min_n: int) -> list[dict[str, Any]]:
    groups = []
    for label in sorted(bucket):
        values = bucket[label]
        n = len(values)
        positives = sum(values)
        groups.append({
            "group": label,
            "n": n,
            "positives": positives,
            "rate": round(positives / n, 6),
            "ci_95": _wilson(positives, n),
            "low_n": n < min_n,
        })
    return groups


def slice_rates(
    records: Any,
    field: str = "outcome",
    group_by: str | None = None,
    stratify_by: str | None = None,
    min_n: int = 20,
) -> dict[str, Any]:
    if not group_by:
        raise EvalStatsError("slice requires --group-by")
    if min_n < 1:
        raise EvalStatsError("--min-n must be at least 1")
    if isinstance(records, dict):
        for key in ("records", "traces"):
            if key in records:
                records = records[key]
                break
    if not isinstance(records, list) or not records:
        raise EvalStatsError("slice input must be a non-empty list of records")

    overall_counts: dict[str, list[int]] = defaultdict(list)
    strata_counts: dict[str, dict[str, list[int]]] = defaultdict(lambda: defaultdict(list))
    counted = 0
    skipped = 0
    for idx, record in enumerate(records):
        if not isinstance(record, dict):
            raise EvalStatsError(f"record index {idx} must be a JSON object")
        value = record.get(field)
        if value is None:
            skipped += 1
            continue
        positive = to_binary(value, field)
        group_label = "(missing)" if record.get(group_by) is None else str(record[group_by])
        overall_counts[group_label].append(positive)
        if stratify_by is not None:
            stratum_label = "(missing)" if record.get(stratify_by) is None else str(record[stratify_by])
            strata_counts[stratum_label][group_label].append(positive)
        counted += 1
    if counted == 0:
        raise EvalStatsError("every record was skipped: the field has no usable values")

    positives_total = sum(sum(values) for values in overall_counts.values())
    groups = _group_rates(overall_counts, min_n)
    warnings = []
    for group in groups:
        if group["low_n"]:
            warnings.append(
                f"group '{group['group']}' has n={group['n']} below min_n={min_n}: "
                "read its traces before drawing conclusions"
            )

    result: dict[str, Any] = {
        "field": field,
        "group_by": group_by,
        "stratify_by": stratify_by,
        "min_n": min_n,
        "records": counted,
        "skipped": skipped,
        "overall": {
            "n": counted,
            "positives": positives_total,
            "rate": round(positives_total / counted, 6),
            "ci_95": _wilson(positives_total, counted),
        },
        "groups": groups,
    }
    if stratify_by is not None:
        strata = []
        for stratum_label in sorted(strata_counts):
            bucket = strata_counts[stratum_label]
            stratum_groups = _group_rates(bucket, min_n)
            strata.append({
                "stratum": stratum_label,
                "n": sum(len(values) for values in bucket.values()),
                "groups": stratum_groups,
            })
            for group in stratum_groups:
                if group["low_n"]:
                    warnings.append(
                        f"stratum '{stratum_label}' group '{group['group']}' has n={group['n']} "
                        f"below min_n={min_n}: read its traces before drawing conclusions"
                    )
        result["strata"] = strata
    result["warnings"] = warnings
    return result


# ---------------------------------------------------------------------------
# 8. Distribution Summary and Outlier Flags
# ---------------------------------------------------------------------------


def find_outliers(
    records: Any,
    field: str,
    id_field: str | None = None,
    pct: float = 1.0,
) -> dict[str, Any]:
    if not (0 < pct <= 50):
        raise EvalStatsError("pct must satisfy 0 < pct <= 50")
    if isinstance(records, dict):
        for key in ("records", "traces"):
            if key in records:
                records = records[key]
                break
    if not isinstance(records, list):
        raise EvalStatsError("outliers input must be a list of records")

    values: list[float] = []
    ids: list[str] = []
    skipped = 0
    for idx, record in enumerate(records):
        if not isinstance(record, dict):
            raise EvalStatsError(f"record index {idx} must be a JSON object")
        value = record.get(field)
        if value is None:
            skipped += 1
            continue
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise EvalStatsError(f"record index {idx}: {field} must be numeric, got {value!r}")
        identifier = None
        if id_field is not None:
            identifier = record.get(id_field)
        if identifier is None:
            identifier = record.get("trace_id", record.get("id"))
        if identifier is None:
            identifier = f"row-{idx + 1}"
        values.append(float(value))
        ids.append(str(identifier))
    if len(values) < 2:
        raise EvalStatsError("outliers needs at least 2 numeric values")

    sorted_values = sorted(values)
    n = len(sorted_values)
    q1 = _percentile(sorted_values, 25)
    median = _percentile(sorted_values, 50)
    q3 = _percentile(sorted_values, 75)
    iqr = q3 - q1
    lower_fence = q1 - 1.5 * iqr
    upper_fence = q3 + 1.5 * iqr

    iqr_outliers = []
    for identifier, value in zip(ids, values):
        if value < lower_fence:
            iqr_outliers.append({"id": identifier, "value": round(value, 6), "side": "low"})
        elif value > upper_fence:
            iqr_outliers.append({"id": identifier, "value": round(value, 6), "side": "high"})

    count = min(max(1, math.ceil(n * pct / 100)), n // 2)
    ascending = sorted(range(n), key=lambda i: (values[i], i))
    descending = sorted(range(n), key=lambda i: (-values[i], i))
    return {
        "field": field,
        "n": n,
        "skipped": skipped,
        "min": round(sorted_values[0], 6),
        "q1": round(q1, 6),
        "median": round(median, 6),
        "q3": round(q3, 6),
        "max": round(sorted_values[-1], 6),
        "mean": round(sum(values) / n, 6),
        "iqr": round(iqr, 6),
        "lower_fence": round(lower_fence, 6),
        "upper_fence": round(upper_fence, 6),
        "iqr_outliers": iqr_outliers,
        "percentile_cut": {
            "pct": pct,
            "count_each_side": count,
            "lowest": [ids[i] for i in ascending[:count]],
            "highest": [ids[i] for i in descending[:count]],
        },
    }


# ---------------------------------------------------------------------------
# 9. Paired Before/After Comparison
# ---------------------------------------------------------------------------


def _coerce_pair(row: Any, idx: int) -> dict[str, Any]:
    if not isinstance(row, dict):
        raise EvalStatsError(f"pair index {idx} must be a JSON object")
    if "id" not in row:
        raise EvalStatsError(f"pair index {idx} needs an 'id'")
    if "before" not in row or "after" not in row:
        raise EvalStatsError(f"pair index {idx} needs 'before' and 'after' outcomes")
    return {
        "id": str(row["id"]),
        "before": to_binary(row["before"], "before"),
        "after": to_binary(row["after"], "after"),
        "hard": as_flag(row.get("hard"), "hard"),
    }


def load_pairs_from_records(data: Any) -> list[dict[str, Any]]:
    if isinstance(data, dict) and "pairs" in data:
        data = data["pairs"]
    if not isinstance(data, list) or not data:
        raise EvalStatsError("compare --input must be a non-empty list of {id, before, after} records")
    pairs = [_coerce_pair(row, idx) for idx, row in enumerate(data)]
    seen: set[str] = set()
    for pair in pairs:
        if pair["id"] in seen:
            raise EvalStatsError(f"duplicate pair id {pair['id']!r}")
        seen.add(pair["id"])
    return pairs


def _side_index(data: Any, side: str) -> dict[str, dict[str, Any]]:
    if isinstance(data, dict):
        for key in ("records", "examples", "pairs"):
            if key in data:
                data = data[key]
                break
    if not isinstance(data, list) or not data:
        raise EvalStatsError(f"--{side} must be a non-empty list of {{id, outcome}} records")
    index: dict[str, dict[str, Any]] = {}
    for idx, row in enumerate(data):
        if not isinstance(row, dict):
            raise EvalStatsError(f"--{side} record index {idx} must be a JSON object")
        if "id" not in row:
            raise EvalStatsError(f"--{side} record index {idx} needs an 'id'")
        if "outcome" not in row:
            raise EvalStatsError(f"--{side} record index {idx} needs an 'outcome'")
        key = str(row["id"])
        if key in index:
            raise EvalStatsError(f"duplicate id {key!r} in --{side}")
        index[key] = row
    return index


def load_pairs_from_sides(before_data: Any, after_data: Any) -> list[dict[str, Any]]:
    before = _side_index(before_data, "before")
    after = _side_index(after_data, "after")
    only_before = [key for key in before if key not in after]
    only_after = [key for key in after if key not in before]
    if only_before or only_after:
        # Name at most five unmatched ids in total, not five per side.
        named = [f"{key} (--before)" for key in only_before] + [f"{key} (--after)" for key in only_after]
        summary = ", ".join(named[:5])
        if len(named) > 5:
            summary += f", ... (+{len(named) - 5} more)"
        raise EvalStatsError("unmatched ids between --before and --after: " + summary)
    pairs = []
    for key, row in before.items():
        other = after[key]
        pairs.append({
            "id": key,
            "before": to_binary(row["outcome"], "before"),
            "after": to_binary(other["outcome"], "after"),
            "hard": as_flag(row.get("hard"), "hard") or as_flag(other.get("hard"), "hard"),
        })
    return pairs


def compare_paired(pairs: Any, bootstraps: int = 10000, seed: int = 42) -> dict[str, Any]:
    if bootstraps < 100:
        raise EvalStatsError("bootstraps must be >= 100")
    if not isinstance(pairs, list) or not pairs:
        raise EvalStatsError("compare needs a non-empty list of pairs")
    normalized = [_coerce_pair(pair, idx) for idx, pair in enumerate(pairs)]

    n = len(normalized)
    before_pass = sum(pair["before"] for pair in normalized)
    after_pass = sum(pair["after"] for pair in normalized)
    both_pass = sum(1 for pair in normalized if pair["before"] == 1 and pair["after"] == 1)
    both_fail = sum(1 for pair in normalized if pair["before"] == 0 and pair["after"] == 0)
    fixed = sum(1 for pair in normalized if pair["before"] == 0 and pair["after"] == 1)
    broken = sum(1 for pair in normalized if pair["before"] == 1 and pair["after"] == 0)
    delta = (fixed - broken) / n

    fixed_ids = [pair["id"] for pair in normalized if pair["before"] == 0 and pair["after"] == 1]
    broken_ids = [pair["id"] for pair in normalized if pair["before"] == 1 and pair["after"] == 0]
    hard_broken_ids = [
        pair["id"] for pair in normalized
        if pair["hard"] and pair["before"] == 1 and pair["after"] == 0
    ]

    m = fixed + broken
    if m == 0:
        sign_test_p = 1.0
    else:
        tail = sum(math.comb(m, i) for i in range(min(fixed, broken) + 1))
        sign_test_p = min(1.0, 2 * tail / 2 ** m)

    rng = random.Random(seed)
    cum = (fixed, fixed + broken, n)
    samples = []
    for _ in range(bootstraps):
        draw = rng.choices((0, 1, 2), cum_weights=cum, k=n)
        samples.append((draw.count(0) - draw.count(1)) / n)
    samples.sort()
    low = _percentile(samples, 2.5)
    high = _percentile(samples, 97.5)

    if hard_broken_ids:
        verdict = "hard-regression"
    elif low > 0:
        verdict = "improved"
    elif high < 0:
        verdict = "regressed"
    else:
        verdict = "inconclusive"

    return {
        "n": n,
        "before_pass": before_pass,
        "after_pass": after_pass,
        "before_rate": round(before_pass / n, 6),
        "after_rate": round(after_pass / n, 6),
        "delta": round(delta, 6),
        "both_pass": both_pass,
        "both_fail": both_fail,
        "fixed": fixed,
        "broken": broken,
        "fixed_ids": fixed_ids,
        "broken_ids": broken_ids,
        "hard_broken_ids": hard_broken_ids,
        "sign_test_p": round(sign_test_p, 6),
        "ci_95_delta": [round(low, 6), round(high, 6)],
        "bootstraps": bootstraps,
        "seed": seed,
        "verdict": verdict,
    }


# ---------------------------------------------------------------------------
# 10. Verdict Stability Across Reruns
# ---------------------------------------------------------------------------


def assess_stability(
    records: Any,
    k: int | None = None,
    min_pass_rate: float | None = None,
) -> dict[str, Any]:
    if isinstance(records, dict):
        for key in ("records", "items"):
            if key in records:
                records = records[key]
                break
    if not isinstance(records, list) or not records:
        raise EvalStatsError("stability input must be a non-empty list of records")

    parsed: list[dict[str, Any]] = []
    runs_per_item: int | None = None
    for idx, row in enumerate(records):
        if not isinstance(row, dict):
            raise EvalStatsError(f"record index {idx} must be a JSON object")
        if "id" not in row:
            raise EvalStatsError(f"record index {idx} needs an 'id'")
        outcomes = row.get("outcomes")
        if not isinstance(outcomes, list):
            raise EvalStatsError(f"record index {idx}: 'outcomes' must be a list of rerun results")
        if len(outcomes) < 2:
            raise EvalStatsError(f"record index {idx}: 'outcomes' needs at least 2 reruns")
        if runs_per_item is None:
            runs_per_item = len(outcomes)
        elif len(outcomes) != runs_per_item:
            raise EvalStatsError(
                f"record index {idx}: every record needs the same number of outcomes "
                f"({runs_per_item} expected, got {len(outcomes)})"
            )
        passes = sum(to_binary(value, "outcomes") for value in outcomes)
        parsed.append({
            "id": str(row["id"]),
            "passes": passes,
            "hard": as_flag(row.get("hard"), "hard"),
        })

    runs = runs_per_item if runs_per_item is not None else 0
    if k is None:
        k = runs // 2 + 1
    if not (1 <= k <= runs):
        raise EvalStatsError(f"k must satisfy 1 <= k <= {runs}, got {k}")
    if min_pass_rate is not None and not (0.0 <= min_pass_rate <= 1.0):
        raise EvalStatsError("min_pass_rate must be within 0..1")

    per_item = []
    unanimous_pass = 0
    unanimous_fail = 0
    flipping_ids: list[str] = []
    pass_count = 0
    hard_items = 0
    hard_violations: list[str] = []
    for item in parsed:
        passes = item["passes"]
        verdict = "pass" if passes >= k else "fail"
        unanimous = passes in (0, runs)
        if unanimous and passes == runs:
            unanimous_pass += 1
        elif unanimous and passes == 0:
            unanimous_fail += 1
        else:
            flipping_ids.append(item["id"])
        if verdict == "pass":
            pass_count += 1
        if item["hard"]:
            hard_items += 1
            if passes < runs:
                hard_violations.append(item["id"])
        per_item.append({
            "id": item["id"],
            "passes": passes,
            "runs": runs,
            "verdict": verdict,
            "unanimous": unanimous,
            "hard": item["hard"],
        })

    items = len(per_item)
    flipping = len(flipping_ids)
    pass_rate = pass_count / items
    if hard_violations:
        gate = "fail"
    elif min_pass_rate is not None and pass_rate < min_pass_rate:
        gate = "fail"
    else:
        gate = "pass"

    return {
        "items": items,
        "runs_per_item": runs,
        "k": k,
        "rule": f"{k}-of-{runs}",
        "unanimous_pass": unanimous_pass,
        "unanimous_fail": unanimous_fail,
        "flipping": flipping,
        "flip_rate": round(flipping / items, 6),
        "flipping_ids": flipping_ids,
        "pass_count": pass_count,
        "pass_rate": round(pass_rate, 6),
        "hard_items": hard_items,
        "hard_violations": hard_violations,
        "min_pass_rate": min_pass_rate,
        "gate": gate,
        "per_item": per_item,
    }


# ---------------------------------------------------------------------------
# 11. Brittleness: Median Perturbations to Failure
# ---------------------------------------------------------------------------


def brittleness_score(records: Any, budget: int | None = None) -> dict[str, Any]:
    if budget is not None:
        if isinstance(budget, bool) or not isinstance(budget, int) or budget < 1:
            raise EvalStatsError("--budget must be an integer of at least 1")
    if isinstance(records, dict):
        for key in ("records", "traces"):
            if key in records:
                records = records[key]
                break
    if not isinstance(records, list) or not records:
        raise EvalStatsError("brittleness input must be a non-empty list of trace records")

    ordered: list[tuple[int, bool]] = []
    distribution: Counter[int] = Counter()
    broke = 0
    broke_at_first = 0
    for idx, row in enumerate(records):
        if not isinstance(row, dict):
            raise EvalStatsError(f"trace index {idx} must be a JSON object")
        if "perturbations_to_failure" not in row:
            raise EvalStatsError(
                f"trace index {idx} needs 'perturbations_to_failure' (integer >= 1, or null when it survived)"
            )
        score = row["perturbations_to_failure"]
        if score is None:
            applied = row.get("perturbations_applied")
            if applied is None:
                if budget is None:
                    raise EvalStatsError(
                        f"trace index {idx} survived every perturbation but has no budget; "
                        "set 'perturbations_applied' or pass --budget"
                    )
                applied = budget
            if isinstance(applied, bool) or not isinstance(applied, int) or applied < 1:
                raise EvalStatsError(f"trace index {idx}: 'perturbations_applied' must be an integer >= 1")
            ordered.append((applied + 1, True))
            continue
        if isinstance(score, bool) or not isinstance(score, int) or score < 1:
            raise EvalStatsError(
                f"trace index {idx}: 'perturbations_to_failure' must be an integer >= 1 or null"
            )
        ordered.append((score, False))
        distribution[score] += 1
        broke += 1
        if score == 1:
            broke_at_first += 1

    ordered.sort(key=lambda item: (item[0], item[1]))
    traces = len(ordered)
    middle = [ordered[traces // 2]] if traces % 2 == 1 else ordered[traces // 2 - 1:traces // 2 + 1]
    median = sum(value for value, _ in middle) / len(middle)
    return {
        "traces": traces,
        "broke": broke,
        "survived": traces - broke,
        "survival_share": round((traces - broke) / traces, 6),
        "broke_at_first": broke_at_first,
        "median_brittleness": round(median, 6),
        "median_is_lower_bound": any(censored for _, censored in middle),
        "distribution": {str(score): distribution[score] for score in sorted(distribution)},
    }


# ---------------------------------------------------------------------------
# 12. Blended Human-Review Sample
# ---------------------------------------------------------------------------


def parse_blend(text: str) -> tuple[int, int, int]:
    """Parse a failure/uncertain/random percentage blend such as '50/30/20'."""
    parts = str(text).split("/")
    if len(parts) != 3:
        raise EvalStatsError("--blend must be failure/uncertain/random percentages, for example 50/30/20")
    try:
        values = tuple(int(part) for part in parts)
    except ValueError as exc:
        raise EvalStatsError("--blend must be three integers separated by '/'") from exc
    return values  # type: ignore[return-value]


def _validate_blend(blend: Any) -> tuple[int, int, int]:
    if not isinstance(blend, (list, tuple)) or len(blend) != 3:
        raise EvalStatsError("blend must be three non-negative integers that sum to 100")
    values = []
    for value in blend:
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise EvalStatsError("blend must be three non-negative integers that sum to 100")
        values.append(value)
    if sum(values) != 100:
        raise EvalStatsError("blend values must sum to 100")
    if values[2] == 0:
        raise EvalStatsError("random slice must not be dropped: the random share in the blend must be above 0")
    return (values[0], values[1], values[2])


def blended_sample(
    records: Any,
    size: int,
    blend: tuple[int, int, int] = (50, 30, 20),
    seed: int = 42,
    id_field: str | None = None,
    failure_field: str = "failure",
    uncertain_field: str = "uncertain",
    passed_field: str = "all_checks_passed",
    auto_blend: bool = False,
) -> dict[str, Any]:
    if isinstance(size, bool) or not isinstance(size, int) or size < 1:
        raise EvalStatsError("size must be an integer of at least 1")
    requested_blend = _validate_blend(blend)
    if isinstance(records, dict):
        for key in ("records", "traces"):
            if key in records:
                records = records[key]
                break
    if not isinstance(records, list) or not records:
        raise EvalStatsError("sample input must be a non-empty list of traces")

    population: list[dict[str, Any]] = []
    seen: set[str] = set()
    for idx, row in enumerate(records):
        if not isinstance(row, dict):
            raise EvalStatsError(f"record index {idx} must be a JSON object")
        identifier = None
        if id_field is not None:
            identifier = row.get(id_field)
        if identifier is None:
            identifier = row.get("trace_id", row.get("id"))
        if identifier is None:
            identifier = f"row-{idx + 1}"
        identifier = str(identifier)
        if identifier in seen:
            raise EvalStatsError(f"duplicate trace id {identifier!r}")
        seen.add(identifier)
        passed_present = passed_field in row and row[passed_field] is not None
        population.append({
            "id": identifier,
            "failure": as_flag(row.get(failure_field), failure_field),
            "uncertain": as_flag(row.get(uncertain_field), uncertain_field),
            "passed_present": passed_present,
            "passed": as_flag(row.get(passed_field), passed_field) if passed_present else False,
        })

    n = len(population)
    failure_count = sum(1 for item in population if item["failure"])
    uncertain_count = sum(1 for item in population if item["uncertain"])
    passed_present_any = any(item["passed_present"] for item in population)
    passed_count = sum(1 for item in population if item["passed"])
    failure_share = failure_count / n

    blend_used = requested_blend
    blend_reason = "as requested"
    if auto_blend:
        if failure_share < 0.05:
            blend_used = (30, 35, 35)
            blend_reason = "auto: failure share below 5%"
        elif failure_share > 0.20:
            blend_used = (65, 20, 15)
            blend_reason = "auto: failure share above 20%"

    warnings: list[str] = []
    size_requested = size
    if size > n:
        warnings.append(f"size {size_requested} exceeds population {n}; sampling the whole population")
        size = n

    n_failure = size * blend_used[0] // 100
    n_uncertain = size * blend_used[1] // 100
    n_random = size - n_failure - n_uncertain

    rng = random.Random(seed)
    all_ids = [item["id"] for item in population]
    failure_ids = [item["id"] for item in population if item["failure"]]
    uncertain_ids = [item["id"] for item in population if item["uncertain"]]
    by_id = {item["id"]: item for item in population}

    selected: list[dict[str, str]] = []
    selected_ids: set[str] = set()

    def _take(stratum: str, candidates: list[str], target: int) -> int:
        available = [candidate for candidate in candidates if candidate not in selected_ids]
        picked = rng.sample(available, min(target, len(available))) if target > 0 else []
        for identifier in picked:
            selected.append({"id": identifier, "stratum": stratum})
            selected_ids.add(identifier)
        return len(picked)

    random_taken = _take("random", all_ids, n_random)
    failure_taken = _take("failure", failure_ids, n_failure)
    failure_shortfall = max(0, n_failure - failure_taken)
    if failure_shortfall:
        warnings.append(
            f"failure stratum provided {failure_taken} of {n_failure} requested; "
            f"shortfall {failure_shortfall} moved to the uncertain slice"
        )
    uncertain_demand = n_uncertain + failure_shortfall
    uncertain_taken = _take("uncertain", uncertain_ids, uncertain_demand)
    uncertain_shortfall = max(0, uncertain_demand - uncertain_taken)
    if uncertain_shortfall:
        warnings.append(
            f"uncertain stratum short of its target by {uncertain_shortfall}; "
            "the remainder is backfilled from the random pool"
        )
    backfill_taken = _take("random_backfill", all_ids, uncertain_shortfall)

    random_passed_all_checks: int | None = None
    if passed_present_any:
        random_ids = [entry["id"] for entry in selected if entry["stratum"] == "random"]
        random_passed_all_checks = sum(1 for identifier in random_ids if by_id[identifier]["passed"])
        if passed_count > 0 and random_passed_all_checks == 0:
            warnings.append("random slice contains no trace that passed every automated check")

    return {
        "population": {
            "n": n,
            "failure_share": round(failure_share, 6),
            "uncertain_share": round(uncertain_count / n, 6),
            "passed_all_checks_share": round(passed_count / n, 6) if passed_present_any else None,
        },
        "size_requested": size_requested,
        "size": size,
        "blend_used": list(blend_used),
        "blend_reason": blend_reason,
        "targets": {"failure": n_failure, "uncertain": n_uncertain, "random": n_random},
        "counts": {
            "random": random_taken,
            "failure": failure_taken,
            "uncertain": uncertain_taken,
            "random_backfill": backfill_taken,
        },
        "shortfalls": {"failure": failure_shortfall, "uncertain": uncertain_shortfall},
        "random_passed_all_checks": random_passed_all_checks,
        "selected": selected,
        "seed": seed,
        "warnings": warnings,
        "note": "Estimate overall quality from the 'random' stratum only; the other strata are deliberately biased.",
    }


# ---------------------------------------------------------------------------
# 13. Uncertainty Toolkit — Cluster Bootstrap, Composite Bootstrap and
#     Continuous Paired Comparison (Wave 45, doc 22 §1.2)
# ---------------------------------------------------------------------------


_MASK32 = 0xFFFFFFFF
_LOW_SAMPLE_N = 30


def _mulberry32(seed: int) -> Any:
    """Deterministic 32-bit PRNG matching the TypeScript ``mulberry32``.

    Both libraries consume the identical stream at a fixed seed so resampled
    intervals agree between the Python and TypeScript toolkits.
    """
    state = int(seed) & _MASK32

    def _next() -> float:
        nonlocal state
        state = (state + 0x6D2B79F5) & _MASK32
        t = state
        t = ((t ^ (t >> 15)) * (t | 1)) & _MASK32
        mixed = ((t ^ (t >> 7)) * (t | 61)) & _MASK32
        t = (t ^ ((t + mixed) & _MASK32)) & _MASK32
        return ((t ^ (t >> 14)) & _MASK32) / 4294967296.0

    return _next


def _naive_sum(values: list[float]) -> float:
    """Left-to-right float sum (matches TypeScript accumulation exactly)."""
    total = 0.0
    for value in values:
        total += value
    return total


def _round6(value: float) -> float:
    rounded = round(value, 6)
    return 0.0 if rounded == 0 else rounded


def _quantile_sorted(sorted_values: list[float], q: float) -> float:
    """Linear-interpolated quantile of an ascending-sorted sample."""
    if not sorted_values:
        raise EvalStatsError("cannot compute quantile of an empty sample")
    if len(sorted_values) == 1:
        return sorted_values[0]
    position = q * (len(sorted_values) - 1)
    lower = math.floor(position)
    upper = math.ceil(position)
    if lower == upper:
        return sorted_values[lower]
    weight = position - lower
    return sorted_values[lower] * (1.0 - weight) + sorted_values[upper] * weight


def _coerce_number(value: Any, label: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise EvalStatsError(f"{label} must be numeric, got {value!r}")
    number = float(value)
    if not math.isfinite(number):
        raise EvalStatsError(f"{label} must be finite, got {value!r}")
    return number


def _validate_bootstrap_args(seed: Any, resamples: Any) -> None:
    if isinstance(seed, bool) or not isinstance(seed, int):
        raise EvalStatsError("seed must be an integer")
    if isinstance(resamples, bool) or not isinstance(resamples, int) or resamples < 1:
        raise EvalStatsError("resamples must be an integer of at least 1")


def _validate_alpha(alpha: Any) -> float:
    if isinstance(alpha, bool) or not isinstance(alpha, (int, float)):
        raise EvalStatsError("alpha must be a number in (0, 1)")
    value = float(alpha)
    if not math.isfinite(value) or not (0.0 < value < 1.0):
        raise EvalStatsError("alpha must be in (0, 1)")
    return value


def wilson_ci95(k: int, n: int) -> list[float]:
    """Exact 95% Wilson score interval for k positives in n observations."""
    return _wilson(k, n)


def mean_bootstrap_ci(
    values: Any,
    *,
    seed: int = 42,
    resamples: int = 2000,
    alpha: float = 0.05,
) -> dict[str, Any]:
    """Seeded percentile bootstrap 95% CI for the mean of continuous values."""
    _validate_bootstrap_args(seed, resamples)
    alpha = _validate_alpha(alpha)
    if not isinstance(values, (list, tuple)) or not values:
        raise EvalStatsError("mean bootstrap needs at least one numeric value")
    nums = [_coerce_number(value, f"values[{idx}]") for idx, value in enumerate(values)]
    n = len(nums)
    mean = _naive_sum(nums) / n

    rng = _mulberry32(seed)
    samples: list[float] = []
    for _ in range(resamples):
        total = 0.0
        for _i in range(n):
            idx = min(n - 1, int(rng() * n))
            total += nums[idx]
        samples.append(total / n)
    samples.sort()
    low = _quantile_sorted(samples, alpha / 2.0)
    high = _quantile_sorted(samples, 1.0 - alpha / 2.0)
    return {
        "n": n,
        "mean": _round6(mean),
        "ci_95": [_round6(low), _round6(high)],
        "seed": seed,
        "resamples": resamples,
        "low_sample_warning": n < _LOW_SAMPLE_N,
    }


def _normalize_cluster_items(items: Any) -> tuple[dict[str, list[float]], int]:
    if isinstance(items, dict):
        if isinstance(items.get("items"), (list, tuple)):
            items = items["items"]
        elif isinstance(items.get("records"), (list, tuple)):
            items = items["records"]
    if not isinstance(items, (list, tuple)):
        raise EvalStatsError(
            "cluster items must be a list of (cluster, value) pairs or {cluster, value} objects"
        )
    clusters: dict[str, list[float]] = {}
    n = 0
    for idx, item in enumerate(items):
        if isinstance(item, (list, tuple)) and len(item) == 2:
            cluster, raw_value = item[0], item[1]
        elif isinstance(item, dict) and "cluster" in item and "value" in item:
            cluster, raw_value = item["cluster"], item["value"]
        else:
            raise EvalStatsError(
                f"cluster item {idx} must be a (cluster, value) pair or {{'cluster', 'value'}} object"
            )
        if cluster is None:
            raise EvalStatsError(f"cluster item {idx} needs a non-null 'cluster'")
        key = str(cluster)
        value = _coerce_number(raw_value, f"cluster item {idx} value")
        clusters.setdefault(key, []).append(value)
        n += 1
    if n == 0:
        raise EvalStatsError("cluster bootstrap needs at least one item")
    return clusters, n


def cluster_bootstrap_ci(
    items: Any,
    *,
    seed: int = 42,
    resamples: int = 2000,
    alpha: float = 0.05,
) -> dict[str, Any]:
    """Cluster-aware bootstrap 95% CI for correlated per-item scores.

    Whole clusters (for example LoCoMo conversations) are resampled with
    replacement instead of individual items, so correlated conversations widen
    the interval honestly rather than pretending every item is independent.
    """
    _validate_bootstrap_args(seed, resamples)
    alpha = _validate_alpha(alpha)
    clusters, n = _normalize_cluster_items(items)
    names = sorted(clusters)
    groups = [clusters[name] for name in names]
    n_clusters = len(groups)
    mean = _naive_sum([value for group in groups for value in group]) / n

    rng = _mulberry32(seed)
    samples: list[float] = []
    for _ in range(resamples):
        draw_total = 0.0
        draw_count = 0
        for _c in range(n_clusters):
            idx = min(n_clusters - 1, int(rng() * n_clusters))
            for value in groups[idx]:
                draw_total += value
                draw_count += 1
        samples.append(draw_total / draw_count)
    samples.sort()
    low = _quantile_sorted(samples, alpha / 2.0)
    high = _quantile_sorted(samples, 1.0 - alpha / 2.0)
    return {
        "n": n,
        "n_clusters": n_clusters,
        "mean": _round6(mean),
        "ci_95": [_round6(low), _round6(high)],
        "seed": seed,
        "resamples": resamples,
        "low_sample_warning": n < _LOW_SAMPLE_N,
    }


def composite_bootstrap_ci(
    suites: Any,
    *,
    seed: int = 42,
    resamples: int = 2000,
    alpha: float = 0.05,
) -> dict[str, Any]:
    """Suite-weighted composite bootstrap 95% CI preserving registered weights.

    Each suite is resampled independently within itself, then combined with the
    registered suite weights (normalised over their positive sum). Per-suite
    means and intervals are returned alongside the composite so no suite is
    hidden inside a single headline number.
    """
    _validate_bootstrap_args(seed, resamples)
    alpha = _validate_alpha(alpha)
    if isinstance(suites, dict) and "suites" in suites and isinstance(suites["suites"], dict):
        suites = suites["suites"]
    if not isinstance(suites, dict) or not suites:
        raise EvalStatsError(
            "composite bootstrap needs a non-empty mapping of suite -> {weight, scores}"
        )
    raw_by_name: dict[str, Any] = {}
    for raw_name, entry in suites.items():
        name = str(raw_name)
        if name in raw_by_name:
            raise EvalStatsError(f"duplicate suite name {name!r}")
        raw_by_name[name] = entry

    names = sorted(raw_by_name)
    parsed: list[tuple[str, float, list[float], list[float]]] = []
    total_weight = 0.0
    total_n = 0
    for name in names:
        entry = raw_by_name[name]
        if not isinstance(entry, dict) or "weight" not in entry or "scores" not in entry:
            raise EvalStatsError(f"suite {name!r} must be {{'weight', 'scores'}}")
        weight = _coerce_number(entry["weight"], f"suite {name!r} weight")
        if weight < 0:
            raise EvalStatsError(f"suite {name!r} weight must be >= 0")
        raw_scores = entry["scores"]
        if not isinstance(raw_scores, (list, tuple)) or not raw_scores:
            raise EvalStatsError(f"suite {name!r} needs a non-empty 'scores' list")
        scores = [
            _coerce_number(value, f"suite {name!r} score[{idx}]")
            for idx, value in enumerate(raw_scores)
        ]
        total_weight += weight
        total_n += len(scores)
        parsed.append((name, weight, scores, []))
    if total_weight <= 0.0:
        raise EvalStatsError("composite suite weights must sum to a value above 0")

    suite_means: dict[str, float] = {}
    composite_weighted = 0.0
    for name, weight, scores, _samples in parsed:
        point = _naive_sum(scores) / len(scores)
        suite_means[name] = point
        composite_weighted += weight * point
    composite = composite_weighted / total_weight

    rng = _mulberry32(seed)
    composite_samples: list[float] = []
    for _ in range(resamples):
        weighted_total = 0.0
        for name, weight, scores, suite_samples in parsed:
            k = len(scores)
            draw_total = 0.0
            for _i in range(k):
                idx = min(k - 1, int(rng() * k))
                draw_total += scores[idx]
            draw_mean = draw_total / k
            suite_samples.append(draw_mean)
            weighted_total += weight * draw_mean
        composite_samples.append(weighted_total / total_weight)

    per_suite: dict[str, Any] = {}
    any_low = False
    for name, weight, scores, suite_samples in parsed:
        k = len(scores)
        suite_samples.sort()
        low = _quantile_sorted(suite_samples, alpha / 2.0)
        high = _quantile_sorted(suite_samples, 1.0 - alpha / 2.0)
        low_flag = k < _LOW_SAMPLE_N
        any_low = any_low or low_flag
        per_suite[name] = {
            "weight": _round6(weight),
            "n": k,
            "mean": _round6(suite_means[name]),
            "ci_95": [_round6(low), _round6(high)],
            "low_sample_warning": low_flag,
        }

    composite_samples.sort()
    comp_low = _quantile_sorted(composite_samples, alpha / 2.0)
    comp_high = _quantile_sorted(composite_samples, 1.0 - alpha / 2.0)
    return {
        "composite": _round6(composite),
        "ci_95": [_round6(comp_low), _round6(comp_high)],
        "per_suite": per_suite,
        "n": total_n,
        "low_sample_warning": total_n < _LOW_SAMPLE_N or any_low,
        "seed": seed,
        "resamples": resamples,
    }


def exact_sign_test_p(wins: int, losses: int) -> float:
    """Exact two-sided binomial sign test p-value over discordant pairs."""
    for label, value in (("wins", wins), ("losses", losses)):
        if isinstance(value, bool) or not isinstance(value, int) or value < 0:
            raise EvalStatsError(f"{label} must be a non-negative integer")
    m = wins + losses
    if m == 0:
        return 1.0
    tail = sum(math.comb(m, i) for i in range(min(wins, losses) + 1))
    return min(1.0, (2 * tail) / (2 ** m))


def _normalize_score_map(data: Any, side: str) -> dict[str, float]:
    if not isinstance(data, dict):
        raise EvalStatsError(f"{side} must be a mapping of key -> numeric score")
    normalized: dict[str, float] = {}
    for raw_key, raw_value in data.items():
        key = str(raw_key)
        if key in normalized:
            raise EvalStatsError(f"duplicate {side} key {key!r}")
        normalized[key] = _coerce_number(raw_value, f"{side}[{key!r}]")
    return normalized


def paired_continuous_compare(
    before_map: Any,
    after_map: Any,
    *,
    seed: int = 42,
    resamples: int = 2000,
    tie_eps: float = 1e-6,
) -> dict[str, Any]:
    """Paired comparison of continuous per-query scores over identical keys.

    Key sets MUST match exactly; a mismatch fails loudly instead of silently
    dropping queries. Reports exact wins/losses/ties (with ``tie_eps``), an
    exact two-sided sign test over discordant pairs, a seeded paired bootstrap
    95% CI for the mean delta, a low-sample warning when ``n < 30`` and an
    honest verdict. An inconclusive CI never claims equivalence.
    """
    _validate_bootstrap_args(seed, resamples)
    if isinstance(tie_eps, bool) or not isinstance(tie_eps, (int, float)):
        raise EvalStatsError("tie_eps must be a finite non-negative number")
    tie_eps_value = float(tie_eps)
    if not math.isfinite(tie_eps_value) or tie_eps_value < 0:
        raise EvalStatsError("tie_eps must be a finite non-negative number")

    before = _normalize_score_map(before_map, "before")
    after = _normalize_score_map(after_map, "after")
    before_keys = set(before)
    after_keys = set(after)
    only_before = sorted(before_keys - after_keys)
    only_after = sorted(after_keys - before_keys)
    if only_before or only_after:
        named = [f"{key} (before)" for key in only_before] + [f"{key} (after)" for key in only_after]
        summary = ", ".join(named[:5])
        if len(named) > 5:
            summary += f", ... (+{len(named) - 5} more)"
        raise EvalStatsError("mismatched query sets between before and after: " + summary)

    keys = sorted(before_keys)
    n = len(keys)
    before_total = 0.0
    after_total = 0.0
    delta_total = 0.0
    wins = 0
    losses = 0
    ties = 0
    deltas: list[float] = []
    for key in keys:
        before_value = before[key]
        after_value = after[key]
        delta = after_value - before_value
        before_total += before_value
        after_total += after_value
        delta_total += delta
        deltas.append(delta)
        if delta > tie_eps_value:
            wins += 1
        elif delta < -tie_eps_value:
            losses += 1
        else:
            ties += 1

    before_mean = before_total / n if n else 0.0
    after_mean = after_total / n if n else 0.0
    mean_delta = delta_total / n if n else 0.0
    sign_test_p = exact_sign_test_p(wins, losses)

    if n > 0:
        rng = _mulberry32(seed)
        samples: list[float] = []
        for _ in range(resamples):
            total = 0.0
            for _i in range(n):
                idx = min(n - 1, int(rng() * n))
                total += deltas[idx]
            samples.append(total / n)
        samples.sort()
        low = _quantile_sorted(samples, 0.025)
        high = _quantile_sorted(samples, 0.975)
    else:
        low = 0.0
        high = 0.0

    if low > 0.0:
        verdict = "improved"
    elif high < 0.0:
        verdict = "regressed"
    else:
        verdict = "inconclusive"

    return {
        "n": n,
        "before_mean": _round6(before_mean),
        "after_mean": _round6(after_mean),
        "mean_delta": _round6(mean_delta),
        "wins": wins,
        "losses": losses,
        "ties": ties,
        "sign_test_p": _round6(sign_test_p),
        "ci_95_delta": [_round6(low), _round6(high)],
        "low_sample_warning": n < _LOW_SAMPLE_N,
        "verdict": verdict,
        "seed": seed,
        "resamples": resamples,
    }
