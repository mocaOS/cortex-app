"""Wave 105 p105-22 positive control: Python answer_session / aanswer_session.

Independent stdlib-only ``unittest`` specification. Every fixture is a frozen
recall double; no daemon, network, model, clock or third-party package is used.
The same fixture is driven through both the synchronous ``answer_session`` and
the asynchronous ``aanswer_session`` and the emitted ``cortex/answer@1`` packets
must validate, match the independent expectations (the same extractive contract
as TypeScript ``runAnswerSession``), and serialize identically between the two
Python entry points.
"""

from __future__ import annotations

import asyncio
import copy
import hashlib
import inspect
import json
import sys
import unittest
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from cortex_memory import ANSWER_SCHEMA, validate_cortex_answer  # noqa: E402

SCOPE = "change-control"
# 2026-12-29T10:00:00Z in epoch milliseconds.
NOW_MS = 1_798_538_400_000

QUERY_SINGLE = "When is Atlas maintenance scheduled?"
QUERY_TWO_FACET = "When is Atlas maintenance and who approved it?"
QUERY_DURATION = "What is the duration of Atlas maintenance?"

DATE_QUOTE = "Atlas maintenance is scheduled for Monday, 2026-01-05."
APPROVER_QUOTE = (
    "The approver for CHG-204 is Dana Whitfield, Head of Change Management."
)
DATE_PARENT = "Change record CHG-204 — " + DATE_QUOTE
APPROVER_PARENT = "Approval record for CHG-204 — " + APPROVER_QUOTE

DURATION_4H_QUOTE = "Atlas maintenance duration is 4 hours."
DURATION_240M_QUOTE = "Atlas maintenance duration is 240 minutes."
DURATION_4D_QUOTE = "Atlas maintenance duration is 4 days."

MULTIBYTE_PREFIX = "Préambule — note interne: "
MULTIBYTE_PARENT = MULTIBYTE_PREFIX + DATE_QUOTE + " Confirmé."
MULTIBYTE_CHAR_OFFSET = len(MULTIBYTE_PREFIX)
MULTIBYTE_BYTE_OFFSET = len(MULTIBYTE_PREFIX.encode("utf-8"))


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _load_sync_session() -> Callable[..., Any]:
    import cortex_memory  # noqa: PLC0415

    for name in ("answer_session", "run_answer_session"):
        candidate = getattr(cortex_memory, name, None)
        if callable(candidate):
            return candidate
    try:
        from cortex_memory import answer_session as module  # noqa: PLC0415

        for name in ("answer_session", "run_answer_session"):
            candidate = getattr(module, name, None)
            if callable(candidate):
                return candidate
    except ImportError:
        pass
    from cortex_memory.client import CortexClient  # noqa: PLC0415

    return CortexClient("http://127.0.0.1:1").answer_session


def _load_async_session() -> Callable[..., Any]:
    import cortex_memory  # noqa: PLC0415

    for name in ("aanswer_session", "arun_answer_session"):
        candidate = getattr(cortex_memory, name, None)
        if callable(candidate):
            return candidate
    try:
        from cortex_memory import answer_session as module  # noqa: PLC0415

        for name in ("aanswer_session", "arun_answer_session"):
            candidate = getattr(module, name, None)
            if callable(candidate):
                return candidate
    except ImportError:
        pass
    from cortex_memory.async_client import AsyncCortexClient  # noqa: PLC0415

    return AsyncCortexClient("http://127.0.0.1:1").aanswer_session


def _invoke_answer_session(
    fn: Callable[..., Any],
    callback: Callable[..., Any],
    query: str,
) -> Any:
    """Call the public entry point without depending on positional ordering."""
    params = inspect.signature(fn).parameters
    kwargs: Dict[str, Any] = {}
    query_key = next((name for name in ("query", "question", "q") if name in params), None)
    callback_key = next(
        (
            name
            for name in ("recall", "arecall", "recall_fn", "search", "callback")
            if name in params
        ),
        None,
    )
    if query_key is not None:
        kwargs[query_key] = query
    if callback_key is not None:
        kwargs[callback_key] = callback
    if "max_tokens" in params:
        kwargs["max_tokens"] = 1024
    elif "maxTokens" in params:
        kwargs["maxTokens"] = 1024
    if "now" in params:
        kwargs["now"] = lambda: NOW_MS
    if query_key is not None and callback_key is not None:
        return fn(**kwargs)
    if query_key is not None:
        return fn(callback, **kwargs)
    if callback_key is not None:
        return fn(query, **kwargs)
    if "input" in params or "options" in params:
        payload = {
            "query": query,
            "recall": callback,
            "max_tokens": 1024,
            "now": lambda: NOW_MS,
        }
        key = "input" if "input" in params else "options"
        return fn(**{key: payload})
    return fn(query, callback)


