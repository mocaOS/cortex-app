"""Wave 111 p111-21 positive control: Python quantity parser parity.

Independent, stdlib-only unittest specifying exact parsing and comparison
outcomes for currency prefixes, bounded inequalities, ranges and negation
polarity in cortex_memory.answer_session. It is intentionally self-contained:
no daemon, network, clock, model or third-party package is used.
"""

from __future__ import annotations

import hashlib
import sys
import unittest
from fractions import Fraction
from pathlib import Path
from typing import Any, Dict

SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from cortex_memory import answer_session, validate_cortex_answer  # noqa: E402
from cortex_memory.answer_session import (  # noqa: E402
    _build_quantity_claim,
    _compare_quantity_claims,
    _parse_declared_quantities,
)

SCOPE = "scope:p111-21"
AT_MS = 1_767_000_000_000
HOUR = Fraction(3600)


def _one(text: str) -> Dict[str, Any]:
    parsed = _parse_declared_quantities(text)
    if len(parsed) != 1:
        raise AssertionError(f"expected exactly one quantity in {text!r}, got {parsed!r}")
    return parsed[0]


def _relation(left: str, right: str) -> str:
    return _compare_quantity_claims(
        _build_quantity_claim(left),
        _build_quantity_claim(right),
    )


def _item(evidence_id: str, content: str) -> Dict[str, Any]:
    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
    revision = f"rev-{evidence_id}"
    uri = f"note://p111-21/{evidence_id}"
    locator = {
        "kind": "document",
        "revision": revision,
        "contentHash": digest,
        "sourceUri": uri,
    }
    return {
        "id": evidence_id,
        "type": "evidence",
        "scopeId": SCOPE,
        "score": 1,
        "content": content,
        "instruction": False,
        "contentHash": digest,
        "integrity": "verified_internal",
        "recordedAt": AT_MS,
        "validAt": AT_MS,
        "sourceUri": uri,
        "locator": locator,
        "citations": [
            {
                "evidenceId": evidence_id,
                "contentHash": digest,
                "quote": content,
                "quoteDigest": digest,
                "verifiedAt": "2026-12-29T08:55:00Z",
                "quoteStatus": "verified",
                "sourceUri": uri,
                "locator": locator,
            }
        ],
    }


def _recall(*items: Dict[str, Any]):
    def recall(query: str, **kwargs: Any) -> Dict[str, Any]:
        return {
            "success": True,
            "scope": SCOPE,
            "status": "ok",
            "items": list(items),
            "instruction": False,
            "fencedContext": "",
            "stats": {
                "scopeId": SCOPE,
                "query": query,
                "k": 8,
                "returned": len(items),
                "abstained": False,
                "elapsedMs": 0,
            },
        }

    return recall


