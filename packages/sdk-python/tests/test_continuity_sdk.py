"""Wave 54 §6.1 Python SDK continuity HTTP methods (stdlib-only).

Covers exact camelCase routes/bodies, response normalization, rejected outcome
handling and typed ``unsupported`` degradation against a legacy daemon (404 and
capability payloads with schema mismatch / missing capability).
"""

from __future__ import annotations

import copy
import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

TESTS_DIR = Path(__file__).resolve().parent
PACKAGE_ROOT = TESTS_DIR.parent
for _entry in (TESTS_DIR, PACKAGE_ROOT):
    if str(_entry) not in sys.path:
        sys.path.insert(0, str(_entry))

from cortex_memory import (  # noqa: E402
    CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS,
    CONTINUITY_EVENT_TYPES,
    CONTINUITY_FEEDBACK_KINDS,
    CONTINUITY_ROUTES,
    CONTINUITY_SCHEMA,
    CortexClient,
    continuity_capabilities_v1,
    continuity_unsupported,
    negotiate_continuity_capabilities,
)
from w52_legacy_daemon import LegacyDaemonDouble  # noqa: E402

SCOPE = "scope-workshop"
SESSION = "sess_p54_v1_workshop"
CLOCK = 1_800_000_000_000
CAPTURE_COMMITMENT = "a" * 64
CONTENT_HASH = "b" * 64


def checkpoint() -> Dict[str, Any]:
    return {
        "schema": CONTINUITY_SCHEMA,
        "checkpointId": "chk_py_0001",
        "scopeId": SCOPE,
        "sessionId": SESSION,
        "turnId": "turn_py_0001",
        "sender": "alice",
        "recipient": "bob",
        "sequence": 1,
        "priorSequence": 0,
        "sourceRefs": [
            {
                "scopeId": SCOPE,
                "evidenceId": "ev_handbook_workshop_hours",
                "contentHash": CONTENT_HASH,
                "beliefId": "bel_workshop_default_hours",
            }
        ],
        "unresolvedSettings": ["workshop.project_b_allocation"],
        "lastAcknowledgedRevision": None,
        "actor": "alice",
        "createdAt": CLOCK - 10_000,
        "captureCommitment": None,
        "signature": "c" * 128,
    }


def append_request() -> Dict[str, Any]:
    return {"schema": CONTINUITY_SCHEMA, "checkpoint": checkpoint()}


def resume_request() -> Dict[str, Any]:
    return {
        "schema": CONTINUITY_SCHEMA,
        "scopeId": SCOPE,
        "sessionId": SESSION,
        "principal": "bob",
        "recipient": "bob",
        "cursor": None,
        "now": CLOCK,
    }


def acknowledge_request(delivered: bool = True) -> Dict[str, Any]:
    return {
        "schema": CONTINUITY_SCHEMA,
        "scopeId": SCOPE,
        "sessionId": SESSION,
        "principal": "bob",
        "recipient": "bob",
        "revision": 1,
        "delivered": delivered,
        "now": CLOCK,
    }


def feedback_request() -> Dict[str, Any]:
    return {
        "schema": CONTINUITY_SCHEMA,
        "principal": "bob",
        "event": {
            "schema": CONTINUITY_SCHEMA,
            "scopeId": SCOPE,
            "sessionId": SESSION,
            "turnId": "turn_py_0002",
            "issuer": "bob",
            "kind": "outdated",
            "target": {
                "scopeId": SCOPE,
                "evidenceId": "ev_grant_project_a_four_hours",
                "contentHash": CONTENT_HASH,
                "beliefId": "bel_project_a_grant",
            },
            "createdAt": CLOCK - 500,
        },
    }


def delete_capture_request() -> Dict[str, Any]:
    return {
        "schema": CONTINUITY_SCHEMA,
        "scopeId": SCOPE,
        "sessionId": "sess_p54_capture",
        "turnId": "turn_p54_capture",
        "sender": "alice",
        "principal": "alice",
        "now": CLOCK,
    }


