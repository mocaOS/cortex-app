"""p99 wire-case loader negative controls (stdlib unittest only).

Independent consumer of ``load_wire_cases`` and the public Python answer
validator. A matched valid corpus is accepted while raw wire bytes and
expectations are preserved. Duplicate ids, invalid wire, absent expected.ok
and malformed envelopes raise, and a changed recall bound and an omitted
restriction receipt are checked against matched controls.
"""

from __future__ import annotations

import json
from pathlib import Path
import sys
import unittest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
SDK_PYTHON = ROOT / "packages" / "sdk-python"
if str(SDK_PYTHON) not in sys.path:
    sys.path.insert(0, str(SDK_PYTHON))

from cortex_memory import validate_cortex_answer  # noqa: E402
from evals.lib.p99_wire import load_wire_cases  # noqa: E402


def answer_wire(recall: str) -> str:
    return (
        '{"schema":"cortex/answer@1","instruction":false,"outcome":"supported",'
        '"stop":"covered","claims":[{"text":"Atlas maintenance is Monday.","support":["s1"]}],'
        '"sources":[{"ref":"s1","scopeId":"scope:atlas","evidenceId":"ev-atlas",'
        '"revision":"rev-1","quote":"Atlas maintenance is Monday.",'
        '"locator":{"unit":"utf8_byte","start":0,"end":28},'
        '"validAt":1700000000000,"recordedAt":1700000001000}],'
        '"missing":[],"calls":{"recall":' + recall + ',"composition":0}}'
    )


EMPTY_SUPPORT_WIRE = (
    '{"schema":"cortex/answer@1","instruction":false,"outcome":"supported",'
    '"stop":"covered","claims":[],"sources":[],"missing":[],'
    '"calls":{"recall":1,"composition":0}}'
)
OMITTED_RECEIPT_WIRE = (
    '{"status":"ok","items":[],"request":{"labels":{"all":{"team":"ops"}}}}'
)
FULL_RECEIPT_WIRE = (
    '{"status":"ok","items":[],"recallRestrictions":'
    '{"schema":"cortex/recall-restrictions@1","fields":["labels"]}}'
)


def base_corpus() -> dict:
    cases = [
        {"id": "answer-one", "family": "answer", "wire": answer_wire("1"), "expected": {"ok": True}},
        {
            "id": "answer-float-one",
            "family": "answer",
            "wire": answer_wire("1.0"),
            "expected": {"ok": True},
        },
        {
            "id": "answer-empty-support",
            "family": "answer",
            "wire": EMPTY_SUPPORT_WIRE,
            "expected": {"ok": False, "code": "no_claims"},
        },
        {
            "id": "answer-four",
            "family": "answer",
            "wire": answer_wire("4"),
            "expected": {"ok": False, "code": "calls_recall_invalid"},
        },
        {
            "id": "restrictions-omitted-receipt",
            "family": "restrictions",
            "wire": OMITTED_RECEIPT_WIRE,
            "expected": {"ok": False, "code": "recall.unsupported"},
        },
        {
            "id": "restrictions-full-receipt",
            "family": "restrictions",
            "wire": FULL_RECEIPT_WIRE,
            "expected": {"ok": True},
        },
    ]
    for index in range(1, 17):
        suffix = f"{index:02d}"
        cases.append(
            {
                "id": f"answer-extra-{suffix}",
                "family": "answer",
                "wire": answer_wire("1"),
                "expected": {"ok": True},
            }
        )
    for index in range(1, 11):
        suffix = f"{index:02d}"
        cases.append(
            {
                "id": f"fence-extra-{suffix}",
                "family": "fence",
                "wire": json.dumps({"vector": f"fence-{suffix}"}),
                "expected": {"ok": True},
            }
        )
        cases.append(
            {
                "id": f"resolution-extra-{suffix}",
                "family": "resolution",
                "wire": json.dumps({"vector": f"resolution-{suffix}"}),
                "expected": {"ok": True},
            }
        )
    for index in range(1, 13):
        suffix = f"{index:02d}"
        cases.append(
            {
                "id": f"restrictions-extra-{suffix}",
                "family": "restrictions",
                "wire": json.dumps({"vector": f"restrictions-{suffix}"}),
                "expected": {"ok": True},
            }
        )
    return {"schema": "cortex/wire-cases@1", "cases": cases}


def corpus_text(corpus: dict) -> str:
    return json.dumps(corpus, ensure_ascii=False)


def clone_corpus() -> dict:
    return json.loads(corpus_text(base_corpus()))


def case_by_id(cases: list, case_id: str) -> dict:
    for entry in cases:
        if entry["id"] == case_id:
            return entry
    raise AssertionError(f"missing case {case_id}")


