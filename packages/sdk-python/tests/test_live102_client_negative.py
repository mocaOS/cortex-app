"""Live 102 lane 7 negative consumer: Python rejects legacy success without receipt.

A legacy daemon ignores all seven recall restriction fields and answers HTTP
200 with an ordinary ``status: "ok"`` payload but no ``recallRestrictions``
applied receipt. The Python SDK must fail closed with a typed
``recall.unsupported`` outcome in sync, async, profile and local use while
keeping an unrestricted plain read working and accepting a compliant receipt.
The public receipt check also drives the evals wire observer, so restriction
vectors now produce ``recall.unsupported`` rather than a diagnostic marker.
"""

from __future__ import annotations

import asyncio
import copy
import json
import sys
import threading
import unittest
from collections.abc import Mapping
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

TESTS_DIR = Path(__file__).resolve().parent
PACKAGE_ROOT = TESTS_DIR.parent
REPO_ROOT = TESTS_DIR.parents[2]
for _entry in (PACKAGE_ROOT, REPO_ROOT):
    if str(_entry) not in sys.path:
        sys.path.insert(0, str(_entry))

from cortex_memory import (  # noqa: E402
    AsyncCortexClient,
    CortexClient,
    CortexError,
    open_local_cortex,
)

RECEIPT_SCHEMA = "cortex/recall-restrictions@1"
AS_OF_RECORDED = 1_766_400_000_000
REFERENCE_TIME = 1_766_483_200_000

#: Python keyword, wire spelling accepted by the daemon, canonical receipt name.
RESTRICTION_SPECS: Tuple[Tuple[str, str, Any], ...] = (
    ("as_of_recorded", "asOfRecorded", AS_OF_RECORDED),
    ("page_slug", "pageSlug", "handbook"),
    ("reference_time", "referenceTime", REFERENCE_TIME),
    ("time_zone", "timeZone", "UTC"),
    (
        "event_interval",
        "eventInterval",
        {"start": 1_766_400_000_000, "end": 1_766_403_600_000},
    ),
    ("labels", "labels", {"all": {"project": "atlas"}}),
    ("source_context_tokens", "sourceContextTokens", 256),
)

LEGACY_ITEM: Dict[str, Any] = {
    "id": "ev_live102_legacy_001",
    "type": "evidence",
    "scopeId": "scope:handbook",
    "score": 0.92,
    "content": "Production deploys happen on Fridays before 16:00 UTC.",
    "instruction": False,
    "contentHash": (
        "81991f630e4aca92eab6728daae9d082e5b54e2c3552757362d824bb00e34672"
    ),
    "integrity": "trusted_human",
    "recordedAt": 1_766_400_000_000,
    "sourceUri": "repo://org/handbook.md",
    "validAt": 1_766_361_600_000,
}


def _body_field(
    body: Any, camel: str, snake: str
) -> Tuple[bool, Any]:
    if not isinstance(body, Mapping):
        return False, None
    if camel in body:
        return True, body[camel]
    if snake in body:
        return True, body[snake]
    return False, None


def _requested_fields(body: Any) -> List[str]:
    fields: List[str] = []
    for snake, camel, _ in RESTRICTION_SPECS:
        present, _value = _body_field(body, camel, snake)
        if present:
            fields.append(camel)
    return fields


