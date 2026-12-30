"""Wave 111 p111-29 negative controls: Python quantity parser conflicts.

The TS quantity parser normalizes declared units to exact rational intervals
with inclusive/exclusive boundaries and positive/negative polarity.  These
negative controls prove that the Python port catches every incompatible pair
as ``contested`` rather than silently reporting ``gap`` or ``equivalent``:

1. disjoint inequalities: "at least 6 hours" vs "no more than 240 minutes";
2. disjoint ranges: "between 1 hour and 2 hours" vs "between 3 hours and 4 hours";
3. strict boundary incompatibility: "> 4 hours" vs "<= 240 minutes";
4. inverted polarity: "must not exceed 4 hours" vs "at least 5 hours" and
   "never 4 hours" vs "4 hours".

Matched recovery controls prove that equivalent durations, matching bounds,
compatible range bounds, inclusive boundary overlap and matching negative
polarity are not falsely contested.
"""

from __future__ import annotations

import importlib
import sys
import unittest
from collections.abc import Mapping
from pathlib import Path

SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

import cortex_memory  # noqa: E402,F401


COUNTEREXAMPLE_GROUPS = {
    "disjoint_inequalities": [
        ("at least 6 hours", "no more than 240 minutes"),
    ],
    "disjoint_ranges": [
        ("between 1 hour and 2 hours", "between 3 hours and 4 hours"),
    ],
    "strict_boundary_incompatibility": [
        ("> 4 hours", "<= 240 minutes"),
    ],
    "inverted_polarity": [
        ("must not exceed 4 hours", "at least 5 hours"),
        ("never 4 hours", "4 hours"),
    ],
}

RECOVERY_CONTROLS = [
    ("equivalent_duration", "4 hours", "240 minutes", {"equivalent"}),
    ("equivalent_lower_bound", "at least 5 hours", "at least 300 minutes", {"equivalent"}),
    ("equivalent_strict_lower_bound", "> 4 hours", "> 240 minutes", {"equivalent"}),
    ("equivalent_range", "1-2 hours", "60-120 minutes", {"equivalent"}),
    ("equivalent_negative_polarity", "never 4 hours", "never 240 minutes", {"equivalent"}),
    (
        "compatible_range_vs_between",
        "between 1 hour and 2 hours",
        "60-120 minutes",
        {"equivalent", "compatible"},
    ),
    ("compatible_inclusive_boundary", ">= 4 hours", "<= 240 minutes", {"compatible"}),
]

_MODULE_CANDIDATES = (
    "cortex_memory.quantity_conflict",
    "cortex_memory.quantity",
    "cortex_memory.quantity_parser",
    "cortex_memory.answer_session",
    "cortex_memory",
)
_DIRECT_NAMES = ("quantity_conflict", "detect_quantity_conflict", "quantityConflict")
_COMPARE_NAMES = ("compare_quantity_claims", "_compare_quantity_claims", "compareQuantityClaims")
_BUILD_NAMES = ("build_quantity_claim", "_build_quantity_claim", "buildQuantityClaim")


def _first_callable(module, names):
    for name in names:
        fn = getattr(module, name, None)
        if callable(fn):
            return fn
    return None


def _resolve_relation_api():
    modules = []
    seen = set()
    for name in _MODULE_CANDIDATES:
        try:
            module = importlib.import_module(name)
        except ImportError:
            continue
        if id(module) not in seen:
            seen.add(id(module))
            modules.append(module)
    for module in modules:
        direct = _first_callable(module, _DIRECT_NAMES)
        if direct is not None:
            def call_direct(left, right, fn=direct):
                return fn(left, right)
            return call_direct
    for module in modules:
        compare = _first_callable(module, _COMPARE_NAMES)
        build = _first_callable(module, _BUILD_NAMES)
        if compare is not None and build is not None:
            def call_claims(left, right, cmp=compare, bld=build):
                return cmp(bld(left), bld(right))
            return call_claims
    return None


def _normalize_relation(value):
    if hasattr(value, "value") and isinstance(getattr(value, "value"), str):
        value = value.value
    if isinstance(value, Mapping):
        for key in ("relation", "status", "outcome", "verdict"):
            if key in value:
                return _normalize_relation(value[key])
    return str(value).strip().lower()


class QuantityParserNegativeTest(unittest.TestCase):
    def setUp(self):
        self.api = _resolve_relation_api()
        if self.api is None:
            self.skipTest(
                "quantity conflict API missing from cortex_memory (interface evidence only)"
            )

    def _assert_group_contested(self, group):
        for left, right in COUNTEREXAMPLE_GROUPS[group]:
            for direction, (first, second) in (
                ("forward", (left, right)),
                ("reverse", (right, left)),
            ):
                with self.subTest(group=group, direction=direction, left=first, right=second):
                    relation = _normalize_relation(self.api(first, second))
                    self.assertEqual(
                        relation,
                        "contested",
                        f"{group}: {first!r} vs {second!r} must be contested, got {relation!r}",
                    )

    def test_disjoint_inequalities_are_contested(self):
        self._assert_group_contested("disjoint_inequalities")

    def test_disjoint_ranges_are_contested(self):
        self._assert_group_contested("disjoint_ranges")

    def test_strict_boundary_incompatibility_is_contested(self):
        self._assert_group_contested("strict_boundary_incompatibility")

    def test_inverted_polarity_is_contested(self):
        self._assert_group_contested("inverted_polarity")

    def test_matched_recovery_controls_are_not_contested(self):
        for label, left, right, allowed in RECOVERY_CONTROLS:
            with self.subTest(control=label, left=left, right=right):
                relation = _normalize_relation(self.api(left, right))
                self.assertNotEqual(
                    relation,
                    "contested",
                    f"{label}: {left!r} vs {right!r} must not be contested",
                )
                self.assertIn(
                    relation,
                    allowed,
                    f"{label}: expected one of {sorted(allowed)}, got {relation!r}",
                )


if __name__ == "__main__":
    unittest.main()
