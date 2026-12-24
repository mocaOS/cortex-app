"""Legacy Cortex daemon test double for W52 §4.3 compatibility (Python side).

The daemon predates the ``resolution`` recall extension. It serves only
``GET /health`` and ``POST /v1/recall``, answers the two frozen fixture queries
with fixed ordinary-recall payloads, and ignores an unknown ``resolution``
request field exactly as an old daemon does. Every request is recorded so
tests can assert the unextended wire body and whether an extension was asked for.
"""

from __future__ import annotations

import hashlib
import json
import threading
from collections.abc import Mapping
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import urlparse

FIXTURE_PATH = (
    Path(__file__).resolve().parents[2] / "sdk" / "test" / "fixtures" / "w52-legacy-recall.json"
)

LEGACY_UNEXPECTED_QUERY_ERROR: Dict[str, Any] = {
    "success": False,
    "code": "legacy_double.unexpected_query",
    "error": "unexpected query",
}

LEGACY_UNKNOWN_ROUTE_ERROR: Dict[str, Any] = {
    "success": False,
    "code": "not_found",
    "error": "legacy daemon: no route",
}


def load_legacy_fixture() -> Dict[str, Any]:
    """Load a fresh copy of the frozen legacy health and ordinary-recall payloads."""
    return json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))


def canonical_json(value: Any) -> str:
    """Deterministic compact JSON with recursively sorted object keys."""
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha256_canonical(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def has_resolution_extension(value: Any) -> bool:
    """True only when a health or recall payload carries a resolution marker.

    Legacy payloads carry no truthy ``resolution`` member, no
    ``cortex/resolution@1`` schema marker and no ``resolution`` extension entry,
    so their absence cannot imply a verified resolution answer.
    """
    if isinstance(value, str):
        return value == "cortex/resolution@1"
    if isinstance(value, list):
        return any(
            entry == "resolution" or has_resolution_extension(entry) for entry in value
        )
    if isinstance(value, Mapping):
        if "resolution" in value:
            marker = value["resolution"]
            if marker is not False and marker is not None:
                return True
        return any(has_resolution_extension(entry) for entry in value.values())
    return False


class LegacyDaemonDouble:
    """Loopback HTTP legacy daemon with frozen ordinary-recall responses."""

    def __init__(self) -> None:
        self.fixture = load_legacy_fixture()
        self.requests: List[Dict[str, Any]] = []
        self._lock = threading.Lock()
        self._server: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self.base_url = ""

    def note(
        self,
        method: str,
        path: str,
        raw_path: str,
        body: Any,
        headers: Dict[str, str],
        extension_present: bool,
    ) -> None:
        with self._lock:
            self.requests.append(
                {
                    "method": method,
                    "path": path,
                    "raw_path": raw_path,
                    "body": body,
                    "headers": headers,
                    "extension_present": extension_present,
                }
            )

    def calls(
        self, method: Optional[str] = None, path: Optional[str] = None
    ) -> List[Dict[str, Any]]:
        with self._lock:
            return [
                request
                for request in self.requests
                if (method is None or request["method"] == method)
                and (path is None or request["path"] == path)
            ]

    def start(self) -> "LegacyDaemonDouble":
        if self._server is not None:
            return self
        server = ThreadingHTTPServer(("127.0.0.1", 0), _LegacyHandler)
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

    def __enter__(self) -> "LegacyDaemonDouble":
        return self.start()

    def __exit__(self, *exc_info: object) -> bool:
        self.stop()
        return False


class _LegacyHandler(BaseHTTPRequestHandler):
    server_version = "LegacyCortex/2.1.5"
    protocol_version = "HTTP/1.1"

    def log_message(self, *args: object) -> None:
        return

    @property
    def double(self) -> LegacyDaemonDouble:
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

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802 - http.server API
        self._handle("POST")

    def _handle(self, method: str) -> None:
        route = urlparse(self.path).path
        body = self._read_body()
        headers = {key.lower(): value for key, value in self.headers.items()}
        extension_present = isinstance(body, dict) and "resolution" in body
        self.double.note(method, route, self.path, body, headers, extension_present)
        fixture = self.double.fixture

        if method == "GET" and route == "/health":
            self._send(200, fixture["health"])
            return
        if method == "POST" and route == "/v1/recall":
            query = body.get("query") if isinstance(body, dict) else None
            if query == fixture["queries"]["ok"]:
                self._send(200, fixture["responses"]["ok"])
                return
            if query == fixture["queries"]["nothingKnown"]:
                self._send(200, fixture["responses"]["nothingKnown"])
                return
            self._send(400, LEGACY_UNEXPECTED_QUERY_ERROR)
            return
        self._send(404, LEGACY_UNKNOWN_ROUTE_ERROR)
