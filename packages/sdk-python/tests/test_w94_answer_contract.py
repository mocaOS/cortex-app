"""Wave 94 Python parity checks for ``cortex/answer@1`` validation."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from cortex_memory import (  # noqa: E402
    ANSWER_SCHEMA,
    validate_answer,
    validate_cortex_answer,
)


def source(ref: str, quote: str) -> dict:
    return {
        "ref": ref,
        "scopeId": "dispatch",
        "evidenceId": f"ev-{ref}",
        "revision": "r2",
        "quote": quote,
        "locator": {"unit": "utf8_byte", "start": 0, "end": len(quote.encode("utf-8"))},
    }


def answer(**overrides) -> dict:
    quote = "Refrigerated parcels go to Green."
    base = {
        "schema": ANSWER_SCHEMA,
        "instruction": False,
        "outcome": "supported",
        "stop": "covered",
        "claims": [{"text": quote, "support": ["s1"]}],
        "sources": [source("s1", quote)],
        "missing": [],
        "calls": {"recall": 1, "composition": 0},
    }
    base.update(overrides)
    return base


class AnswerContractParityTest(unittest.TestCase):
    def test_accepts_supported_partial_and_contested(self) -> None:
        self.assertEqual(validate_cortex_answer(answer()), {"ok": True, "errors": []})
        partial = answer(outcome="partial", missing=["ordinary parcel routing"])
        self.assertTrue(validate_answer(partial)["ok"])
        q1, q2 = "Refrigerated parcels go to Green.", "Café parcels go to Blue."
        contested = answer(
            outcome="contested",
            stop="contested",
            claims=[],
            sources=[source("s1", q1), source("s2", q2)],
            alternatives=[
                {"text": q1, "support": ["s1"]},
                {"text": q2, "support": ["s2"]},
            ],
        )
        self.assertTrue(validate_cortex_answer(contested)["ok"])

    def test_rejects_huge_integers_and_unsafe_locator_bounds(self) -> None:
        quote = "Refrigerated parcels go to Green."
        huge_clock = answer()
        huge_clock["sources"][0]["validAt"] = 10**400
        result = validate_cortex_answer(huge_clock)
        self.assertFalse(result["ok"])
        self.assertIn("source_0_validAt_invalid", result["errors"])

        huge_calls = answer(calls={"recall": 10**400, "composition": 0})
        calls_result = validate_cortex_answer(huge_calls)
        self.assertFalse(calls_result["ok"])
        self.assertIn("calls_recall_invalid", calls_result["errors"])

        unsafe = answer(
            sources=[{
                **source("s1", quote),
                "locator": {
                    "unit": "utf8_byte",
                    "start": 2**60,
                    "end": 2**60 + len(quote.encode("utf-8")),
                },
            }],
        )
        unsafe_result = validate_answer(unsafe)
        self.assertFalse(unsafe_result["ok"])
        self.assertIn("source_0_locator_bounds_invalid", unsafe_result["errors"])

    def test_rejects_invalid_answers(self) -> None:
        quote = "Café"
        bad = [
            answer(instruction=True),
            answer(schema="cortex/answer@2"),
            answer(claims=[{"text": "Uncited.", "support": ["s9"]}]),
            answer(
                claims=[{"text": quote, "support": ["s1"]}],
                sources=[{
                    **source("s1", quote),
                    "locator": {"unit": "utf8_byte", "start": 0, "end": len(quote)},
                }],
            ),
            answer(
                outcome="partial",
                missing=["remaining depots"],
                claims=[{"text": "Exactly 3 depots are open.", "support": ["s1"]}],
                sources=[source("s1", "Exactly 3 depots are open.")],
            ),
            answer(
                outcome="contested",
                stop="contested",
                alternatives=[{"text": quote, "support": ["s1"]}],
                sources=[source("s1", quote)],
                claims=[],
            ),
            answer(calls={"recall": 4, "composition": 0}),
            answer(outcome="clarify"),
            answer(outcome="supported", missing=["gap"]),
        ]
        for candidate in bad:
            result = validate_cortex_answer(candidate)
            self.assertFalse(result["ok"], candidate)
            self.assertTrue(result["errors"])


if __name__ == "__main__":
    unittest.main()
