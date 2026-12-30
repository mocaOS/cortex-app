"""Wave 105 focused Python tests for answer_session helpers and parity."""

from __future__ import annotations

import asyncio
import hashlib
import sys
import threading
import time
import unittest
from pathlib import Path

SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from cortex_memory import (  # noqa: E402
    ANSWER_SCHEMA,
    aanswer_session,
    answer_session,
    decompose_question,
    evaluate_facet_obligations,
    normalize_follow_up_query,
    validate_cortex_answer,
    verify_answer_grounding,
)


def _item(eid: str, text: str, scope: str = "scope:atlas") -> dict:
    digest = hashlib.sha256(text.encode("utf-8")).hexdigest()
    return {
        "id": eid,
        "type": "evidence",
        "scopeId": scope,
        "score": 1,
        "content": text,
        "instruction": False,
        "contentHash": digest,
        "integrity": "verified_internal",
        "recordedAt": 1_700_000_000_000,
        "sourceUri": f"note://{eid}",
        "citations": [
            {
                "evidenceId": eid,
                "contentHash": digest,
                "quote": text,
                "verified": True,
                "quoteStatus": "verified",
            }
        ],
    }


class Wave105AnswerSessionTest(unittest.TestCase):
    def test_facet_decomposition_and_nonshareable_obligations(self) -> None:
        slots = decompose_question("When is Atlas maintenance and who approved it?")
        self.assertEqual([slot["kind"] for slot in slots], ["date_time", "approver"])
        obligations = evaluate_facet_obligations(
            slots,
            [{"id": "e1", "text": "Atlas maintenance is scheduled for Monday."}],
        )
        self.assertEqual(obligations[0]["status"], "resolved")
        self.assertEqual(obligations[1]["status"], "missing")
        self.assertEqual(obligations[1]["missingFacet"], "approver")

    def test_normalized_follow_up_query_dedup(self) -> None:
        self.assertEqual(
            normalize_follow_up_query("  When  IS Atlas Maintenance? "),
            normalize_follow_up_query("when is atlas maintenance?"),
        )
        parties = []
        result = answer_session(
            query="When is Atlas maintenance and who is the approver?",
            recall=lambda query, **kw: parties.append(query)
            or {"status": "ok", "items": [_item("d1", "Atlas maintenance is Monday.")]},
        )
        normalized = [normalize_follow_up_query(q) for q in parties]
        self.assertEqual(len(normalized), len(set(normalized)))
        self.assertLessEqual(len(parties), 3)
        self.assertEqual(result["outcome"], "partial")
        self.assertIn("approver", result["missing"])
        self.assertTrue(validate_cortex_answer(result)["ok"])

    def test_utf8_grounding_and_quantity_conflicts(self) -> None:
        parent = "Prüfnotiz — " + "Atlas maintenance duration is 4 hours."
        quote = "Atlas maintenance duration is 4 hours."
        start = len("Prüfnotiz — ".encode("utf-8"))
        end = start + len(quote.encode("utf-8"))
        packet = {
            "schema": ANSWER_SCHEMA,
            "instruction": False,
            "outcome": "supported",
            "stop": "covered",
            "claims": [{"text": quote, "support": ["s1"]}],
            "sources": [
                {
                    "ref": "s1",
                    "scopeId": "scope:atlas",
                    "evidenceId": "e1",
                    "revision": "r1",
                    "quote": quote,
                    "locator": {"unit": "utf8_byte", "start": start, "end": end},
                }
            ],
            "missing": [],
            "calls": {"recall": 1, "composition": 0},
        }
        parents = {
            "scope:atlas::e1": {
                "scopeId": "scope:atlas",
                "evidenceId": "e1",
                "revision": "r1",
                "content": parent,
            }
        }
        self.assertTrue(verify_answer_grounding(packet, parents)["ok"])
        tampered = dict(packet, sources=[dict(packet["sources"][0], locator={"unit": "utf8_byte", "start": 0, "end": end})])
        self.assertFalse(verify_answer_grounding(tampered, parents)["ok"])

        compatible = answer_session(
            query="How long is Atlas maintenance?",
            recall=lambda q, **kw: {
                "status": "ok",
                "items": [
                    _item("e1", "Atlas maintenance duration is 4 hours."),
                    _item("e2", "Atlas maintenance duration is 240 minutes."),
                ],
            },
        )
        self.assertNotEqual(compatible["outcome"], "contested")
        contested = answer_session(
            query="How long is Atlas maintenance?",
            recall=lambda q, **kw: {
                "status": "ok",
                "items": [
                    _item("e1", "Atlas maintenance duration is 4 hours."),
                    _item("e2", "Atlas maintenance duration is 4 days."),
                ],
            },
        )
        self.assertEqual(contested["outcome"], "contested")
        self.assertEqual(len(contested["alternatives"]), 2)
        self.assertTrue(validate_cortex_answer(contested)["ok"])

    def test_reader_number_rejection_and_deadline_no_late_composition(self) -> None:
        source = "Atlas maintenance takes 4 hours."
        bad = answer_session(
            query="How long does Atlas maintenance take?",
            recall=lambda q, **kw: {"status": "ok", "items": [_item("e1", source)]},
            reader=lambda ctx: {
                "outcome": "supported",
                "claims": [{"text": "Atlas maintenance takes 6 hours.", "support": [ctx["sources"][0]["ref"]]}],
            },
        )
        self.assertEqual(bad["stop"], "invalid_generation")
        self.assertEqual(bad["calls"]["composition"], 1)
        self.assertNotIn("6 hours", str(bad))
        self.assertIn("4 hours", str(bad))
        self.assertTrue(validate_cortex_answer(bad)["ok"])

        calls = {"composition": 0}

        async def run() -> dict:
            async def slow_recall(q, **kw):
                time.sleep(0.02)
                return {"status": "ok", "items": [_item("e1", "Atlas maintenance is Monday.")]}

            def late_reader(ctx):
                calls["composition"] += 1
                return {"outcome": "supported", "claims": [{"text": "Atlas maintenance is Monday.", "support": [ctx["sources"][0]["ref"]]}]}

            return await aanswer_session(
                query="When is Atlas maintenance?",
                recall=slow_recall,
                reader=late_reader,
                deadline_ms=1,
            )

        result = asyncio.run(run())
        self.assertEqual(calls["composition"], 0)
        self.assertEqual(result["calls"]["composition"], 0)
        self.assertEqual(result["stop"], "deadline")

        signal = threading.Event()

        def cancelling_recall(q, **kw):
            signal.set()
            return {"status": "ok", "items": [_item("e1", "Atlas maintenance is Monday.")]}

        cancelled = answer_session(
            query="When is Atlas maintenance?",
            recall=cancelling_recall,
            signal=signal,
        )
        self.assertEqual(cancelled["stop"], "cancelled")


if __name__ == "__main__":
    unittest.main()
