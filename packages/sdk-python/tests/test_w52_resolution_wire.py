"""Wave 52 a13 — Python SDK runtime wire contract for cortex/resolution@1.

Exercises the stdlib-only client against (1) the frozen legacy daemon double and
(2) a loopback daemon advertising capabilities.resolution and returning all four
resolution states. Old-daemon and malformed-extension payloads always yield the
typed unsupported outcome, never a verified decision.
"""

from __future__ import annotations

import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

TESTS_DIR = Path(__file__).resolve().parent
PACKAGE_ROOT = TESTS_DIR.parent
for _entry in (TESTS_DIR, PACKAGE_ROOT):
    if str(_entry) not in sys.path:
        sys.path.insert(0, str(_entry))

from cortex_memory import (  # noqa: E402
    RESOLUTION_SCHEMA,
    CortexClient,
    resolution_capability,
    resolution_capability_from_health,
    resolution_unsupported,
    validate_resolution,
)
from w52_legacy_daemon import LegacyDaemonDouble, has_resolution_extension  # noqa: E402

AS_OF = 1_766_400_000_000


def source_ref(scope: str, evidence: str, digest: str, quote: str, **extra: str) -> Dict[str, Any]:
    return {
        "scopeId": scope,
        "evidenceId": evidence,
        "contentHash": digest,
        "quote": quote,
        **extra,
    }


def resolution_for(
    state: str,
    *,
    status: str,
    abstention: Optional[str] = None,
    scope: str = "scope:handbook",
) -> Dict[str, Any]:
    base: Dict[str, Any] = {
        "schema": RESOLUTION_SCHEMA,
        "asOfValid": AS_OF,
        "asOfRecorded": AS_OF,
        "policyRevision": "policy@7",
        "basis": [],
        "alternatives": [],
        "missing": [],
        "instruction": False,
    }
    if state == "supported":
        base.update(
            {
                "state": "supported",
                "reason": "applicable_default",
                "coverage": {"method": "register", "revision": "register-a@12"},
                "basis": [
                    source_ref(
                        "scope:handbook",
                        "ev-handbook",
                        "a" * 64,
                        "reserve the workshop for up to two hours",
                        beliefId="belief-handbook",
                    )
                ],
                "conclusion": {"value": "2", "unit": "hours", "validAt": AS_OF, "invalidAt": AS_OF + 1000},
            }
        )
    elif state == "partial":
        base.update(
            {
                "state": "partial",
                "reason": "missing_support",
                "basis": [
                    source_ref(
                        "scope:handbook",
                        "ev-handbook",
                        "a" * 64,
                        "reserve the workshop for up to two hours",
                    )
                ],
                "missing": ["approval", "coverage"],
            }
        )
    elif state == "contested":
        base.update(
            {
                "state": "contested",
                "reason": "conflict",
                "alternatives": [
                    source_ref(
                        scope,
                        "ev-grant-a",
                        "b" * 64,
                        "workshop for four hours",
                        beliefId="belief-a",
                    ),
                    source_ref(
                        scope,
                        "ev-grant-b",
                        "c" * 64,
                        "workshop for six hours",
                        beliefId="belief-b",
                    ),
                ],
            }
        )
    else:
        base.update({"state": "unknown", "reason": "missing_support", "missing": ["decision"]})
    return base


def item_for(scope: str, evidence: str, digest: str, content: str) -> Dict[str, Any]:
    return {
        "id": evidence,
        "type": "evidence",
        "scopeId": scope,
        "content": content,
        "contentHash": digest,
        "instruction": False,
    }


class _DaemonState:
    def __init__(self) -> None:
        self.requests: List[Dict[str, Any]] = []
        self.lock = threading.Lock()
        self.omit_resolution = False
        self.capabilities = {"resolution": {"schema": RESOLUTION_SCHEMA, "supported": True}}

    def note(self, method: str, path: str, body: Any) -> None:
        with self.lock:
            self.requests.append({"method": method, "path": path, "body": body})


def _make_handler(state: _DaemonState) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args: object) -> None:
            return

        def _send(self, status: int, payload: Any) -> None:
            data = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:  # noqa: N802
            state.note("GET", self.path, None)
            if self.path == "/health":
                self._send(200, {"status": "ok", "ok": True, "capabilities": state.capabilities})
            else:
                self._send(404, {"code": "not_found", "error": "no route"})

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            state.note("POST", self.path, body)
            if self.path != "/v1/recall":
                self._send(404, {"code": "not_found", "error": "no route"})
                return
            query = str(body.get("query") or "")
            requested_scope = str(body.get("scope") or "scope:handbook")
            state_name = query.split(":", 1)[1] if query.startswith("state:") else "supported"
            if state_name == "malformed":
                resolution = resolution_for("supported", status="ok")
                del resolution["conclusion"]
                status = "ok"
                items = [item_for("scope:handbook", "ev-handbook", "a" * 64, "reserve the workshop for up to two hours now")]
                abstention = None
            elif state_name == "unknown":
                resolution = resolution_for("unknown", status="nothing_known")
                status = "nothing_known"
                items = []
                abstention = "missing_support"
            elif state_name == "partial":
                resolution = resolution_for("partial", status="ok")
                status = "ok"
                items = [item_for("scope:handbook", "ev-handbook", "a" * 64, "reserve the workshop for up to two hours now")]
                abstention = None
            elif state_name == "contested":
                resolution = resolution_for("contested", status="ok", scope=requested_scope)
                status = "ok"
                items = [
                    item_for(requested_scope, "ev-grant-a", "b" * 64, "workshop for four hours approved"),
                    item_for(requested_scope, "ev-grant-b", "c" * 64, "workshop for six hours approved"),
                ]
                abstention = None
            else:
                resolution = resolution_for("supported", status="ok")
                status = "ok"
                items = [
                    item_for(
                        "scope:handbook",
                        "ev-handbook",
                        "a" * 64,
                        "the handbook says reserve the workshop for up to two hours per project",
                    )
                ]
                abstention = None
            envelope: Dict[str, Any] = {
                "success": True,
                "scope": "*",
                "status": status,
                "items": items,
                "instruction": False,
                **({"abstentionReason": abstention} if abstention else {}),
            }
            if "resolution" in body and not state.omit_resolution:
                envelope["resolution"] = resolution
                envelope["resolutionSubject"] = body.get("resolution", {}).get("subject")
            self._send(200, envelope)

    return Handler


