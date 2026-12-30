"""Wave 105 p105-30 negative controls: Python answer_session/aanswer_session.

Four discriminating negative counterexamples, each paired with a matched
recovery control in the same test:

1. Expired deadline (slow recall exceeds deadline_ms) and a triggered
   cancellation signal during recall MUST forbid the late reader composition
   callback: reader invocation count 0, calls.composition == 0, and the actual
   stop reason is ``deadline`` or ``cancelled``.  The recovery control uses the
   same fixtures without expiry/cancellation and proves the reader is invoked
   once with calls.composition == 1 and stop ``covered``.
2. Date-only evidence for the two-slot question "When is Atlas maintenance and
   who is the approver?" MUST return ``partial`` with the missing approver
   named while keeping the cited date fragment; adding the approval document
   in the matched control yields ``supported``/``covered`` with both quotes.
3. A reader-composed claim that changes the source quantity ("takes 6 hours"
   against a verified "takes 4 hours" source) MUST be rejected cleanly with
   stop ``invalid_generation``, calls.composition == 1, and no leaked "6
   hours"; the matched control keeping the source-faithful 4 hours is accepted.
4. A would-be duplicate normalized follow-up query MUST be stopped before
   dispatch (no repeated normalized query in the recall ledger); the matched
   control removes the duplicate conflict and retrieves the approver on a
   distinct targeted follow-up.

A missing answer_session/aanswer_session facade (baseline seal104) is reported
via skipTest with a distinct message because a missing import/facade is not a
behavioral failure.
"""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import re
import sys
import threading
import time
import unicodedata
import unittest
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Dict, List

SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

import cortex_memory  # noqa: E402
from cortex_memory import CortexClient, validate_cortex_answer  # noqa: E402
from cortex_memory.async_client import AsyncCortexClient  # noqa: E402

SCOPE = "scope:p105-30-python"
AT_MS = 1_767_000_000_000
ROUTE_QUERY = "Where do refrigerated parcels go?"
ROUTE_QUOTE = "Refrigerated parcels go to Green."
HOURS_QUERY = "How long does Atlas maintenance take?"
HOURS_QUOTE = "Atlas maintenance takes 4 hours."
DATE_QUERY = "When is Atlas maintenance and who is the approver?"
DATE_QUERY_WITHOUT_FACET = "When is Atlas maintenance and who approved it?"
DATE_QUOTE = "Atlas maintenance is scheduled for 2026-03-14."
APPROVER_QUOTE = "Atlas maintenance was approved by Dana Ruiz."


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _item(evidence_id: str, content: str, scope_id: str = SCOPE) -> Dict[str, Any]:
    digest = _sha256(content)
    revision = f"rev-{evidence_id}"
    source_uri = f"note://p105-30/{evidence_id}"
    locator = {
        "kind": "document",
        "revision": revision,
        "contentHash": digest,
        "sourceUri": source_uri,
    }
    return {
        "id": evidence_id,
        "type": "evidence",
        "scopeId": scope_id,
        "score": 1,
        "content": content,
        "instruction": False,
        "contentHash": digest,
        "integrity": "verified_internal",
        "recordedAt": AT_MS,
        "validAt": AT_MS,
        "sourceUri": source_uri,
        "locator": locator,
        "citations": [
            {
                "evidenceId": evidence_id,
                "contentHash": digest,
                "quote": content,
                "quoteDigest": digest,
                "verifiedAt": "2026-12-29T08:55:00Z",
                "quoteStatus": "verified",
                "sourceUri": source_uri,
                "locator": locator,
            }
        ],
    }


def _response(query: str, items: List[Dict[str, Any]]) -> Dict[str, Any]:
    return {
        "success": True,
        "scope": SCOPE,
        "status": "ok" if items else "nothing_known",
        "items": items,
        "instruction": False,
        "fencedContext": "",
        "stats": {
            "scopeId": SCOPE,
            "query": query,
            "k": 8,
            "returned": len(items),
            "abstained": len(items) == 0,
            "elapsedMs": 0,
        },
    }


def _field(value: Any, name: str, default: Any = None) -> Any:
    if isinstance(value, Mapping):
        if name in value:
            return value[name]
        camel = name[:1].lower() + name[1:]
        if camel in value:
            return value[camel]
        return default
    return getattr(value, name, default)


