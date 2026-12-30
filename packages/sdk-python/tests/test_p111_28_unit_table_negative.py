"""Wave 111 p111-28 negative controls: Python quantity unit table parity.

Independent stdlib-only unittest proving that the Python unit table never
silently equates quantities that are distinct in packages/core/src/quantity-conflict.ts:

1. Decimal ``1 TB`` (10**12 bytes) and binary ``1 TiB`` (2**40 = 1024**4
   bytes) are distinct data quantities: comparing same-context claims yields
   ``contested``, and public answer_session reports two distinct alternatives.
   Matched recovery: ``1 TB`` == ``1000 GB`` and ``1 TiB`` == ``1024 GiB``.
2. Distinct ISO currencies never silently equate: ``100 NZD`` vs ``100 SGD``
   and ``100 NZD`` vs ``100 USD`` parse as currency with distinct labels and
   compare as ``gap`` (never equivalent/compatible). Matched recovery: identical
   currency compares on amount (``100 NZD`` == ``100 NZD`` equivalent;
   ``100 NZD`` vs ``200 NZD`` contested).
3. ``1 quarter`` (7,776,000 s = 90 days) and ``1 month`` (2,592,000 s = 30
   days) are distinct time quantities -> ``contested``; matched recovery
   ``1 quarter`` == ``3 months`` and ``1 month`` == ``30 days`` equivalent.
4. Incompatible dimensions (``4h`` time vs ``4GB`` data) never falsely equate
   and never crash: compare yields ``gap`` (not equivalent/compatible/
   contested), and public answer_session returns a valid non-contested packet.
   Matched recovery: same-dimension ``4h`` == ``240 minutes`` equivalent.

On the baseline snapshot the missing tb/tib/month/quarter/nzd/sgd registry
entries cause (1)-(3) to fail (they parse as count or wrong dimension); after
lane 4 mirrors TS UNIT_SPECS in Fraction the negatives and matched controls
pass.
"""

from __future__ import annotations

import hashlib
import importlib
import sys
import unittest
from fractions import Fraction
from pathlib import Path
from typing import Any, Dict, List, Optional

SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from cortex_memory import answer_session, validate_cortex_answer  # noqa: E402

QUANTITY_MODULE = importlib.import_module("cortex_memory.answer_session")
SCOPE = "scope:p111-28"


def _parsed(text: str) -> List[Dict[str, Any]]:
    return QUANTITY_MODULE._parse_declared_quantities(text)


def _relation(left: str, right: str) -> str:
    left_claim = QUANTITY_MODULE._build_quantity_claim(left)
    right_claim = QUANTITY_MODULE._build_quantity_claim(right)
    return QUANTITY_MODULE._compare_quantity_claims(left_claim, right_claim)


def _item(evidence_id: str, content: str) -> Dict[str, Any]:
    digest = hashlib.sha256(content.encode("utf-8")).hexdigest()
    return {
        "id": evidence_id,
        "type": "evidence",
        "scopeId": SCOPE,
        "score": 1,
        "content": content,
        "instruction": False,
        "contentHash": digest,
        "integrity": "verified_internal",
        "recordedAt": 1_767_000_000_000,
        "validAt": 1_767_000_000_000,
        "sourceUri": f"note://p111-28/{evidence_id}",
        "citations": [
            {
                "evidenceId": evidence_id,
                "contentHash": digest,
                "quote": content,
                "verified": True,
                "quoteStatus": "verified",
            }
        ],
    }


def _answer_for(query: str, quotes: List[str]) -> Dict[str, Any]:
    def recall(recall_query: str, *_args: Any, **_kwargs: Any) -> Dict[str, Any]:
        items = [_item(f"ev-{index}", quote) for index, quote in enumerate(quotes)]
        return {
            "success": True,
            "scope": SCOPE,
            "status": "ok",
            "items": items,
            "instruction": False,
            "fencedContext": "",
            "stats": {
                "scopeId": SCOPE,
                "query": recall_query,
                "k": 8,
                "returned": len(items),
                "abstained": not items,
                "elapsedMs": 0,
            },
        }

    return answer_session(query=query, recall=recall)


