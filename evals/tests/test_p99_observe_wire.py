"""Full frozen-corpus wire observation controls for the Python adapter.

Calls only public Python SDK APIs through the family observer, checks every
row's normalized shape and expected fields, records explicit diagnostic
mismatches for later product waves, and marks missing receipt support as
unsupported rather than reimplementing it.
"""

from __future__ import annotations

import sys
import unittest
from collections import Counter
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
SDK_PYTHON = ROOT / "packages" / "sdk-python"
if str(SDK_PYTHON) not in sys.path:
    sys.path.insert(0, str(SDK_PYTHON))

from evals.lib.p99_observe_wire import (  # noqa: E402
    observe_wire_case,
    validate_wire_observation,
)
from evals.lib.p99_wire import load_wire_cases  # noqa: E402

CORPUS = ROOT / "evals" / "conformance" / "fixtures" / "p99-wire.json"
KNOWN_DIAGNOSTICS = frozenset(
    {
        "answer-float-one",
        "answer-float-composition-zero",
        "answer-empty-support",
    }
)


def assert_expected_shape(case: dict[str, Any]) -> None:
    if not isinstance(case.get("id"), str) or not case["id"].strip():
        raise ValueError("wire case id must be non-empty")
    expected = case.get("expected")
    if not isinstance(expected, dict):
        raise ValueError(f"wire case {case.get('id')} expected must be an object")
    if type(expected.get("ok")) is not bool:
        raise ValueError(f"wire case {case['id']} expected.ok must be boolean")
    if "code" in expected and (
        not isinstance(expected["code"], str) or not expected["code"].strip()
    ):
        raise ValueError(f"wire case {case['id']} expected.code must be non-empty string")
    if "rendered" in expected and not isinstance(expected["rendered"], str):
        raise ValueError(f"wire case {case['id']} expected.rendered must be string")
    if not isinstance(case.get("wire"), str):
        raise ValueError(f"wire case {case['id']} wire must be string")


def compare_observation(case: dict[str, Any], observation: dict[str, Any]) -> list[str]:
    mismatches: list[str] = []
    expected = case["expected"]
    if observation["ok"] is not expected["ok"]:
        mismatches.append(f"ok expected {expected['ok']}, observed {observation['ok']}")
    if "code" in expected and observation.get("code") != expected["code"]:
        mismatches.append(
            f"code expected {expected['code']}, observed {observation.get('code')}"
        )
    if "rendered" in expected and observation.get("rendered") != expected["rendered"]:
        mismatches.append("rendered expected text differs")
    return mismatches


class P99ObserveWireTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cases = load_wire_cases(CORPUS.read_text(encoding="utf-8"))
        cls.by_id = {case["id"]: case for case in cls.cases}

    def _case(self, case_id: str) -> dict[str, Any]:
        case = self.by_id.get(case_id)
        if case is None:
            raise AssertionError(f"missing wire case {case_id}")
        return case

    def test_observes_all_84_frozen_cases_with_diagnostics_and_unsupported_flags(self) -> None:
        self.assertEqual(len(self.cases), 84)
        counts: Counter[str] = Counter()
        seen_ids: set[str] = set()
        matched: list[str] = []
        diagnostics: list[tuple[str, str, list[str]]] = []
        unsupported: list[str] = []
        for case in self.cases:
            assert_expected_shape(case)
            self.assertNotIn(case["id"], seen_ids)
            seen_ids.add(case["id"])
            counts[case["family"]] += 1
            observation = validate_wire_observation(observe_wire_case(case))
            if observation.get("unsupported") is True:
                self.assertEqual(case["family"], "restrictions")
                self.assertNotIn("code", observation)
                self.assertNotIn("rendered", observation)
                unsupported.append(case["id"])
                continue
            self.assertIsNot(observation.get("unsupported"), True)
            mismatches = compare_observation(case, observation)
            if not mismatches:
                matched.append(case["id"])
            else:
                diagnostics.append((case["id"], case["family"], mismatches))
                print(
                    f"p99 observe-wire diagnostic PY {case['id']} ({case['family']}): "
                    + "; ".join(mismatches)
                )
        self.assertEqual(seen_ids, set(self.by_id))
        self.assertEqual(dict(counts), {"answer": 26, "fence": 15, "resolution": 19, "restrictions": 24})
        self.assertEqual(unsupported, [])
        self.assertEqual(len(matched) + len(diagnostics), 84)
        for row in diagnostics:
            self.assertIn(row[0], KNOWN_DIAGNOSTICS)
        for case in self.cases:
            if case["family"] in ("resolution", "restrictions"):
                self.assertIn(case["id"], matched)

    def test_observer_ignores_case_ids_and_expected_metadata(self) -> None:
        for case in self.cases:
            original = observe_wire_case(case)
            tampered = {
                "id": "renamed-" + case["id"],
                "family": case["family"],
                "wire": case["wire"],
                "expected": {"ok": not case["expected"]["ok"], "code": "tampered", "rendered": "tampered"},
            }
            self.assertEqual(observe_wire_case(tampered), original)

    def test_discriminating_family_controls_observe_expected_public_outcomes(self) -> None:
        self.assertEqual(observe_wire_case(self._case("answer-one")), {"ok": True})
        self.assertEqual(
            observe_wire_case(self._case("answer-four")),
            {"ok": False, "code": "calls_recall_invalid"},
        )
        escaped = self._case("fence-open-escape")
        self.assertEqual(
            observe_wire_case(escaped),
            {"ok": True, "rendered": escaped["expected"]["rendered"]},
        )
        self.assertEqual(
            observe_wire_case(self._case("resolution-quote-not-verbatim")),
            {"ok": False, "code": "citation_quote_not_verbatim"},
        )
        self.assertEqual(
            observe_wire_case(self._case("restrictions-omit-one-field-receipt")),
            {"ok": False, "code": "recall.unsupported"},
        )
        self.assertEqual(
            observe_wire_case(self._case("resolution-clock-pinned-request")),
            {"ok": False, "code": "clock_pinned"},
        )

    def test_rejects_ill_formed_observations_cases_and_changed_comparisons(self) -> None:
        malformed = [
            None,
            [],
            {},
            {"ok": "true"},
            {"ok": 1},
            {"ok": True, "code": ""},
            {"ok": True, "code": 3},
            {"ok": True, "rendered": 7},
            {"ok": False, "unsupported": "yes"},
            {"ok": True, "extra": "field"},
        ]
        for value in malformed:
            with self.assertRaises(ValueError):
                validate_wire_observation(value)
        with self.assertRaises(ValueError):
            observe_wire_case(None)
        with self.assertRaises(ValueError):
            observe_wire_case({"family": "unknown", "wire": "{}"})
        with self.assertRaises(ValueError):
            observe_wire_case({"family": "answer", "wire": "{"})
        with self.assertRaises(ValueError):
            observe_wire_case({"family": "answer", "wire": {}})

        answer_one = self._case("answer-one")
        self.assertEqual(compare_observation(answer_one, {"ok": True}), [])
        self.assertIn(
            "ok", " ".join(compare_observation(answer_one, {"ok": False, "code": "x"}))
        )
        answer_four = self._case("answer-four")
        self.assertIn(
            "code",
            " ".join(
                compare_observation(
                    answer_four, {"ok": False, "code": "calls_composition_invalid"}
                )
            ),
        )
        fence = self._case("fence-open-escape")
        self.assertIn(
            "rendered",
            " ".join(compare_observation(fence, {"ok": True, "rendered": "changed"})),
        )


if __name__ == "__main__":
    unittest.main()