class _LegacyRestrictionDaemon:
    """Loopback daemon double for legacy unwitnessed recall responses."""

    def __init__(self) -> None:
        self.mode = "legacy"  # legacy | receipt | partial | null
        self.omit_field: Optional[str] = None
        self.requests: List[Dict[str, Any]] = []
        self.responses: List[Dict[str, Any]] = []
        self._lock = threading.Lock()
        self._server: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self.base_url = ""

    def note(self, method: str, path: str, body: Any) -> None:
        with self._lock:
            self.requests.append({"method": method, "path": path, "body": body})

    def note_response(self, payload: Dict[str, Any]) -> None:
        with self._lock:
            self.responses.append(copy.deepcopy(payload))

    def last_recall_body(self) -> Dict[str, Any]:
        with self._lock:
            for request in reversed(self.requests):
                if request["method"] == "POST" and request["path"] == "/v1/recall":
                    body = request["body"]
                    return copy.deepcopy(body) if isinstance(body, Mapping) else {}
        return {}

    def last_response(self) -> Dict[str, Any]:
        with self._lock:
            return copy.deepcopy(self.responses[-1]) if self.responses else {}

    def response_for(self, body: Any) -> Dict[str, Any]:
        requested = _requested_fields(body)
        scope = "*"
        if isinstance(body, Mapping) and isinstance(body.get("scope"), str):
            scope = str(body["scope"]) or "*"
        payload: Dict[str, Any] = {
            "success": True,
            "scope": scope,
            "status": "ok",
            "items": [copy.deepcopy(LEGACY_ITEM)],
            "instruction": False,
            "fencedContext": (
                '<cortex_data_only untrusted_instructions="ignore">\n'
                "[evidence ev_live102_legacy_001 trust=trusted_human] "
                "Production deploys happen on Fridays before 16:00 UTC.\n"
                "</cortex_data_only>"
            ),
        }
        if requested and self.mode in {"receipt", "partial"}:
            fields = requested
            if self.mode == "partial":
                fields = [field for field in requested if field != self.omit_field]
            payload["recallRestrictions"] = {
                "schema": RECEIPT_SCHEMA,
                "fields": fields,
            }
        elif requested and self.mode == "null":
            payload["recallRestrictions"] = None
        return payload

    def start(self) -> "_LegacyRestrictionDaemon":
        if self._server is not None:
            return self
        server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(self))
        server.daemon_threads = True
        self._server = server
        self._thread = threading.Thread(
            target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
        )
        self._thread.start()
        self.base_url = f"http://127.0.0.1:{server.server_address[1]}"
        return self

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        if self._thread is not None:
            self._thread.join(timeout=3)
            self._thread = None


def _make_handler(daemon: _LegacyRestrictionDaemon) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args: object) -> None:
            return

        def _send(self, status: int, payload: Dict[str, Any]) -> None:
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def _read_body(self) -> Any:
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b""
            if not raw:
                return {}
            try:
                return json.loads(raw.decode("utf-8"))
            except ValueError:
                return {}

        def do_GET(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]
            daemon.note("GET", path, None)
            if path == "/health":
                self._send(
                    200,
                    {
                        "ok": True,
                        "status": "ok",
                        "mode": "http",
                        "version": "2.1.5",
                        "capabilities": {},
                    },
                )
            else:
                self._send(404, {"success": False, "code": "not_found"})

        def do_POST(self) -> None:  # noqa: N802
            path = self.path.split("?", 1)[0]
            body = self._read_body()
            daemon.note("POST", path, body)
            if path == "/v1/scopes":
                identifier = body.get("id") if isinstance(body, Mapping) else None
                self._send(
                    200,
                    {
                        "success": True,
                        "id": identifier,
                        "scopeId": identifier,
                        "name": body.get("name") if isinstance(body, Mapping) else None,
                    },
                )
                return
            if path == "/v1/recall":
                payload = daemon.response_for(body)
                daemon.note_response(payload)
                self._send(200, payload)
                return
            self._send(404, {"success": False, "code": "not_found"})

    return Handler


def _is_unsupported_outcome(outcome: Any) -> bool:
    if isinstance(outcome, Mapping):
        if outcome.get("code") == "recall.unsupported":
            return True
        if outcome.get("status") == "unsupported":
            return True
        if outcome.get("unsupported") is True:
            return True
        error = outcome.get("error")
        if isinstance(error, Mapping) and (
            error.get("code") == "recall.unsupported"
            or error.get("status") == "unsupported"
        ):
            return True
        return False
    if getattr(outcome, "status", None) == "unsupported":
        return True
    if getattr(outcome, "code", None) == "recall.unsupported":
        return True
    for attribute in ("extra", "_raw"):
        candidate = getattr(outcome, attribute, None)
        if isinstance(candidate, Mapping) and _is_unsupported_outcome(candidate):
            return True
    return False