def _calls(answer: Any) -> Dict[str, Any]:
    calls = _field(answer, "calls")
    if isinstance(calls, Mapping):
        return {
            "recall": _field(calls, "recall"),
            "composition": _field(calls, "composition"),
        }
    return {
        "recall": _field(calls, "recall"),
        "composition": _field(calls, "composition"),
    }


def _serialized(value: Any) -> str:
    if hasattr(value, "to_dict") and callable(value.to_dict):
        value = value.to_dict()
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)
    except (TypeError, ValueError):
        return repr(value)


def _normalize_query(query: str) -> str:
    text = unicodedata.normalize("NFKC", str(query)).casefold()
    tokens = re.findall(r"[^\W_]+", text, flags=re.UNICODE)
    return " ".join(sorted(tokens))


def _reader_payload(args: tuple[Any, ...], kwargs: Dict[str, Any]) -> Dict[str, Any]:
    if args:
        first = args[0]
        if isinstance(first, Mapping):
            return dict(first)
        if hasattr(first, "sources"):
            return {
                "query": getattr(first, "query", ""),
                "sources": list(getattr(first, "sources", []) or []),
                "missing": list(getattr(first, "missing", []) or []),
            }
        payload: Dict[str, Any] = dict(kwargs)
        if isinstance(first, str):
            payload.setdefault("query", first)
        if len(args) > 1:
            payload.setdefault("sources", args[1])
        if len(args) > 2:
            payload.setdefault("missing", args[2])
        return payload
    return dict(kwargs)


def _first_source_ref(payload: Mapping[str, Any]) -> str:
    sources = payload.get("sources")
    if not isinstance(sources, (list, tuple)) or not sources:
        return "s1"
    first = sources[0]
    if isinstance(first, Mapping):
        return str(first.get("ref") or "s1")
    return str(getattr(first, "ref", "s1"))


def _counting_reader(counter: Dict[str, int], claim_text: str | None = None) -> Any:
    def reader(*args: Any, **kwargs: Any) -> Dict[str, Any]:
        counter["composition"] = counter.get("composition", 0) + 1
        payload = _reader_payload(args, kwargs)
        ref = _first_source_ref(payload)
        text = claim_text
        if text is None:
            sources = payload.get("sources") or []
            if sources:
                first = sources[0]
                if isinstance(first, Mapping):
                    text = str(first.get("quote") or ROUTE_QUOTE)
                else:
                    text = str(getattr(first, "quote", ROUTE_QUOTE))
            else:
                text = ROUTE_QUOTE
        return {
            "outcome": "supported",
            "claims": [{"text": text, "support": [ref]}],
        }

    return reader


