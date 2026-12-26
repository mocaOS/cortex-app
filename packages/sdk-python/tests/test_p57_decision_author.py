"""Wave 57 — Python SDK quote-based decision authoring wire tests.

Hermetic ``ThreadingHTTPServer`` double records the exact JSON payloads for
``POST /v1/decisions/author`` and ``POST /v1/decisions/revoke``.
"""

from __future__ import annotations

import json
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from cortex_memory import CortexClient  # noqa: E402


class _State:
    def __init__(self) -> None:
        self.requests: List[Dict[str, Any]] = []
        self.lock = threading.Lock()

    def note(self, method: str, path: str, body: Any) -> None:
        with self.lock:
            self.requests.append({"method": method, "path": path, "body": body})


def _make_handler(state: _State) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args: object) -> None:
            return

        def _send(self, status: int, payload: Dict[str, Any]) -> None:
            data = json.dumps(payload).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length") or 0)
            body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            state.note("POST", self.path, body)
            if self.path == "/v1/decisions/author":
                self._send(
                    200,
                    {
                        "success": True,
                        "scopeId": body.get("scopeId") or body.get("scope"),
                        "beliefId": "bl_author_py",
                        "belief": {"id": "bl_author_py", "standing": "accepted"},
                        "statement": {
                            "schema": "cortex/decision-statement@1",
                            "role": body.get("role"),
                            "subject": body.get("subject"),
                            "setting": body.get("setting"),
                            "value": body.get("value"),
                            "validAt": body.get("validFrom"),
                        },
                        "reference": "grant:exporter-legacy:seconds",
                        "payloadHash": "a" * 64,
                        "requiresApproval": True,
                        "approved": True,
                        "approvalPending": False,
                    },
                )
                return
            if self.path == "/v1/decisions/revoke":
                self._send(
                    200,
                    {
                        "success": True,
                        "scopeId": body.get("scopeId") or body.get("scope"),
                        "beliefId": "bl_revoke_py",
                        "belief": {"id": "bl_revoke_py", "standing": "accepted"},
                        "statement": {
                            "schema": "cortex/decision-statement@1",
                            "role": "revoke",
                            "target": body.get("targetReference") or body.get("target"),
                        },
                        "reference": "revoke:exporter-legacy:seconds",
                        "targetReference": body.get("targetReference") or body.get("target"),
                        "targetGrantId": "bl_author_py",
                        "payloadHash": "b" * 64,
                        "requiresApproval": True,
                        "approved": True,
                        "approvalPending": False,
                    },
                )
                return
            self._send(404, {"success": False, "code": "not_found", "error": "no route"})

    return Handler


class DecisionAuthorWireTests(unittest.TestCase):
    def setUp(self) -> None:
        self.state = _State()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(self.state))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        host, port = self.server.server_address[:2]
        self.base_url = f"http://{host}:{port}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def test_author_decision_normalizes_quote_payload(self) -> None:
        client = CortexClient(base_url=self.base_url, scope="scope:docs")
        result = client.author_decision(
            scope_id="scope:docs",
            role="grant",
            subject="exporter:legacy",
            setting="exporter-duration-unit",
            value="s",
            evidence_id="ev:grant",
            quote="exporter:legacy may emit seconds (s)",
            valid_from=1000,
            valid_until=2000,
            approve=True,
            approver_id="human:curator",
        )
        self.assertTrue(result["success"])
        self.assertEqual(result["beliefId"], "bl_author_py")
        self.assertTrue(result["approved"])
        call = self.state.requests[-1]
        self.assertEqual(call["method"], "POST")
        self.assertEqual(call["path"], "/v1/decisions/author")
        body = call["body"]
        self.assertEqual(body["scopeId"], "scope:docs")
        self.assertEqual(body["scope"], "scope:docs")
        self.assertEqual(body["role"], "grant")
        self.assertEqual(body["subject"], "exporter:legacy")
        self.assertEqual(body["setting"], "exporter-duration-unit")
        self.assertEqual(body["value"], "s")
        self.assertEqual(body["evidenceId"], "ev:grant")
        self.assertEqual(body["quote"], "exporter:legacy may emit seconds (s)")
        self.assertEqual(body["validFrom"], 1000)
        self.assertEqual(body["validUntil"], 2000)
        self.assertIs(body["approve"], True)
        self.assertEqual(body["approverId"], "human:curator")

    def test_revoke_decision_maps_target_reference(self) -> None:
        client = CortexClient(base_url=self.base_url, scope="scope:docs")
        result = client.revoke_decision(
            target_reference="grant:exporter-legacy:seconds",
            evidence_id="ev:revoke",
            quote="the compatibility exception is revoked",
            valid_from=3000,
            approve=True,
        )
        self.assertTrue(result["success"])
        self.assertEqual(result["targetGrantId"], "bl_author_py")
        call = self.state.requests[-1]
        self.assertEqual(call["path"], "/v1/decisions/revoke")
        body = call["body"]
        self.assertEqual(body["scope"], "scope:docs")
        self.assertEqual(body["targetReference"], "grant:exporter-legacy:seconds")
        self.assertEqual(body["evidenceId"], "ev:revoke")
        self.assertEqual(body["quote"], "the compatibility exception is revoked")
        self.assertEqual(body["validFrom"], 3000)
        self.assertIs(body["approve"], True)


if __name__ == "__main__":
    unittest.main()