class ContinuityDaemonDouble:
    """Loopback continuity-v1 daemon with explicit response modes."""

    def __init__(self) -> None:
        self.requests: List[Dict[str, Any]] = []
        self._lock = threading.Lock()
        self._server: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self.base_url = ""
        self.capabilities_mode = "ok"  # ok | schema_mismatch | missing_capability
        self.append_mode = "ok"  # ok | conflict

    def note(self, method: str, path: str, body: Any, headers: Dict[str, str]) -> None:
        with self._lock:
            self.requests.append(
                {"method": method, "path": path, "body": copy.deepcopy(body), "headers": headers}
            )

    def calls(self, path: Optional[str] = None) -> List[Dict[str, Any]]:
        with self._lock:
            return [r for r in self.requests if path is None or r["path"] == path]

    def start(self) -> "ContinuityDaemonDouble":
        if self._server is not None:
            return self
        server = ThreadingHTTPServer(("127.0.0.1", 0), _ContinuityHandler)
        server.daemon_threads = True
        server.double = self  # type: ignore[attr-defined]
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

    def __enter__(self) -> "ContinuityDaemonDouble":
        return self.start()

    def __exit__(self, *exc_info: object) -> bool:
        self.stop()
        return False


class _ContinuityHandler(BaseHTTPRequestHandler):
    server_version = "ContinuityDouble/1"
    protocol_version = "HTTP/1.1"

    def log_message(self, *args: object) -> None:
        return

    @property
    def double(self) -> ContinuityDaemonDouble:
        return self.server.double  # type: ignore[attr-defined,no-any-return]

    def _read_body(self) -> Any:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except ValueError:
            return None

    def _send(self, status: int, payload: Any) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")

    def _handle(self, method: str) -> None:
        route = urlparse(self.path).path
        body = self._read_body()
        headers = {key.lower(): value for key, value in self.headers.items()}
        self.double.note(method, route, body, headers)

        if method == "GET" and route == "/health":
            self._send(
                200,
                {
                    "ok": True,
                    "version": "2.3.0",
                    "capabilities": {
                        "tier": "basic",
                        "continuity": continuity_capabilities_v1(capture=False),
                    },
                },
            )
            return

        if method == "GET" and route == "/v1/continuity/capabilities":
            if self.double.capabilities_mode == "schema_mismatch":
                self._send(
                    200,
                    {
                        "schema": "cortex/continuity@0",
                        "events": list(CONTINUITY_EVENT_TYPES),
                        "capture": False,
                        "maxRevalidationCheckpoints": 32,
                    },
                )
                return
            if self.double.capabilities_mode == "missing_capability":
                self._send(
                    200,
                    {
                        "schema": CONTINUITY_SCHEMA,
                        "events": ["checkpoint.append"],
                        "capture": False,
                        "maxRevalidationCheckpoints": 32,
                    },
                )
                return
            caps = continuity_capabilities_v1(capture=False)
            self._send(
                200,
                {
                    "success": True,
                    "status": "ok",
                    "capabilities": caps,
                    **caps,
                },
            )
            return

        if method == "POST" and route == "/v1/continuity/append":
            if self.double.append_mode == "conflict":
                self._send(
                    409,
                    {
                        "success": False,
                        "status": "rejected",
                        "code": "continuity.payload_conflict",
                        "error": "continuity.payload_conflict: changed payload",
                        "message": "changed payload",
                        "retryable": False,
                        "details": {"key": "dedupe-key"},
                    },
                )
                return
            result = {
                "ack": {
                    "schema": CONTINUITY_SCHEMA,
                    "key": "dedupe-key",
                    "scopeId": SCOPE,
                    "sessionId": SESSION,
                    "turnId": "turn_py_0001",
                    "sender": "alice",
                    "recipient": "bob",
                    "sequence": 1,
                    "revision": 1,
                    "contentHash": CONTENT_HASH,
                    "acceptedAt": CLOCK,
                },
                "duplicate": False,
            }
            self._send(200, {"success": True, "status": "ok", "result": result})
            return

        if method == "POST" and route == "/v1/continuity/resume":
            result = {
                "schema": CONTINUITY_SCHEMA,
                "scopeId": SCOPE,
                "sessionId": SESSION,
                "recipient": "bob",
                "headRevision": 1,
                "acknowledgedRevision": 0,
                "acknowledgedCursor": None,
                "revalidation": {
                    "required": True,
                    "reason": "missing_cursor",
                    "bounded": True,
                },
                "truncated": False,
                "checkpoints": [checkpoint()],
                "unresolvedSettings": ["workshop.project_b_allocation"],
            }
            self._send(200, {"result": result})
            return

        if method == "POST" and route == "/v1/continuity/acknowledge":
            result = {
                "schema": CONTINUITY_SCHEMA,
                "scopeId": SCOPE,
                "sessionId": SESSION,
                "recipient": "bob",
                "revision": 1,
                "advanced": True,
                "cursor": {"revision": 1, "verifiedAt": CLOCK},
            }
            self._send(200, {"status": "ok", "result": result})
            return

        if method == "POST" and route == "/v1/continuity/feedback":
            result = {
                "schema": CONTINUITY_SCHEMA,
                "key": "feedback-key",
                "duplicate": False,
                "kind": "outdated",
                "reviewOpened": True,
                "reviewId": "review_0123456789abcdef",
                "standingChanged": False,
            }
            self._send(200, {"status": "ok", "result": result})
            return

        if method == "POST" and route == "/v1/continuity/delete-capture":
            result = {
                "schema": CONTINUITY_SCHEMA,
                "scopeId": SCOPE,
                "sessionId": "sess_p54_capture",
                "turnId": "turn_p54_capture",
                "sender": "alice",
                "deleted": True,
            }
            self._send(200, {"status": "ok", "result": result})
            return

        self._send(404, {"success": False, "code": "not_found", "error": "no route"})