class P11128UnitTableNegativeTest(unittest.TestCase):
    def assertSingleQuantity(
        self,
        text: str,
        dimension: str,
        value: Fraction,
        label: Optional[str] = None,
    ) -> Dict[str, Any]:
        quantities = _parsed(text)
        self.assertEqual(
            len(quantities),
            1,
            f"{text!r} should declare exactly one quantity: {quantities!r}",
        )
        quantity = quantities[0]
        self.assertEqual(
            quantity["dimension"],
            dimension,
            f"{text!r}: wrong dimension {quantity!r}",
        )
        self.assertEqual(
            quantity["value"],
            value,
            f"{text!r}: wrong exact rational value {quantity!r}",
        )
        if label is not None:
            self.assertEqual(
                quantity["unitLabel"],
                label,
                f"{text!r}: wrong unit label {quantity!r}",
            )
        return quantity

    def test_tb_and_tib_are_distinct_data_units(self) -> None:
        tb_text = "The nightly backup size is 1 TB."
        tib_text = "The nightly backup size is 1 TiB."
        tb = self.assertSingleQuantity(tb_text, "data", Fraction(10**12))
        tib = self.assertSingleQuantity(tib_text, "data", Fraction(1024**4))
        self.assertEqual(tb["value"], Fraction(1_000_000_000_000))
        self.assertEqual(tib["value"], Fraction(2**40))
        self.assertNotEqual(tb["value"], tib["value"])
        self.assertEqual(_relation(tb_text, tib_text), "contested")

        answer = _answer_for("How large is the nightly backup?", [tb_text, tib_text])
        self.assertEqual(answer["outcome"], "contested")
        self.assertEqual(answer["stop"], "contested")
        self.assertEqual(len(answer.get("alternatives") or []), 2)
        self.assertTrue(validate_cortex_answer(answer)["ok"])

        # Matched recovery control: exact decimal and binary conversions agree.
        self.assertEqual(
            _relation(tb_text, "The nightly backup size is 1000 GB."),
            "equivalent",
        )
        self.assertEqual(
            _relation(tib_text, "The nightly backup size is 1024 GiB."),
            "equivalent",
        )

    def test_nzd_never_silently_equates_to_sgd_or_usd(self) -> None:
        nzd_text = "The project budget is 100 NZD."
        sgd_text = "The project budget is 100 SGD."
        usd_text = "The project budget is 100 USD."
        nzd = self.assertSingleQuantity(nzd_text, "currency", Fraction(100), "NZD")
        sgd = self.assertSingleQuantity(sgd_text, "currency", Fraction(100), "SGD")
        usd = self.assertSingleQuantity(usd_text, "currency", Fraction(100), "USD")
        self.assertNotEqual(nzd["unitLabel"], sgd["unitLabel"])
        self.assertNotEqual(nzd["unitLabel"], usd["unitLabel"])
        self.assertNotEqual(sgd["unitLabel"], usd["unitLabel"])
        for left, right in (
            (nzd_text, sgd_text),
            (nzd_text, usd_text),
            (sgd_text, usd_text),
        ):
            relation = _relation(left, right)
            self.assertEqual(
                relation,
                "gap",
                f"{left!r} vs {right!r} must be a currency gap, got {relation!r}",
            )
            self.assertNotIn(relation, {"equivalent", "compatible"})

        for quotes in ([nzd_text, sgd_text], [nzd_text, usd_text]):
            answer = _answer_for("Which currency is the project budget?", quotes)
            self.assertNotEqual(answer["outcome"], "contested")
            self.assertNotEqual(answer["stop"], "contested")
            cited = {str(source.get("quote")) for source in answer.get("sources") or []}
            self.assertEqual(cited, set(quotes))
            self.assertTrue(validate_cortex_answer(answer)["ok"])

        # Matched recovery control: equal currency labels still compare amounts.
        self.assertEqual(
            _relation(nzd_text, "The project budget is 100 NZD."),
            "equivalent",
        )
        self.assertEqual(
            _relation(sgd_text, "The project budget is 100 SGD."),
            "equivalent",
        )
        self.assertEqual(
            _relation(nzd_text, "The project budget is 200 NZD."),
            "contested",
        )

    def test_quarter_and_month_are_distinct_time_units(self) -> None:
        quarter_text = "The renewal cadence is 1 quarter."
        month_text = "The renewal cadence is 1 month."
        quarter = self.assertSingleQuantity(
            quarter_text, "time", Fraction(7_776_000)
        )
        month = self.assertSingleQuantity(month_text, "time", Fraction(2_592_000))
        self.assertNotEqual(quarter["value"], month["value"])
        self.assertEqual(_relation(quarter_text, month_text), "contested")

        answer = _answer_for(
            "How long is the renewal cadence?", [quarter_text, month_text]
        )
        self.assertEqual(answer["outcome"], "contested")
        self.assertEqual(answer["stop"], "contested")
        self.assertEqual(len(answer.get("alternatives") or []), 2)
        self.assertTrue(validate_cortex_answer(answer)["ok"])

        # Matched recovery control: 1 quarter == 3 months and 90 days;
        # 1 month == 30 days.
        self.assertEqual(
            _relation(quarter_text, "The renewal cadence is 3 months."),
            "equivalent",
        )
        self.assertEqual(
            _relation(month_text, "The renewal cadence is 30 days."),
            "equivalent",
        )
        self.assertEqual(
            _relation(quarter_text, "The renewal cadence is 90 days."),
            "equivalent",
        )

    def test_incompatible_dimensions_never_equate_or_crash(self) -> None:
        hours_text = "The node export is 4h."
        gigabytes_text = "The node export is 4GB."
        hours = self.assertSingleQuantity(hours_text, "time", Fraction(4 * 3600))
        gigabytes = self.assertSingleQuantity(
            gigabytes_text, "data", Fraction(4 * 10**9)
        )
        self.assertNotEqual(hours["dimension"], gigabytes["dimension"])
        relation = _relation(hours_text, gigabytes_text)
        self.assertEqual(relation, "gap")
        self.assertNotIn(relation, {"equivalent", "compatible", "contested"})
        self.assertEqual(_relation(gigabytes_text, hours_text), "gap")
        self.assertEqual(
            _relation(hours_text, "The node export is 4 widgets."), "gap"
        )

        answer = _answer_for(
            "What does the node export declare?", [hours_text, gigabytes_text]
        )
        self.assertNotEqual(answer["outcome"], "contested")
        self.assertNotEqual(answer["stop"], "contested")
        cited = {str(source.get("quote")) for source in answer.get("sources") or []}
        self.assertEqual(cited, {hours_text, gigabytes_text})
        self.assertTrue(validate_cortex_answer(answer)["ok"])

        # Matched recovery control: same-dimension units still equate.
        # Use "minutes" (not "m") because "m" is also a length metre alias.
        self.assertEqual(
            _relation(hours_text, "The node export is 240 minutes."),
            "equivalent",
        )
        self.assertEqual(
            _relation(gigabytes_text, "The node export is 4000 MB."),
            "equivalent",
        )


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