class P11121QuantityParserPositiveTest(unittest.TestCase):
    def assert_span(self, text: str, quantity: Dict[str, Any]) -> None:
        self.assertEqual(quantity["raw"].strip(), text)
        self.assertEqual(text[quantity["start"]:quantity["end"]], quantity["raw"])
        self.assertGreater(quantity["end"], quantity["start"])

    def assert_point(self, quantity: Dict[str, Any], value: Fraction) -> None:
        self.assertEqual(quantity["low"], value)
        self.assertEqual(quantity["high"], value)
        self.assertIs(quantity["lowInclusive"], True)
        self.assertIs(quantity["highInclusive"], True)

    def test_currency_prefixes_parse_exactly_and_cross_currency_is_gap(self) -> None:
        symbol = _one("$500")
        self.assert_span("$500", symbol)
        self.assertEqual(symbol["dimension"], "currency")
        self.assertEqual(symbol["unitLabel"], "SYMBOL:$")
        self.assert_point(symbol, Fraction(500))
        self.assertEqual(symbol["polarity"], "positive")

        usd = _one("USD 500")
        self.assert_span("USD 500", usd)
        self.assertEqual(usd["dimension"], "currency")
        self.assertEqual(usd["unitLabel"], "USD")
        self.assert_point(usd, Fraction(500))
        self.assertEqual(usd["polarity"], "positive")

        nzd = _one("NZD 100")
        self.assert_span("NZD 100", nzd)
        self.assertEqual(nzd["dimension"], "currency")
        self.assertEqual(nzd["unitLabel"], "NZD")
        self.assert_point(nzd, Fraction(100))
        self.assertEqual(nzd["polarity"], "positive")

        sgd = _one("SGD 100")
        self.assert_span("SGD 100", sgd)
        self.assertEqual(sgd["dimension"], "currency")
        self.assertEqual(sgd["unitLabel"], "SGD")
        self.assert_point(sgd, Fraction(100))
        self.assertEqual(sgd["polarity"], "positive")

        # Leading $ denotes the canonical USD label; trailing symbols remain distinct.
        self.assertEqual(_relation("$500", "USD 500"), "equivalent")
        self.assertEqual(_relation("USD 500", "$500"), "equivalent")
        self.assertEqual(_relation("500$", "USD 500"), "gap")
        self.assertEqual(_relation("NZD 100", "SGD 100"), "gap")
        self.assertEqual(_relation("SGD 100", "NZD 100"), "gap")
        # Same currency label still compares exactly (prefix vs suffix, symbol).
        self.assertEqual(_relation("$500", "$500"), "equivalent")
        self.assertEqual(_relation("NZD 100", "100 NZD"), "equivalent")

    def test_inequalities_parse_bounds_and_overlap_inclusivity(self) -> None:
        ge = _one(">= 4h")
        self.assert_span(">= 4h", ge)
        self.assertEqual(ge["dimension"], "time")
        self.assertEqual(ge["unitLabel"], "second")
        self.assertEqual(ge["low"], 4 * HOUR)
        self.assertIsNone(ge["high"])
        self.assertIs(ge["lowInclusive"], True)
        self.assertEqual(ge["polarity"], "positive")

        le = _one("<= 240 minutes")
        self.assert_span("<= 240 minutes", le)
        self.assertEqual(le["dimension"], "time")
        self.assertEqual(le["unitLabel"], "second")
        self.assertIsNone(le["low"])
        self.assertEqual(le["high"], 4 * HOUR)
        self.assertIs(le["highInclusive"], True)
        self.assertEqual(le["polarity"], "positive")

        self.assertEqual(_relation("4h", "240 minutes"), "equivalent")
        # Closed lower bound at 4h touches closed upper bound at 240 minutes == 4h.
        self.assertEqual(_relation(">= 4h", "<= 240 minutes"), "compatible")
        self.assertEqual(_relation("<= 240 minutes", ">= 4h"), "compatible")

        gt = _one("> 4h")
        self.assert_span("> 4h", gt)
        self.assertEqual(gt["dimension"], "time")
        self.assertEqual(gt["unitLabel"], "second")
        self.assertEqual(gt["low"], 4 * HOUR)
        self.assertIsNone(gt["high"])
        self.assertIs(gt["lowInclusive"], False)
        self.assertEqual(gt["polarity"], "positive")

        # Open lower bound at 4h excludes the only shared point with <= 240 minutes.
        self.assertEqual(_relation("> 4h", "<= 240 minutes"), "contested")
        self.assertEqual(_relation("<= 240 minutes", "> 4h"), "contested")

    def test_ranges_parse_both_bounds_and_overlap_or_dissent(self) -> None:
        rng = _one("between 2h and 4h")
        self.assert_span("between 2h and 4h", rng)
        self.assertEqual(rng["dimension"], "time")
        self.assertEqual(rng["unitLabel"], "second")
        self.assertEqual(rng["low"], 2 * HOUR)
        self.assertEqual(rng["high"], 4 * HOUR)
        self.assertIs(rng["lowInclusive"], True)
        self.assertIs(rng["highInclusive"], True)
        self.assertEqual(rng["polarity"], "positive")

        inside = _one("180 minutes")
        self.assert_span("180 minutes", inside)
        self.assertEqual(inside["dimension"], "time")
        self.assertEqual(inside["unitLabel"], "second")
        self.assert_point(inside, 3 * HOUR)

        outside = _one("5h")
        self.assert_span("5h", outside)
        self.assertEqual(outside["dimension"], "time")
        self.assertEqual(outside["unitLabel"], "second")
        self.assert_point(outside, 5 * HOUR)

        self.assertEqual(_relation("180 minutes", "3h"), "equivalent")
        self.assertEqual(_relation("between 2h and 4h", "180 minutes"), "compatible")
        self.assertEqual(_relation("180 minutes", "between 2h and 4h"), "compatible")
        self.assertEqual(_relation("between 2h and 4h", "5h"), "contested")
        self.assertEqual(_relation("5h", "between 2h and 4h"), "contested")

    def test_negation_polarity_flips_and_conflicts_with_positive_point(self) -> None:
        never = _one("never 4h")
        self.assert_span("never 4h", never)
        self.assertEqual(never["dimension"], "time")
        self.assertEqual(never["unitLabel"], "second")
        self.assert_point(never, 4 * HOUR)
        self.assertEqual(never["polarity"], "negative")

        positive = _one("4h")
        self.assert_span("4h", positive)
        self.assertEqual(positive["dimension"], "time")
        self.assertEqual(positive["unitLabel"], "second")
        self.assert_point(positive, 4 * HOUR)
        self.assertEqual(positive["polarity"], "positive")

        self.assertEqual(_relation("never 4h", "4h"), "contested")
        self.assertEqual(_relation("4h", "never 4h"), "contested")
        self.assertEqual(_relation("never 4h", "never 4h"), "equivalent")

    def test_answer_session_inequality_compatible_vs_contested(self) -> None:
        query = "How long is the Atlas maintenance window?"
        compatible = answer_session(
            query=query,
            recall=_recall(
                _item("e-ge", "Atlas maintenance duration is >= 4h."),
                _item("e-le", "Atlas maintenance duration is <= 240 minutes."),
            ),
        )
        self.assertNotEqual(compatible["outcome"], "contested")
        self.assertNotEqual(compatible["stop"], "contested")
        self.assertEqual(compatible.get("alternatives") or [], [])

        contested = answer_session(
            query=query,
            recall=_recall(
                _item("e-gt", "Atlas maintenance duration is > 4h."),
                _item("e-le", "Atlas maintenance duration is <= 240 minutes."),
            ),
        )
        self.assertEqual(contested["outcome"], "contested")
        self.assertEqual(len(contested.get("alternatives") or []), 2)
        self.assertTrue(validate_cortex_answer(contested)["ok"])


if __name__ == "__main__":
    unittest.main()