class ResolutionWirePythonTest(unittest.TestCase):
    def setUp(self) -> None:
        self.state = _DaemonState()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(self.state))
        self.server.daemon_threads = True
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.base_url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)

    def test_capability_helpers_and_exact_wire_body(self) -> None:
        self.assertEqual(resolution_capability(), {"schema": RESOLUTION_SCHEMA, "supported": True})
        self.assertEqual(
            resolution_unsupported(),
            {
                "schema": RESOLUTION_SCHEMA,
                "status": "unsupported",
                "feature": "resolution",
                "supportedSchemas": [],
                "instruction": False,
            },
        )
        self.assertEqual(
            resolution_capability_from_health(
                {"capabilities": {"resolution": {"schema": RESOLUTION_SCHEMA, "supported": True}}}
            ),
            {"schema": RESOLUTION_SCHEMA, "supported": True},
        )
        self.assertFalse(
            resolution_capability_from_health({"capabilities": {}})["supported"]
        )
        client = CortexClient(base_url=self.base_url, scope="scope:handbook", timeout_s=5.0)
        self.assertTrue(client.supports_resolution())
        self.assertEqual(client.resolution_capability(), resolution_capability())
        response = client.recall(
            "state:supported",
            resolution={"subject": "project-a", "setting": "workshop.reservation.duration"},
            k=5,
            max_tokens=600,
            as_of_valid=AS_OF,
            as_of_recorded=AS_OF,
        )
        self.assertEqual(response["resolution"]["state"], "supported")
        self.assertEqual(response["resolution"]["conclusion"]["value"], "2")
        recall_body = [call for call in self.state.requests if call["path"] == "/v1/recall"][-1]["body"]
        self.assertEqual(
            recall_body["resolution"],
            {"subject": "project-a", "setting": "workshop.reservation.duration"},
        )
        self.assertEqual(recall_body["as_of_recorded"], AS_OF)

    def test_all_four_states_and_malformed_runtime_payload(self) -> None:
        client = CortexClient(base_url=self.base_url, scope="scope:handbook", timeout_s=5.0)
        resolution = {"subject": "project-a", "setting": "workshop.reservation.duration"}
        expected = {
            "supported": ("supported", "2"),
            "partial": ("partial", None),
            "contested": ("contested", None),
            "unknown": ("unknown", None),
        }
        for query_state, (state, value) in expected.items():
            response = client.recall(
                f"state:{query_state}",
                resolution=resolution,
                as_of_valid=AS_OF,
                as_of_recorded=AS_OF,
            )
            self.assertEqual(response["resolution"]["state"], state)
            self.assertEqual(response["resolution"]["instruction"], False)
            if value is not None:
                self.assertEqual(response["resolution"]["conclusion"]["value"], value)
            self.assertEqual(validate_resolution(response["resolution"], response), [])
        malformed = client.recall(
            "state:malformed",
            resolution=resolution,
            as_of_valid=AS_OF,
            as_of_recorded=AS_OF,
        )
        self.assertEqual(malformed, resolution_unsupported())
        ordinary = client.recall("state:supported")
        self.assertNotIn("resolution", ordinary)

    def test_legacy_daemon_missing_extension_is_typed_unsupported_even_on_status_ok(self) -> None:
        with LegacyDaemonDouble() as double:
            fixture = double.fixture
            client = CortexClient(
                base_url=double.base_url,
                scope=double.fixture["scope"],
                timeout_s=5.0,
            )
            self.assertFalse(client.resolution_capability()["supported"])
            recalled = client.recall(
                fixture["queries"]["ok"],
                resolution={"subject": "deploy cadence", "setting": "deploy day"},
            )
            self.assertEqual(recalled, resolution_unsupported())
            self.assertEqual(recalled["status"], "unsupported")
            self.assertNotIn("resolution", recalled)
            self.assertEqual(recalled["feature"], "resolution")
            self.assertIs(recalled["instruction"], False)
            body = double.calls("POST", "/v1/recall")[-1]["body"]
            self.assertEqual(
                body["resolution"],
                {"subject": "deploy cadence", "setting": "deploy day"},
            )
            ordinary = client.recall(fixture["queries"]["ok"])
            self.assertEqual(ordinary, fixture["responses"]["ok"])
            self.assertNotIn("resolution", ordinary)


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