class ContinuityHelpersTest(unittest.TestCase):
    def test_capability_negotiation_is_typed(self) -> None:
        self.assertEqual(
            negotiate_continuity_capabilities(continuity_capabilities_v1(capture=False)),
            {
                "status": "ok",
                "capabilities": {
                    "schema": CONTINUITY_SCHEMA,
                    "events": list(CONTINUITY_EVENT_TYPES),
                    "capture": False,
                    "maxRevalidationCheckpoints": CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS,
                },
            },
        )
        self.assertEqual(
            negotiate_continuity_capabilities({"service": "cortex"}),
            continuity_unsupported("older_daemon"),
        )
        self.assertEqual(
            negotiate_continuity_capabilities({"schema": "cortex/continuity@0"}),
            continuity_unsupported("schema_mismatch", received_schema="cortex/continuity@0"),
        )
        self.assertEqual(
            negotiate_continuity_capabilities(
                {
                    "schema": CONTINUITY_SCHEMA,
                    "events": ["checkpoint.append"],
                    "capture": True,
                    "maxRevalidationCheckpoints": 32,
                }
            ),
            continuity_unsupported("missing_capability", received_schema=CONTINUITY_SCHEMA),
        )
        self.assertEqual(
            CONTINUITY_FEEDBACK_KINDS,
            ("used", "known", "irrelevant", "outdated"),
        )
        self.assertEqual(
            CONTINUITY_ROUTES["deleteCapture"],
            ("POST", "/v1/continuity/delete-capture"),
        )


class PythonLegacyContinuityTest(unittest.TestCase):
    def test_legacy_daemon_returns_typed_unsupported_for_every_operation(self) -> None:
        with LegacyDaemonDouble() as double:
            client = CortexClient(
                base_url=double.base_url,
                api_key="legacy_key",
                timeout_s=3.0,
            )
            self.assertFalse((client.health().get("capabilities") or {}).get("continuity"))
            expected = {
                "status": "unsupported",
                "reason": "older_daemon",
                "supportedSchema": CONTINUITY_SCHEMA,
            }
            self.assertEqual(client.continuity_capabilities(), expected)
            self.assertEqual(client.continuity_append(append_request()), expected)
            self.assertEqual(client.continuity_resume(resume_request()), expected)
            self.assertEqual(client.continuity_acknowledge(acknowledge_request()), expected)
            self.assertEqual(client.continuity_feedback(feedback_request()), expected)
            self.assertEqual(client.continuity_delete_capture(delete_capture_request()), expected)

            paths = [call["path"] for call in double.calls()]
            self.assertIn("/v1/continuity/capabilities", paths)
            self.assertIn("/v1/continuity/append", paths)
            self.assertIn("/v1/continuity/resume", paths)
            self.assertIn("/v1/continuity/acknowledge", paths)
            self.assertIn("/v1/continuity/feedback", paths)
            self.assertIn("/v1/continuity/delete-capture", paths)
            append_call = double.calls("POST", "/v1/continuity/append")[0]
            self.assertEqual(append_call["body"], append_request())
            self.assertEqual(append_call["headers"].get("x-api-key"), "legacy_key")
            resume_call = double.calls("POST", "/v1/continuity/resume")[0]
            self.assertEqual(resume_call["body"], resume_request())