def _run_sync(callback: Callable[..., Any], query: str) -> Mapping:
    result = _invoke_answer_session(_load_sync_session(), callback, query)
    if inspect.isawaitable(result):
        result = asyncio.run(result)
    return result


def _run_async(callback: Callable[..., Any], query: str) -> Mapping:
    fn = _load_async_session()

    async def _drive() -> Any:
        result = _invoke_answer_session(fn, callback, query)
        if inspect.isawaitable(result):
            result = await result
        return result

    return asyncio.run(_drive())


def _evidence_item(
    evidence_id: str,
    parent: str,
    quote: str,
    *,
    revision: str = "r1",
) -> Dict[str, Any]:
    digest = _sha256(parent)
    uri = f"file:///fixtures/{evidence_id}.md"
    locator = {
        "kind": "document",
        "revision": revision,
        "sourceUri": uri,
        "contentHash": digest,
    }
    return {
        "id": evidence_id,
        "type": "evidence",
        "scopeId": SCOPE,
        "score": 1,
        "content": parent,
        "instruction": False,
        "contentHash": digest,
        "integrity": "verified_internal",
        "recordedAt": NOW_MS - 600_000,
        "validAt": NOW_MS - 900_000,
        "sourceUri": uri,
        "locator": locator,
        "citations": [
            {
                "evidenceId": evidence_id,
                "contentHash": digest,
                "quote": quote,
                "quoteDigest": digest,
                "verifiedAt": "2026-12-29T09:50:00Z",
                "quoteStatus": "verified",
                "sourceUri": uri,
                "locator": locator,
            }
        ],
    }


def _belief_item(
    belief_id: str,
    content: str,
    *,
    revision: str = "r1",
    alternatives: Optional[Sequence[Dict[str, Any]]] = None,
    standing: str = "contested",
) -> Dict[str, Any]:
    digest = _sha256(content)
    locator = {
        "kind": "document",
        "revision": revision,
        "sourceUri": f"file:///fixtures/{belief_id}.md",
        "contentHash": digest,
    }
    item: Dict[str, Any] = {
        "id": belief_id,
        "type": "belief",
        "scopeId": SCOPE,
        "score": 1,
        "content": content,
        "instruction": False,
        "contentHash": digest,
        "integrity": "verified_internal",
        "recordedAt": NOW_MS - 600_000,
        "validAt": NOW_MS - 900_000,
        "kind": "fact",
        "claimKey": "atlas.maintenance.duration",
        "standing": standing,
        "locator": locator,
        "citations": [
            {
                "evidenceId": belief_id,
                "contentHash": digest,
                "quote": content,
                "sourceContent": content,
                "quoteDigest": digest,
                "verifiedAt": "2026-12-29T09:50:00Z",
                "quoteStatus": "verified",
                "locator": locator,
            }
        ],
    }
    if alternatives is not None:
        item["contestedAlternatives"] = list(alternatives)
    return item


def _recall_response(query: str, items: Sequence[Mapping[str, Any]]) -> Dict[str, Any]:
    copied = [copy.deepcopy(dict(item)) for item in items]
    return {
        "status": "ok" if copied else "nothing_known",
        "items": copied,
        "watchDeltas": [],
        "fencedContext": "",
        "instruction": False,
        "stats": {
            "scopeId": SCOPE,
            "query": query,
            "k": 8,
            "fts": {"candidates": len(copied), "bestScore": 1 if copied else 0},
            "vector": {"candidates": 0, "bestScore": 0},
            "ppr": {"candidates": 0, "bestScore": 0},
            "fusedCandidates": len(copied),
            "returned": len(copied),
            "abstained": not copied,
            "elapsedMs": 1,
        },
    }