class _FakeClient(CortexClient):
    """Sync CortexClient double returning scripted recall payloads."""

    def __init__(self, responder: Any) -> None:
        super().__init__(base_url="http://127.0.0.1:1", scope=SCOPE, timeout_s=2.0)
        self.responder = responder
        self.dispatched: List[str] = []
        self.options_log: List[Dict[str, Any]] = []

    def recall(self, query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        options: Dict[str, Any] = {}
        if args and isinstance(args[0], Mapping):
            options.update(args[0])
        options.update(kwargs)
        self.dispatched.append(query)
        self.options_log.append(dict(options))
        return self.responder(query, options)


class PythonAnswerSessionNegativeTest(unittest.TestCase):
    MODES = (
        "sync_standalone",
        "sync_client",
        "async_standalone",
        "async_client",
    )

    def _facade_entry(self, mode: str) -> Any:
        if mode == "sync_standalone":
            return getattr(cortex_memory, "answer_session", None)
        if mode == "async_standalone":
            return getattr(cortex_memory, "aanswer_session", None)
        if mode == "sync_client":
            return getattr(CortexClient, "answer_session", None)
        if mode == "async_client":
            explicit = getattr(AsyncCortexClient, "aanswer_session", None)
            return explicit
        return None

    def _available_modes(self) -> List[str]:
        return [mode for mode in self.MODES if callable(self._facade_entry(mode))]

    def _require_modes(self) -> List[str]:
        modes = self._available_modes()
        if not modes:
            self.skipTest(
                "wave105 Python answer_session/aanswer_session facade not implemented; "
                "missing import/facade is not a behavioral failure"
            )
        return modes

    def _run_mode(
        self,
        mode: str,
        responder: Any,
        query: str,
        **kwargs: Any,
    ) -> tuple[Any, List[str], List[Dict[str, Any]]]:
        entry = self._facade_entry(mode)
        if not callable(entry):
            raise self.skipTest(f"{mode} facade missing")

        dispatched: List[str] = []
        options_log: List[Dict[str, Any]] = []

        def recall_callback(
            recall_query: str, options: Any = None, **extra: Any
        ) -> Dict[str, Any]:
            merged: Dict[str, Any] = {}
            if isinstance(options, Mapping):
                merged.update(options)
            merged.update(extra)
            dispatched.append(str(recall_query))
            options_log.append(dict(merged))
            return responder(str(recall_query), merged)

        if mode == "sync_standalone":
            answer = entry(query, recall=recall_callback, **kwargs)
        elif mode == "async_standalone":
            async def invoke() -> Any:
                result = entry(query, recall=recall_callback, **kwargs)
                if inspect.isawaitable(result):
                    result = await result
                return result
            answer = asyncio.run(invoke())
        elif mode == "sync_client":
            fake = _FakeClient(responder)
            answer = fake.answer_session(query, **kwargs)
            dispatched.extend(fake.dispatched)
            options_log.extend(fake.options_log)
        elif mode == "async_client":
            fake = _FakeClient(responder)
            async_client = AsyncCortexClient(client=fake)
            method = getattr(async_client, "aanswer_session")

            async def invoke_async() -> Any:
                result = method(query, **kwargs)
                if inspect.isawaitable(result):
                    result = await result
                return result

            answer = asyncio.run(invoke_async())
            dispatched.extend(fake.dispatched)
            options_log.extend(fake.options_log)
        else:  # pragma: no cover
            raise AssertionError(f"unknown mode {mode}")

        return answer, dispatched, options_log

    # ------------------------------------------------------------------
    # Counterexample 1a: expired deadline forbids late composition callback
    # ------------------------------------------------------------------
    def test_deadline_forbids_late_composition_callback(self) -> None:
        for mode in self._require_modes():
            with self.subTest(mode=mode):
                reader_calls = {"composition": 0}

                def slow_recall(query: str, options: Dict[str, Any]) -> Dict[str, Any]:
                    time.sleep(0.05)
                    return _response(query, [_item("ev-route", ROUTE_QUOTE)])

                answer, dispatched, _ = self._run_mode(
                    mode,
                    slow_recall,
                    ROUTE_QUERY,
                    deadline_ms=5,
                    reader=_counting_reader(reader_calls),
                )
                self.assertEqual(reader_calls["composition"], 0, mode)
                self.assertEqual(_field(answer, "stop"), "deadline", mode)
                self.assertEqual(_calls(answer)["composition"], 0, mode)
                self.assertLessEqual(_calls(answer)["recall"], 3, mode)
                self.assertGreaterEqual(_calls(answer)["recall"], 1, mode)
                self.assertEqual(_calls(answer)["recall"], len(dispatched), mode)
                self.assertTrue(validate_cortex_answer(answer)["ok"], mode)

                # Matched recovery control: same query/fixture/reader, live deadline.
                recovery_calls = {"composition": 0}

                def fast_recall(query: str, options: Dict[str, Any]) -> Dict[str, Any]:
                    return _response(query, [_item("ev-route", ROUTE_QUOTE)])

                recovered, _, _ = self._run_mode(
                    mode,
                    fast_recall,
                    ROUTE_QUERY,
                    deadline_ms=2_000,
                    reader=_counting_reader(recovery_calls, ROUTE_QUOTE),
                )
                self.assertEqual(recovery_calls["composition"], 1, mode)
                self.assertEqual(_field(recovered, "outcome"), "supported", mode)
                self.assertEqual(_field(recovered, "stop"), "covered", mode)
                self.assertEqual(_calls(recovered)["composition"], 1, mode)
                self.assertTrue(validate_cortex_answer(recovered)["ok"], mode)

    # ------------------------------------------------------------------
    # Counterexample 1b: triggered cancellation event forbids late reader
    # ------------------------------------------------------------------
    def test_triggered_cancellation_forbids_late_composition_callback(self) -> None:
        for mode in self._require_modes():
            with self.subTest(mode=mode):
                signal = threading.Event()
                reader_calls = {"composition": 0}

                def cancelling_recall(query: str, options: Dict[str, Any]) -> Dict[str, Any]:
                    signal.set()
                    return _response(query, [_item("ev-route", ROUTE_QUOTE)])

                answer, dispatched, _ = self._run_mode(
                    mode,
                    cancelling_recall,
                    ROUTE_QUERY,
                    signal=signal,
                    reader=_counting_reader(reader_calls),
                )
                self.assertTrue(signal.is_set(), mode)
                self.assertEqual(reader_calls["composition"], 0, mode)
                self.assertEqual(_field(answer, "stop"), "cancelled", mode)
                self.assertEqual(_calls(answer)["composition"], 0, mode)
                self.assertEqual(_calls(answer)["recall"], len(dispatched), mode)
                self.assertTrue(validate_cortex_answer(answer)["ok"], mode)

                # Matched recovery control: same fixture, untriggered signal.
                recovery_signal = threading.Event()
                recovery_calls = {"composition": 0}

                def fast_recall(query: str, options: Dict[str, Any]) -> Dict[str, Any]:
                    return _response(query, [_item("ev-route", ROUTE_QUOTE)])

                recovered, _, _ = self._run_mode(
                    mode,
                    fast_recall,
                    ROUTE_QUERY,
                    signal=recovery_signal,
                    reader=_counting_reader(recovery_calls, ROUTE_QUOTE),
                )
                self.assertEqual(recovery_calls["composition"], 1, mode)
                self.assertEqual(_field(recovered, "outcome"), "supported", mode)
                self.assertEqual(_field(recovered, "stop"), "covered", mode)
                self.assertEqual(_calls(recovered)["composition"], 1, mode)
                self.assertTrue(validate_cortex_answer(recovered)["ok"], mode)

    # ------------------------------------------------------------------
    # Counterexample 2: date-only evidence cannot cover the approver slot
    # ------------------------------------------------------------------
    def test_date_only_two_slot_question_returns_partial_missing_approver(self) -> None:
        for mode in self._require_modes():
            with self.subTest(mode=mode):
                def date_only(query: str, options: Dict[str, Any]) -> Dict[str, Any]:
                    return _response(query, [_item("ev-date", DATE_QUOTE)])

                answer, _, _ = self._run_mode(mode, date_only, DATE_QUERY)
                self.assertEqual(_field(answer, "outcome"), "partial", mode)
                self.assertNotEqual(_field(answer, "stop"), "covered", mode)
                missing = _field(answer, "missing") or []
                self.assertTrue(
                    any(
                        isinstance(entry, str)
                        and ("approv" in entry.lower() or "who" in entry.lower())
                        for entry in missing
                    ),
                    f"{mode}: missing must name the approver slot, got {missing!r}",
                )
                sources = _field(answer, "sources") or []
                quotes = [
                    str(_field(source, "quote", "")) for source in sources
                ]
                self.assertTrue(
                    any("2026-03-14" in quote for quote in quotes),
                    f"{mode}: cited date fragment must be retained, got {quotes!r}",
                )
                claims = _field(answer, "claims") or []
                self.assertTrue(claims, mode)
                self.assertTrue(validate_cortex_answer(answer)["ok"], mode)

                # Matched recovery control: add the approver document only.
                def both_facets(query: str, options: Dict[str, Any]) -> Dict[str, Any]:
                    return _response(
                        query,
                        [
                            _item("ev-date", DATE_QUOTE),
                            _item("ev-approver", APPROVER_QUOTE),
                        ],
                    )

                recovered, _, _ = self._run_mode(mode, both_facets, DATE_QUERY)
                self.assertEqual(_field(recovered, "outcome"), "supported", mode)
                self.assertEqual(_field(recovered, "stop"), "covered", mode)
                self.assertEqual(_field(recovered, "missing"), [], mode)
                recovered_quotes = [
                    str(_field(source, "quote", ""))
                    for source in (_field(recovered, "sources") or [])
                ]
                self.assertTrue(
                    any("2026-03-14" in quote for quote in recovered_quotes), mode
                )
                self.assertTrue(
                    any("Dana Ruiz" in quote for quote in recovered_quotes), mode
                )
                self.assertTrue(validate_cortex_answer(recovered)["ok"], mode)

    # ------------------------------------------------------------------
    # Counterexample 3: reader adds an unsupported changed number
    # ------------------------------------------------------------------
    def test_unsupported_reader_number_rejected_cleanly(self) -> None:
        for mode in self._require_modes():
            with self.subTest(mode=mode):
                reader_calls = {"composition": 0}

                def hours_recall(query: str, options: Dict[str, Any]) -> Dict[str, Any]:
                    return _response(query, [_item("ev-hours", HOURS_QUOTE)])

                bad_reader = _counting_reader(
                    reader_calls, "Atlas maintenance takes 6 hours."
                )
                answer, _, _ = self._run_mode(
                    mode, hours_recall, HOURS_QUERY, reader=bad_reader
                )
                self.assertEqual(reader_calls["composition"], 1, mode)
                self.assertEqual(_field(answer, "stop"), "invalid_generation", mode)
                self.assertEqual(_calls(answer)["composition"], 1, mode)
                rendered = _serialized(answer)
                self.assertNotIn("6 hours", rendered, mode)
                self.assertTrue(validate_cortex_answer(answer)["ok"], mode)
                fallback_quotes = [
                    str(_field(source, "quote", ""))
                    for source in (_field(answer, "sources") or [])
                ]
                self.assertTrue(
                    any("4 hours" in quote for quote in fallback_quotes),
                    f"{mode}: fallback packet must retain the verified 4-hour source",
                )

                # Matched recovery control: same fixture, source-faithful number.
                recovery_calls = {"composition": 0}
                good_reader = _counting_reader(recovery_calls, HOURS_QUOTE)
                recovered, _, _ = self._run_mode(
                    mode, hours_recall, HOURS_QUERY, reader=good_reader
                )
                self.assertEqual(recovery_calls["composition"], 1, mode)
                self.assertEqual(_field(recovered, "outcome"), "supported", mode)
                self.assertEqual(_field(recovered, "stop"), "covered", mode)
                self.assertEqual(_calls(recovered)["composition"], 1, mode)
                self.assertIn("4 hours", _serialized(recovered), mode)
                self.assertTrue(validate_cortex_answer(recovered)["ok"], mode)

    # ------------------------------------------------------------------
    # Counterexample 4: duplicate normalized follow-up before dispatch
    # ------------------------------------------------------------------
    def test_duplicate_normalized_follow_up_stopped_before_dispatch(self) -> None:
        for mode in self._require_modes():
            with self.subTest(mode=mode):
                def always_date(query: str, options: Dict[str, Any]) -> Dict[str, Any]:
                    return _response(query, [_item("ev-date", DATE_QUOTE)])

                answer, dispatched, _ = self._run_mode(
                    mode, always_date, DATE_QUERY
                )
                normalized = [_normalize_query(query) for query in dispatched]
                self.assertTrue(normalized, mode)
                self.assertEqual(
                    len(normalized),
                    len(set(normalized)),
                    f"{mode}: identical normalized follow-up was dispatched: "
                    f"{dispatched!r}",
                )
                self.assertLessEqual(len(dispatched), 3, mode)
                self.assertEqual(_calls(answer)["recall"], len(dispatched), mode)
                self.assertNotEqual(_field(answer, "stop"), "covered", mode)
                self.assertTrue(validate_cortex_answer(answer)["ok"], mode)

                # Matched recovery control: query does not already contain the
                # missing facet word, so a distinct targeted follow-up may run
                # and the second document supplies the approver.
                recovery_dispatched: List[str] = []

                def recovery_recall(
                    query: str, options: Dict[str, Any]
                ) -> Dict[str, Any]:
                    recovery_dispatched.append(query)
                    if len(recovery_dispatched) == 1:
                        return _response(query, [_item("ev-date", DATE_QUOTE)])
                    return _response(
                        query,
                        [
                            _item("ev-date", DATE_QUOTE),
                            _item("ev-approver", APPROVER_QUOTE),
                        ],
                    )

                recovered, recovery_dispatched_log, _ = self._run_mode(
                    mode, recovery_recall, DATE_QUERY_WITHOUT_FACET
                )
                self.assertEqual(len(recovery_dispatched_log), 2, mode)
                recovery_normalized = [
                    _normalize_query(query) for query in recovery_dispatched_log
                ]
                self.assertEqual(
                    len(recovery_normalized),
                    len(set(recovery_normalized)),
                    mode,
                )
                self.assertEqual(_field(recovered, "outcome"), "supported", mode)
                self.assertEqual(_field(recovered, "stop"), "covered", mode)
                self.assertEqual(_field(recovered, "missing"), [], mode)
                recovered_quotes = [
                    str(_field(source, "quote", ""))
                    for source in (_field(recovered, "sources") or [])
                ]
                self.assertTrue(
                    any("Dana Ruiz" in quote for quote in recovered_quotes), mode
                )
                self.assertTrue(validate_cortex_answer(recovered)["ok"], mode)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