class P99WireLoaderNegativeTests(unittest.TestCase):
    def assert_rejected(self, text: str) -> None:
        with self.assertRaises(Exception):
            load_wire_cases(text)

    def test_matched_valid_corpus_loads_and_preserves_raw_wire_bytes(self) -> None:
        cases = load_wire_cases(corpus_text(base_corpus()))
        self.assertIsInstance(cases, list)
        self.assertEqual(len(cases), 54)
        ids = [entry["id"] for entry in cases]
        self.assertEqual(len(ids), len(set(ids)))
        for required in ("answer-one", "answer-float-one", "answer-empty-support", "answer-four"):
            self.assertIn(required, ids)
        self.assertEqual(case_by_id(cases, "answer-one")["wire"], answer_wire("1"))
        self.assertEqual(case_by_id(cases, "answer-float-one")["wire"], answer_wire("1.0"))
        self.assertEqual(case_by_id(cases, "answer-four")["wire"], answer_wire("4"))
        self.assertEqual(
            case_by_id(cases, "answer-four")["expected"],
            {"ok": False, "code": "calls_recall_invalid"},
        )
        self.assertIs(case_by_id(cases, "answer-empty-support")["expected"]["ok"], False)
        self.assertEqual(
            case_by_id(cases, "restrictions-omitted-receipt")["wire"], OMITTED_RECEIPT_WIRE
        )
        self.assertEqual(
            case_by_id(cases, "restrictions-omitted-receipt")["expected"],
            {"ok": False, "code": "recall.unsupported"},
        )
        self.assertEqual(
            case_by_id(cases, "restrictions-full-receipt")["expected"], {"ok": True}
        )

    def test_rejects_duplicate_case_id(self) -> None:
        corpus = clone_corpus()
        duplicate = case_by_id(corpus["cases"], "answer-four")
        corpus["cases"].append(dict(duplicate))
        self.assert_rejected(corpus_text(corpus))

    def test_rejects_invalid_wire_syntax_non_string_and_malformed_corpus_json(self) -> None:
        syntax = clone_corpus()
        syntax["cases"][0]["wire"] = "{"
        self.assert_rejected(corpus_text(syntax))
        non_string = clone_corpus()
        non_string["cases"][0]["wire"] = {"calls": 1}
        self.assert_rejected(corpus_text(non_string))
        self.assert_rejected("{")

    def test_rejects_absent_non_object_or_non_boolean_expected_ok(self) -> None:
        absent = clone_corpus()
        del absent["cases"][0]["expected"]["ok"]
        self.assert_rejected(corpus_text(absent))
        non_boolean = clone_corpus()
        non_boolean["cases"][0]["expected"]["ok"] = "false"
        self.assert_rejected(corpus_text(non_boolean))
        missing_expected = clone_corpus()
        del missing_expected["cases"][0]["expected"]
        self.assert_rejected(corpus_text(missing_expected))
        omitted = clone_corpus()
        case_by_id(omitted["cases"], "restrictions-omitted-receipt")["expected"] = {
            "code": "recall.unsupported"
        }
        self.assert_rejected(corpus_text(omitted))

    def test_rejects_wrong_schema_non_array_cases_and_unknown_family(self) -> None:
        wrong_schema = clone_corpus()
        wrong_schema["schema"] = "cortex/wire-cases@0"
        self.assert_rejected(corpus_text(wrong_schema))
        self.assert_rejected(json.dumps({"schema": "cortex/wire-cases@1", "cases": {}}))
        unknown_family = clone_corpus()
        unknown_family["cases"][0]["family"] = "other"
        self.assert_rejected(corpus_text(unknown_family))

    def test_catches_one_changed_bound_with_three_call_control(self) -> None:
        cases = load_wire_cases(corpus_text(base_corpus()))
        four = validate_cortex_answer(json.loads(case_by_id(cases, "answer-four")["wire"]))
        self.assertEqual(four["ok"], False)
        self.assertIn("calls_recall_invalid", four["errors"])
        control = json.loads(case_by_id(cases, "answer-one")["wire"])
        control["calls"]["recall"] = 3
        self.assertEqual(validate_cortex_answer(control), {"ok": True, "errors": []})

    def test_catches_one_omitted_receipt_with_matched_receipt_control(self) -> None:
        cases = load_wire_cases(corpus_text(base_corpus()))
        omitted = case_by_id(cases, "restrictions-omitted-receipt")
        omitted_wire = json.loads(omitted["wire"])
        self.assertNotIn("recallRestrictions", omitted_wire)
        self.assertEqual(
            omitted["expected"], {"ok": False, "code": "recall.unsupported"}
        )
        full = case_by_id(cases, "restrictions-full-receipt")
        full_wire = json.loads(full["wire"])
        self.assertEqual(
            full_wire["recallRestrictions"],
            {"schema": "cortex/recall-restrictions@1", "fields": ["labels"]},
        )
        self.assertEqual(full["expected"], {"ok": True})


if __name__ == "__main__":
    unittest.main()