def _normalized_query(query: str) -> str:
    return " ".join(str(query).split()).lower()


def _canonical(answer: Mapping) -> str:
    return json.dumps(dict(answer), sort_keys=True, ensure_ascii=False, default=str)


def _assert_utf8_source(
    test: unittest.TestCase,
    source: Mapping,
    parent: str,
    expected_quote: str,
    *,
    expected_start: Optional[int] = None,
) -> None:
    parent_bytes = parent.encode("utf-8")
    quote_bytes = expected_quote.encode("utf-8")
    locator = source.get("locator")
    test.assertIsInstance(locator, Mapping, source)
    test.assertEqual(locator.get("unit"), "utf8_byte", source)
    start = locator.get("start")
    end = locator.get("end")
    test.assertIsInstance(start, int, source)
    test.assertIsInstance(end, int, source)
    assert isinstance(start, int) and isinstance(end, int)
    test.assertEqual(source.get("quote"), expected_quote, source)
    test.assertEqual(end - start, len(quote_bytes), source)
    test.assertEqual(start, parent_bytes.find(quote_bytes), source)
    if expected_start is not None:
        test.assertEqual(start, expected_start, source)
    sliced = parent_bytes[start:end]
    test.assertEqual(sliced, quote_bytes, source)
    test.assertEqual(sliced.decode("utf-8"), expected_quote, source)


def _assert_general_answer(test: unittest.TestCase, answer: Mapping) -> None:
    test.assertIsInstance(answer, Mapping)
    validation = validate_cortex_answer(answer)
    test.assertEqual(validation, {"ok": True, "errors": []}, validation)
    test.assertEqual(answer.get("schema"), ANSWER_SCHEMA)
    test.assertIs(answer.get("instruction"), False)
    test.assertIsInstance(answer.get("claims"), list)
    test.assertIsInstance(answer.get("sources"), list)
    test.assertIsInstance(answer.get("missing"), list)
    calls = answer.get("calls")
    test.assertIsInstance(calls, Mapping)
    test.assertIsInstance(calls.get("recall"), int)
    test.assertIsInstance(calls.get("composition"), int)
    refs = {source.get("ref") for source in answer["sources"]}
    test.assertEqual(len(refs), len(answer["sources"]))
    for claim in list(answer["claims"]) + list(answer.get("alternatives") or []):
        test.assertIsInstance(claim, Mapping)
        support = claim.get("support")
        test.assertIsInstance(support, list)
        test.assertTrue(len(support) > 0)
        for ref in support:
            test.assertIn(ref, refs)
        test.assertTrue(str(claim.get("text", "")).strip())