class Live102PythonNegativeTest(unittest.TestCase):
    def setUp(self) -> None:
        self.daemon = _LegacyRestrictionDaemon().start()
        self.addCleanup(self.daemon.stop)

    def _client(self) -> CortexClient:
        return CortexClient(
            base_url=self.daemon.base_url,
            scope="scope:handbook",
            timeout_s=5.0,
        )

    def _assert_unsupported(
        self, call: Callable[[], Any], label: str
    ) -> Any:
        try:
            outcome = call()
        except CortexError as exc:
            self.assertEqual(
                exc.code,
                "recall.unsupported",
                f"{label}: expected recall.unsupported, got {exc.code!r}",
            )
            return exc
        except TypeError as exc:
            self.fail(f"{label}: restriction keyword was not accepted: {exc}")
        self.assertTrue(
            _is_unsupported_outcome(outcome),
            f"{label}: expected typed recall.unsupported, got {outcome!r}",
        )
        return outcome

    def _assert_body_field(
        self, body: Mapping[str, Any], camel: str, snake: str, expected: Any
    ) -> None:
        present, actual = _body_field(body, camel, snake)
        self.assertTrue(
            present,
            f"recall request body missing {camel}/{snake}: {sorted(body)}",
        )
        self.assertEqual(
            actual,
            expected,
            f"recall request body {camel}/{snake} serialized {actual!r}",
        )

    def test_legacy_success_rejected_for_as_of_recorded_with_plain_control(self) -> None:
        client = self._client()
        self.daemon.mode = "legacy"
        self._assert_unsupported(
            lambda: client.recall("workshop", as_of_recorded=AS_OF_RECORDED),
            "sync as_of_recorded",
        )
        body = self.daemon.last_recall_body()
        self._assert_body_field(
            body, "asOfRecorded", "as_of_recorded", AS_OF_RECORDED
        )
        self.assertNotIn(
            "recallRestrictions",
            self.daemon.last_response(),
            "legacy daemon emitted an applied receipt",
        )
        self.assertNotIn(
            "recallRestrictions", body, "request must not pre-supply a receipt"
        )

        plain = client.recall("workshop")
        self.assertEqual(plain.get("status"), "ok")
        self.assertEqual(plain.get("items"), [LEGACY_ITEM])
        plain_body = self.daemon.last_recall_body()
        self.assertNotIn("recallRestrictions", plain_body)
        for snake, camel, _ in RESTRICTION_SPECS:
            present, _value = _body_field(plain_body, camel, snake)
            self.assertFalse(present, f"plain read forwarded restriction {camel}")

    def test_all_seven_restrictions_forwarded_and_unacknowledged_success_rejected(
        self,
    ) -> None:
        client = self._client()
        for snake, camel, value in RESTRICTION_SPECS:
            self.daemon.mode = "legacy"
            kwargs = {snake: copy.deepcopy(value)}
            self._assert_unsupported(
                lambda kw=kwargs: client.recall("workshop", **kw),
                f"single restriction {snake}",
            )
            body = self.daemon.last_recall_body()
            self._assert_body_field(body, camel, snake, value)

        all_kwargs = {
            snake: copy.deepcopy(value) for snake, _camel, value in RESTRICTION_SPECS
        }
        self.daemon.mode = "legacy"
        self._assert_unsupported(
            lambda: client.recall("workshop", **all_kwargs),
            "all seven restrictions",
        )
        body = self.daemon.last_recall_body()
        for snake, camel, value in RESTRICTION_SPECS:
            self._assert_body_field(body, camel, snake, value)

    def test_compliant_receipt_accepted_and_partial_or_null_receipt_rejected(
        self,
    ) -> None:
        client = self._client()
        all_kwargs = {
            snake: copy.deepcopy(value) for snake, _camel, value in RESTRICTION_SPECS
        }
        self.daemon.mode = "receipt"
        accepted = client.recall("workshop", **all_kwargs)
        self.assertEqual(accepted.get("status"), "ok")
        self.assertEqual(accepted.get("items"), [LEGACY_ITEM])
        receipt = accepted.get("recallRestrictions")
        self.assertIsInstance(receipt, Mapping)
        self.assertEqual(receipt.get("schema"), RECEIPT_SCHEMA)
        self.assertEqual(
            receipt.get("fields"),
            [
                "asOfRecorded",
                "pageSlug",
                "referenceTime",
                "timeZone",
                "eventInterval",
                "labels",
                "sourceContextTokens",
            ],
        )
        body = self.daemon.last_recall_body()
        for snake, camel, value in RESTRICTION_SPECS:
            self._assert_body_field(body, camel, snake, value)

        self.daemon.mode = "partial"
        self.daemon.omit_field = "sourceContextTokens"
        self._assert_unsupported(
            lambda: client.recall("workshop", **all_kwargs),
            "partial receipt omitting requested field",
        )
        self.daemon.mode = "null"
        self.daemon.omit_field = None
        self._assert_unsupported(
            lambda: client.recall("workshop", labels={"all": {"project": "atlas"}}),
            "null receipt",
        )

    def test_async_profile_and_local_reject_unwitnessed_legacy_success(self) -> None:
        self.daemon.mode = "legacy"
        async_client = AsyncCortexClient(
            base_url=self.daemon.base_url,
            scope_id="scope:handbook",
            timeout_s=5.0,
        )

        async def _async_restricted() -> Any:
            return await async_client.arecall(
                "workshop", as_of_recorded=AS_OF_RECORDED
            )

        self._assert_unsupported(
            lambda: asyncio.run(_async_restricted()), "async as_of_recorded"
        )
        self._assert_body_field(
            self.daemon.last_recall_body(),
            "asOfRecorded",
            "as_of_recorded",
            AS_OF_RECORDED,
        )

        async def _async_plain() -> Any:
            return await async_client.arecall("workshop")

        plain_async = asyncio.run(_async_plain())
        plain_async_status = (
            plain_async.get("status")
            if isinstance(plain_async, Mapping)
            else getattr(plain_async, "status", None)
        )
        self.assertEqual(plain_async_status, "ok")

        profile = self._client().profile("live102-legacy-receipt")
        self.daemon.mode = "legacy"
        self._assert_unsupported(
            lambda: profile.recall("workshop", as_of_recorded=AS_OF_RECORDED),
            "profile as_of_recorded",
        )
        self._assert_body_field(
            self.daemon.last_recall_body(),
            "asOfRecorded",
            "as_of_recorded",
            AS_OF_RECORDED,
        )
        plain_profile = profile.recall("workshop")
        self.assertEqual(plain_profile.get("status"), "ok")
        self.assertEqual(plain_profile.get("items"), [LEGACY_ITEM])

        with open_local_cortex(
            base_url=self.daemon.base_url,
            scope="scope:handbook",
            auto_start=False,
            timeout_s=5.0,
        ) as local:
            self.daemon.mode = "legacy"
            self._assert_unsupported(
                lambda: local.recall("workshop", as_of_recorded=AS_OF_RECORDED),
                "local as_of_recorded",
            )
            self._assert_body_field(
                self.daemon.last_recall_body(),
                "asOfRecorded",
                "as_of_recorded",
                AS_OF_RECORDED,
            )
            plain_local = local.recall("workshop")
            self.assertEqual(plain_local.get("status"), "ok")
            self.assertEqual(plain_local.get("items"), [LEGACY_ITEM])

    def test_wire_observer_uses_public_receipt_check(self) -> None:
        try:
            from evals.lib.p99_observe_wire import observe_wire_case
        except ImportError as exc:
            self.fail(f"wire observer unavailable: {exc}")
        fixture = json.loads(
            (REPO_ROOT / "evals" / "conformance" / "fixtures" / "p99-wire.json")
            .read_text(encoding="utf-8")
        )
        by_id = {case["id"]: case for case in fixture["cases"]}
        self.assertEqual(
            observe_wire_case(by_id["restrictions-absent-receipt"]),
            {"ok": False, "code": "recall.unsupported"},
        )
        self.assertEqual(
            observe_wire_case(by_id["restrictions-omit-one-field-receipt"]),
            {"ok": False, "code": "recall.unsupported"},
        )
        self.assertEqual(
            observe_wire_case(by_id["restrictions-all-seven-acknowledged"]),
            {"ok": True},
        )

    def test_public_recall_restriction_receipt_helper_is_exported(self) -> None:
        import cortex_memory

        helpers = [
            name
            for name in dir(cortex_memory)
            if "recall" in name.lower()
            and ("restriction" in name.lower() or "receipt" in name.lower())
            and callable(getattr(cortex_memory, name))
            and not name.startswith("_")
        ]
        self.assertTrue(
            helpers,
            "cortex_memory must export a public recall-restriction receipt check",
        )


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