class PythonContinuityHttpTest(unittest.TestCase):
    def test_camelcase_routes_bodies_and_outcome_normalization(self) -> None:
        with ContinuityDaemonDouble() as double:
            client = CortexClient(
                base_url=double.base_url,
                api_key="cortex_rw_continuity",
                timeout_s=3.0,
            )
            caps = client.continuity_capabilities()
            self.assertEqual(caps["status"], "ok")
            self.assertEqual(caps["capabilities"]["schema"], CONTINUITY_SCHEMA)
            self.assertFalse(caps["capabilities"]["capture"])

            appended = client.continuity_append(append_request())
            self.assertEqual(appended["status"], "ok")
            self.assertFalse(appended["result"]["duplicate"])
            self.assertEqual(appended["result"]["ack"]["schema"], CONTINUITY_SCHEMA)

            resumed = client.continuity_resume(resume_request())
            self.assertEqual(resumed["status"], "ok")
            self.assertEqual(
                resumed["result"]["revalidation"],
                {"required": True, "reason": "missing_cursor", "bounded": True},
            )
            self.assertEqual(len(resumed["result"]["checkpoints"]), 1)

            acked = client.continuity_acknowledge(acknowledge_request())
            self.assertEqual(acked["result"]["cursor"]["revision"], 1)
            self.assertTrue(acked["result"]["advanced"])

            feedback = client.continuity_feedback(feedback_request())
            self.assertEqual(feedback["result"]["reviewId"], "review_0123456789abcdef")
            self.assertFalse(feedback["result"]["standingChanged"])

            deleted = client.continuity_delete_capture(delete_capture_request())
            self.assertEqual(deleted["result"]["deleted"], True)

            # Exact camelCase bodies and routes.
            self.assertEqual(
                double.calls("/v1/continuity/append")[0]["body"], append_request()
            )
            self.assertEqual(
                double.calls("/v1/continuity/resume")[0]["body"], resume_request()
            )
            self.assertEqual(
                double.calls("/v1/continuity/acknowledge")[0]["body"],
                acknowledge_request(),
            )
            self.assertEqual(
                double.calls("/v1/continuity/feedback")[0]["body"], feedback_request()
            )
            self.assertEqual(
                double.calls("/v1/continuity/delete-capture")[0]["body"],
                delete_capture_request(),
            )
            self.assertTrue(
                all(
                    call["headers"].get("x-api-key") == "cortex_rw_continuity"
                    for call in double.calls()
                )
            )

    def test_rejected_and_unsupported_responses(self) -> None:
        with ContinuityDaemonDouble() as double:
            client = CortexClient(base_url=double.base_url, timeout_s=3.0)
            double.append_mode = "conflict"
            conflict = client.continuity_append(append_request())
            self.assertEqual(
                conflict,
                {
                    "status": "rejected",
                    "code": "continuity.payload_conflict",
                    "message": "changed payload",
                    "retryable": False,
                    "details": {"key": "dedupe-key"},
                },
            )

            double.capabilities_mode = "schema_mismatch"
            self.assertEqual(
                client.continuity_capabilities(),
                {
                    "status": "unsupported",
                    "reason": "schema_mismatch",
                    "supportedSchema": CONTINUITY_SCHEMA,
                    "receivedSchema": "cortex/continuity@0",
                },
            )
            double.capabilities_mode = "missing_capability"
            self.assertEqual(
                client.continuity_capabilities(),
                {
                    "status": "unsupported",
                    "reason": "missing_capability",
                    "supportedSchema": CONTINUITY_SCHEMA,
                    "receivedSchema": CONTINUITY_SCHEMA,
                },
            )


if __name__ == "__main__":
    unittest.main()