class AnswerSessionPositiveParityTest(unittest.TestCase):
    def _assert_single_answer(self, answer: Mapping, recall_calls: int) -> None:
        _assert_general_answer(self, answer)
        calls = answer["calls"]
        self.assertEqual(calls.get("composition"), 0)
        self.assertEqual(calls.get("recall"), recall_calls)
        self.assertEqual(recall_calls, 1)
        self.assertEqual(answer.get("outcome"), "supported")
        self.assertEqual(answer.get("stop"), "covered")
        self.assertEqual(answer.get("missing"), [])
        self.assertEqual(answer.get("alternatives") or [], [])
        self.assertTrue(len(answer["claims"]) > 0)
        self.assertEqual(len(answer["sources"]), 1)
        source = answer["sources"][0]
        self.assertEqual(source.get("scopeId"), SCOPE)
        self.assertEqual(source.get("evidenceId"), "ev-atlas-schedule")
        self.assertEqual(source.get("revision"), "r1")
        _assert_utf8_source(self, source, DATE_PARENT, DATE_QUOTE)
        claim_text = " ".join(str(c.get("text", "")) for c in answer["claims"])
        self.assertIn("2026-01-05", claim_text)
        self.assertIn(source["ref"], {r for c in answer["claims"] for r in c["support"]})

    def test_complete_single_hop_sync_and_async_emit_equivalent_packet(self) -> None:
        packets: Dict[str, Mapping] = {}
        for mode in ("sync", "async"):
            calls: List[str] = []
            schedule = _evidence_item("ev-atlas-schedule", DATE_PARENT, DATE_QUOTE, revision="r1")

            def recall(query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
                calls.append(str(query))
                if len(calls) == 1:
                    return _recall_response(str(query), [schedule])
                return _recall_response(str(query), [])

            if mode == "sync":
                answer = _run_sync(recall, QUERY_SINGLE)
            else:
                async def arecall(query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
                    return recall(query, *args, **kwargs)

                answer = _run_async(arecall, QUERY_SINGLE)
            self.assertEqual(len(calls), 1, (mode, calls))
            self.assertEqual(_normalized_query(calls[0]), _normalized_query(QUERY_SINGLE))
            self._assert_single_answer(answer, len(calls))
            packets[mode] = answer
        self.assertEqual(_canonical(packets["sync"]), _canonical(packets["async"]))

    def test_two_hop_targeted_follow_up_retrieves_approver(self) -> None:
        packets: Dict[str, Mapping] = {}
        for mode in ("sync", "async"):
            calls: List[str] = []
            schedule = _evidence_item("ev-atlas-schedule", DATE_PARENT, DATE_QUOTE, revision="r1")
            approval = _evidence_item(
                "ev-chg204-approver", APPROVER_PARENT, APPROVER_QUOTE, revision="r2"
            )
            original_norm = _normalized_query(QUERY_TWO_FACET)

            def recall(query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
                text = str(query)
                calls.append(text)
                if len(calls) == 1:
                    return _recall_response(text, [schedule])
                norm = _normalized_query(text)
                targeted = norm != original_norm and any(
                    cue in norm for cue in ("approver", "approval", "chg-204")
                )
                if targeted:
                    return _recall_response(text, [approval])
                return _recall_response(text, [])

            if mode == "sync":
                answer = _run_sync(recall, QUERY_TWO_FACET)
            else:
                async def arecall(query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
                    return recall(query, *args, **kwargs)

                answer = _run_async(arecall, QUERY_TWO_FACET)
            _assert_general_answer(self, answer)
            self.assertEqual(len(calls), 2, (mode, calls))
            self.assertEqual(_normalized_query(calls[0]), _normalized_query(QUERY_TWO_FACET))
            follow_up_norm = _normalized_query(calls[1])
            self.assertNotEqual(follow_up_norm, _normalized_query(calls[0]))
            self.assertTrue(
                any(cue in follow_up_norm for cue in ("approver", "approval", "chg-204")),
                calls,
            )
            self.assertEqual(answer["calls"].get("recall"), 2)
            self.assertEqual(answer["calls"].get("composition"), 0)
            self.assertEqual(answer.get("outcome"), "supported")
            self.assertEqual(answer.get("stop"), "covered")
            self.assertEqual(answer.get("missing"), [])
            self.assertEqual(answer.get("alternatives") or [], [])
            sources = {s.get("evidenceId"): s for s in answer["sources"]}
            self.assertEqual(set(sources), {"ev-atlas-schedule", "ev-chg204-approver"})
            _assert_utf8_source(self, sources["ev-atlas-schedule"], DATE_PARENT, DATE_QUOTE)
            _assert_utf8_source(self, sources["ev-chg204-approver"], APPROVER_PARENT, APPROVER_QUOTE)
            referenced = {r for c in answer["claims"] for r in c["support"]}
            self.assertEqual(referenced, {s["ref"] for s in answer["sources"]})
            claim_text = " ".join(str(c.get("text", "")) for c in answer["claims"])
            self.assertIn("2026-01-05", claim_text)
            self.assertIn("Dana Whitfield", claim_text)
            packets[mode] = answer
        self.assertEqual(_canonical(packets["sync"]), _canonical(packets["async"]))

    def test_partial_missing_facet_preserves_date_and_names_gap(self) -> None:
        packets: Dict[str, Mapping] = {}
        allowed_stops = {
            "missing_authority",
            "budget_exhausted",
            "no_gain",
            "repeated_support",
        }
        for mode in ("sync", "async"):
            calls: List[str] = []
            schedule = _evidence_item("ev-atlas-schedule", DATE_PARENT, DATE_QUOTE, revision="r1")

            def recall(query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
                text = str(query)
                calls.append(text)
                if len(calls) == 1:
                    return _recall_response(text, [schedule])
                return _recall_response(text, [])

            if mode == "sync":
                answer = _run_sync(recall, QUERY_TWO_FACET)
            else:
                async def arecall(query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
                    return recall(query, *args, **kwargs)

                answer = _run_async(arecall, QUERY_TWO_FACET)
            _assert_general_answer(self, answer)
            self.assertGreaterEqual(len(calls), 2, (mode, calls))
            self.assertLessEqual(len(calls), 3, (mode, calls))
            calls_record = answer["calls"]
            self.assertEqual(calls_record.get("recall"), len(calls))
            self.assertEqual(calls_record.get("composition"), 0)
            self.assertEqual(answer.get("outcome"), "partial")
            self.assertIn(answer.get("stop"), allowed_stops)
            self.assertNotEqual(answer.get("stop"), "covered")
            self.assertNotEqual(answer.get("stop"), "contested")
            missing = answer.get("missing")
            self.assertEqual(missing, ["approver"])
            source = answer["sources"][0]
            self.assertEqual(len(answer["sources"]), 1)
            self.assertEqual(source.get("evidenceId"), "ev-atlas-schedule")
            _assert_utf8_source(self, source, DATE_PARENT, DATE_QUOTE)
            claim_text = " ".join(str(c.get("text", "")) for c in answer["claims"])
            self.assertIn("2026-01-05", claim_text)
            self.assertNotIn("Dana Whitfield", claim_text)
            self.assertEqual(answer.get("alternatives") or [], [])
            packets[mode] = answer
        self.assertEqual(_canonical(packets["sync"]), _canonical(packets["async"]))

    def test_compatible_4h_and_240m_agree_not_contested(self) -> None:
        packets: Dict[str, Mapping] = {}
        for mode in ("sync", "async"):
            calls: List[str] = []
            item = _belief_item(
                "b-atlas-duration",
                DURATION_4H_QUOTE,
                revision="r1",
                standing="contested",
                alternatives=[
                    {
                        "beliefId": "b-atlas-duration-alt",
                        "content": DURATION_240M_QUOTE,
                        "revision": "r-alt",
                        "standing": "contested",
                        "authorPrincipalId": "agent:alt",
                    }
                ],
            )

            def recall(query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
                text = str(query)
                calls.append(text)
                if len(calls) == 1:
                    return _recall_response(text, [item])
                return _recall_response(text, [])

            if mode == "sync":
                answer = _run_sync(recall, QUERY_DURATION)
            else:
                async def arecall(query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
                    return recall(query, *args, **kwargs)

                answer = _run_async(arecall, QUERY_DURATION)
            _assert_general_answer(self, answer)
            self.assertEqual(len(calls), 1, (mode, calls))
            self.assertEqual(answer["calls"].get("recall"), 1)
            self.assertEqual(answer["calls"].get("composition"), 0)
            self.assertEqual(answer.get("outcome"), "supported")
            self.assertEqual(answer.get("stop"), "covered")
            self.assertEqual(answer.get("missing"), [])
            self.assertEqual(answer.get("alternatives") or [], [])
            self.assertTrue(len(answer["claims"]) > 0)
            self.assertTrue(len(answer["sources"]) >= 1)
            for source in answer["sources"]:
                quote = source.get("quote")
                self.assertIn(quote, (DURATION_4H_QUOTE, DURATION_240M_QUOTE))
                _assert_utf8_source(self, source, str(quote), str(quote))
            packets[mode] = answer
        self.assertEqual(_canonical(packets["sync"]), _canonical(packets["async"]))

    def test_contested_4h_and_4d_keeps_two_distinct_cited_sides(self) -> None:
        packets: Dict[str, Mapping] = {}
        for mode in ("sync", "async"):
            calls: List[str] = []
            item = _belief_item(
                "b-atlas-duration",
                DURATION_4H_QUOTE,
                revision="r1",
                standing="contested",
                alternatives=[
                    {
                        "beliefId": "b-atlas-duration-alt",
                        "content": DURATION_4D_QUOTE,
                        "revision": "r-alt",
                        "standing": "contested",
                        "authorPrincipalId": "agent:alt",
                    }
                ],
            )

            def recall(query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
                text = str(query)
                calls.append(text)
                if len(calls) == 1:
                    return _recall_response(text, [item])
                return _recall_response(text, [])

            if mode == "sync":
                answer = _run_sync(recall, QUERY_DURATION)
            else:
                async def arecall(query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
                    return recall(query, *args, **kwargs)

                answer = _run_async(arecall, QUERY_DURATION)
            _assert_general_answer(self, answer)
            self.assertEqual(len(calls), 1, (mode, calls))
            self.assertEqual(answer["calls"].get("recall"), 1)
            self.assertEqual(answer["calls"].get("composition"), 0)
            self.assertEqual(answer.get("outcome"), "contested")
            self.assertEqual(answer.get("stop"), "contested")
            alternatives = answer.get("alternatives") or []
            self.assertEqual(len(alternatives), 2)
            texts = {str(alt.get("text")) for alt in alternatives}
            self.assertEqual(
                {t.strip() for t in texts},
                {DURATION_4H_QUOTE, DURATION_4D_QUOTE},
            )
            support_refs = [ref for alt in alternatives for ref in alt.get("support", [])]
            self.assertEqual(len(set(support_refs)), 2)
            by_ref = {s["ref"]: s for s in answer["sources"]}
            quotes = set()
            for ref in support_refs:
                self.assertIn(ref, by_ref)
                source = by_ref[ref]
                quote = source.get("quote")
                quotes.add(quote)
                _assert_utf8_source(self, source, str(quote), str(quote))
            self.assertEqual(quotes, {DURATION_4H_QUOTE, DURATION_4D_QUOTE})
            packets[mode] = answer
        self.assertEqual(_canonical(packets["sync"]), _canonical(packets["async"]))

    def test_utf8_byte_spans_after_multibyte_prefix(self) -> None:
        packets: Dict[str, Mapping] = {}
        for mode in ("sync", "async"):
            calls: List[str] = []
            item = _evidence_item(
                "ev-atlas-schedule-utf8",
                MULTIBYTE_PARENT,
                DATE_QUOTE,
                revision="r3",
            )

            def recall(query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
                text = str(query)
                calls.append(text)
                if len(calls) == 1:
                    return _recall_response(text, [item])
                return _recall_response(text, [])

            if mode == "sync":
                answer = _run_sync(recall, QUERY_SINGLE)
            else:
                async def arecall(query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
                    return recall(query, *args, **kwargs)

                answer = _run_async(arecall, QUERY_SINGLE)
            _assert_general_answer(self, answer)
            self.assertEqual(len(calls), 1, (mode, calls))
            self.assertEqual(answer["calls"].get("recall"), 1)
            self.assertEqual(answer["calls"].get("composition"), 0)
            self.assertEqual(answer.get("outcome"), "supported")
            self.assertEqual(answer.get("stop"), "covered")
            self.assertEqual(answer.get("missing"), [])
            self.assertEqual(len(answer["sources"]), 1)
            source = answer["sources"][0]
            self.assertEqual(source.get("evidenceId"), "ev-atlas-schedule-utf8")
            self.assertEqual(source.get("revision"), "r3")
            locator = source.get("locator")
            self.assertIsInstance(locator, Mapping)
            self.assertEqual(locator.get("unit"), "utf8_byte")
            self.assertEqual(locator.get("start"), MULTIBYTE_BYTE_OFFSET)
            self.assertNotEqual(locator.get("start"), MULTIBYTE_CHAR_OFFSET)
            self.assertGreater(
                int(locator["start"]),
                MULTIBYTE_CHAR_OFFSET,
                "UTF-8 byte offset must exceed the code-point prefix length",
            )
            self.assertNotEqual(locator.get("start"), 0)
            _assert_utf8_source(
                self,
                source,
                MULTIBYTE_PARENT,
                DATE_QUOTE,
                expected_start=MULTIBYTE_BYTE_OFFSET,
            )
            self.assertEqual(
                MULTIBYTE_PARENT.encode("utf-8")[
                    int(locator["start"]): int(locator["end"])
                ].decode("utf-8"),
                DATE_QUOTE,
            )
            claim_text = " ".join(str(c.get("text", "")) for c in answer["claims"])
            self.assertIn("2026-01-05", claim_text)
            packets[mode] = answer
        self.assertEqual(_canonical(packets["sync"]), _canonical(packets["async"]))


if __name__ == "__main__":
    unittest.main()
