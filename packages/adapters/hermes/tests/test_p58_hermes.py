"""Wave 58 §5 installed-profile Hermes continuity tests (stdlib ``unittest``).

A local ``http.server.ThreadingHTTPServer`` on ``127.0.0.1:0`` speaks the real
camelCase ``cortex/continuity@1`` contract. Nothing reaches the public network
and no third-party dependency is imported.

Covered surfaces:

* explicit opt-in off/on from ``cortex.json`` (disabled = zero network calls);
* cold-start ``on_initialize`` resume + refs-only prefetch rendering + explicit
  delivery acknowledgment that advances the persisted cursor atomically;
* crash before ack: idempotent redelivery of refs without a duplicate warning;
* warning dedup by ``(revision, action)`` and a fresh warning on a revision
  bump, with stale guidance withheld even while a warning is suppressed;
* circuit-breaker trip on transport failure, per-instance isolation and typed
  HTTP 500 / legacy 404/501 degradation;
* Hermes -> Pi refs-only compaction and turn-handoff append, including an
  interrupted append retried with identical bytes.
"""

from __future__ import annotations

import copy
import hashlib
import importlib
import json
import os
import sys
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, Dict, List, Mapping, Optional

PLUGIN_DIR = Path(__file__).resolve().parents[1]
_ADAPTERS_DIR = str(PLUGIN_DIR.parent)
if _ADAPTERS_DIR not in sys.path:
    sys.path.insert(0, _ADAPTERS_DIR)

plugin = importlib.import_module(PLUGIN_DIR.name)
client_module = importlib.import_module(f"{PLUGIN_DIR.name}.client")
continuity = importlib.import_module(f"{PLUGIN_DIR.name}.p58_continuity")

CONTINUITY_SCHEMA = continuity.CONTINUITY_SCHEMA
FENCE_OPEN = continuity.FENCE_OPEN
FENCE_CLOSE = continuity.FENCE_CLOSE
NOW = 1_800_000_000_000
SCOPE = "scope-workshop"
TASK_KEY = "task-durations-milliseconds"
HERMES_PRINCIPAL = "hermes-agent"
PI_PRINCIPAL = "pi-agent"
HASH_A = "b7a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1"
HASH_B = "c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9"

ALLOWED_CHECKPOINT_KEYS = frozenset(
    {
        "schema",
        "checkpointId",
        "scopeId",
        "sessionId",
        "turnId",
        "sender",
        "recipient",
        "sequence",
        "priorSequence",
        "sourceRefs",
        "unresolvedSettings",
        "lastAcknowledgedRevision",
        "actor",
        "createdAt",
        "captureCommitment",
        "capture",
        "signature",
    }
)


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _checkpoint(
    *,
    sender: str = PI_PRINCIPAL,
    recipient: str = HERMES_PRINCIPAL,
    scope: str = SCOPE,
    session: str = TASK_KEY,
    revision: int = 1,
    prior_revision: int = 0,
    evidence_id: str = "ev_handbook_workshop_hours",
    content_hash: str = HASH_A,
    belief_id: str = "bel_workshop_default_hours",
    unresolved: Optional[List[str]] = None,
    capture_text: str = "",
    last_ack: Optional[int] = None,
) -> Dict[str, Any]:
    cp: Dict[str, Any] = {
        "schema": CONTINUITY_SCHEMA,
        "checkpointId": f"chk_pi_{revision:04d}",
        "scopeId": scope,
        "sessionId": session,
        "turnId": f"turn_pi_{revision:04d}",
        "sender": sender,
        "recipient": recipient,
        "sequence": revision,
        "priorSequence": prior_revision,
        "sourceRefs": [
            {
                "scopeId": scope,
                "evidenceId": evidence_id,
                "contentHash": content_hash,
                "beliefId": belief_id,
            }
        ],
        "unresolvedSettings": list(
            unresolved or ["workshop.project_a_allowance"]
        ),
        "lastAcknowledgedRevision": last_ack,
        "actor": sender,
        "createdAt": NOW - 10_000 + revision,
        "captureCommitment": "c" * 64 if capture_text else None,
        "signature": ("d" * 125) + f"{revision:03d}",
    }
    if capture_text:
        cp["capture"] = {
            "kind": "tool-output",
            "text": capture_text,
            "consent": True,
            "expiresAt": NOW + 60_000,
        }
    return cp


class MockContinuityState:
    """Thread-safe in-memory ``cortex/continuity@1`` daemon double."""

    def __init__(self, clock: int = NOW) -> None:
        self.lock = threading.RLock()
        self.requests: List[Dict[str, Any]] = []
        self.clock = int(clock)
        self.legacy_status: Optional[int] = None
        self.force_status: Optional[int] = None
        self.interrupt_next_append = False
        self.streams: Dict[tuple, Dict[str, Any]] = {}
        self.cursors: Dict[tuple, Dict[str, int]] = {}
        self.acks: Dict[tuple, Dict[str, Any]] = {}

    def now_ms(self) -> int:
        return self.clock

    def note(self, method: str, path: str, body: Any) -> None:
        with self.lock:
            self.requests.append(
                {
                    "method": method,
                    "path": path,
                    "body": copy.deepcopy(body),
                }
            )

    def paths(self) -> List[str]:
        with self.lock:
            return [request["path"] for request in self.requests]

    def bodies(self, path: str) -> List[Any]:
        with self.lock:
            return [
                copy.deepcopy(request["body"])
                for request in self.requests
                if request["path"] == path
            ]

    def entries(self, scope: str = SCOPE, session: str = TASK_KEY) -> List[Dict[str, Any]]:
        with self.lock:
            stream = self.streams.get((scope, session))
            return copy.deepcopy(stream["entries"]) if stream else []

    # -- direct seeding -----------------------------------------------------

    def seed_checkpoint(self, cp: Mapping[str, Any]) -> Dict[str, Any]:
        with self.lock:
            outcome = self._append_checkpoint(copy.deepcopy(dict(cp)))
            if outcome.get("status") != "ok":
                raise AssertionError(f"seed append failed: {outcome}")
            return outcome

    # -- contract handlers --------------------------------------------------

    def capabilities(self) -> Dict[str, Any]:
        capabilities = {
            "schema": CONTINUITY_SCHEMA,
            "events": list(continuity.CONTINUITY_EVENT_TYPES),
            "capture": True,
            "maxRevalidationCheckpoints": 32,
        }
        return {
            "success": True,
            "status": "ok",
            "capabilities": capabilities,
            **capabilities,
        }

    def _content_hash(self, cp: Mapping[str, Any]) -> str:
        body = {key: value for key, value in cp.items() if key != "signature"}
        return _sha256(_canonical(body))

    def _append_checkpoint(self, cp: Any) -> Dict[str, Any]:
        if not isinstance(cp, dict):
            return self._rejected(
                "continuity.invalid_checkpoint", "checkpoint must be an object"
            )
        unknown = sorted(set(cp) - ALLOWED_CHECKPOINT_KEYS)
        if unknown:
            return self._rejected(
                "continuity.invalid_checkpoint",
                f"unknown checkpoint field: {unknown[0]}",
                details={"field": unknown[0]},
            )
        required = (
            "schema",
            "checkpointId",
            "scopeId",
            "sessionId",
            "turnId",
            "sender",
            "recipient",
            "sequence",
            "priorSequence",
            "sourceRefs",
            "unresolvedSettings",
            "lastAcknowledgedRevision",
            "actor",
            "createdAt",
            "captureCommitment",
            "signature",
        )
        for field in required:
            if field not in cp:
                return self._rejected(
                    "continuity.invalid_checkpoint",
                    f"missing checkpoint field: {field}",
                    details={"field": field},
                )
        if cp.get("schema") != CONTINUITY_SCHEMA:
            return self._rejected(
                "continuity.invalid_checkpoint", "schema mismatch"
            )
        if cp.get("actor") != cp.get("sender"):
            return self._rejected(
                "continuity.invalid_checkpoint", "actor must equal sender"
            )
        if not isinstance(cp.get("sourceRefs"), list):
            return self._rejected(
                "continuity.invalid_checkpoint", "sourceRefs must be an array"
            )
        for index, ref in enumerate(cp["sourceRefs"]):
            if not isinstance(ref, Mapping):
                return self._rejected(
                    "continuity.invalid_checkpoint",
                    "source ref must be an object",
                    details={"field": f"sourceRefs[{index}]"},
                )
            if set(ref) - {"scopeId", "evidenceId", "contentHash", "beliefId"}:
                return self._rejected(
                    "continuity.invalid_checkpoint",
                    "unknown source reference field",
                    details={"field": f"sourceRefs[{index}]"},
                )
            if ref.get("scopeId") != cp.get("scopeId"):
                return self._rejected(
                    "continuity.scope_mismatch",
                    "source reference scope must match checkpoint scope",
                )
        if not isinstance(cp.get("signature"), str) or not cp["signature"]:
            return self._rejected(
                "continuity.invalid_checkpoint", "signature is required"
            )
        scope = cp["scopeId"]
        session = cp["sessionId"]
        dedupe = (scope, session, cp["turnId"], cp["sender"])
        content_hash = self._content_hash(cp)
        existing = self.acks.get(dedupe)
        if existing is not None:
            if existing["contentHash"] == content_hash:
                return {
                    "status": "ok",
                    "result": {
                        "ack": copy.deepcopy(existing["ack"]),
                        "duplicate": True,
                    },
                }
            return self._rejected(
                "continuity.payload_conflict",
                "same append key was already accepted with a different payload",
                details={"key": existing["ack"]["key"]},
            )
        stream = self.streams.setdefault(
            (scope, session),
            {"head_revision": 0, "head_sequence": 0, "entries": []},
        )
        if cp["sequence"] != cp["priorSequence"] + 1:
            return self._rejected(
                "continuity.invalid_checkpoint",
                "sequence must follow priorSequence by one",
            )
        if cp["priorSequence"] != stream["head_sequence"]:
            return self._rejected(
                "continuity.sequence_conflict",
                "checkpoint priorSequence does not match the stream head",
                details={
                    "expectedPriorSequence": stream["head_sequence"],
                    "priorSequence": cp["priorSequence"],
                },
            )
        revision = stream["head_revision"] + 1
        key = _sha256(
            _canonical(
                {
                    "issuer": cp["sender"],
                    "scopeId": scope,
                    "sessionId": session,
                    "turnId": cp["turnId"],
                }
            )
        )
        ack = {
            "schema": CONTINUITY_SCHEMA,
            "key": key,
            "scopeId": scope,
            "sessionId": session,
            "turnId": cp["turnId"],
            "sender": cp["sender"],
            "recipient": cp["recipient"],
            "sequence": cp["sequence"],
            "revision": revision,
            "contentHash": content_hash,
            "acceptedAt": self.now_ms(),
        }
        stream["entries"].append(
            {
                "revision": revision,
                "checkpoint": copy.deepcopy(cp),
                "ack": copy.deepcopy(ack),
            }
        )
        stream["head_revision"] = revision
        stream["head_sequence"] = cp["sequence"]
        self.acks[dedupe] = {
            "contentHash": content_hash,
            "ack": copy.deepcopy(ack),
        }
        if self.interrupt_next_append:
            self.interrupt_next_append = False
            return self._rejected(
                "continuity.interrupted",
                "acknowledgment lost after commit; retry the same key safely",
                retryable=True,
                details={"key": key, "committedRevision": revision},
            )
        return {
            "status": "ok",
            "result": {"ack": copy.deepcopy(ack), "duplicate": False},
        }

    def _rejected(
        self,
        code: str,
        message: str,
        retryable: bool = False,
        details: Optional[Mapping[str, Any]] = None,
    ) -> Dict[str, Any]:
        outcome: Dict[str, Any] = {
            "status": "rejected",
            "code": code,
            "message": message,
            "retryable": bool(retryable),
        }
        if details is not None:
            outcome["details"] = dict(details)
        return outcome

    @staticmethod
    def _unwrap_ok(result: Mapping[str, Any]) -> Dict[str, Any]:
        return {"status": "ok", "result": dict(result)}

    def append(self, payload: Any) -> Dict[str, Any]:
        baseline = self._rejected(
            "continuity.invalid_request", "append request must be an object"
        )
        if not isinstance(payload, Mapping):
            return baseline
        if set(payload) != {"schema", "checkpoint"}:
            return self._rejected(
                "continuity.invalid_request", "unknown append request field"
            )
        if payload.get("schema") != CONTINUITY_SCHEMA:
            return self._rejected(
                "continuity.invalid_request", "schema mismatch"
            )
        with self.lock:
            return self._append_checkpoint(payload.get("checkpoint"))

    def resume(self, payload: Any) -> Dict[str, Any]:
        if not isinstance(payload, Mapping):
            return self._rejected(
                "continuity.invalid_request", "resume request must be an object"
            )
        if set(payload) != {
            "schema",
            "scopeId",
            "sessionId",
            "principal",
            "recipient",
            "cursor",
            "now",
        }:
            return self._rejected(
                "continuity.invalid_request", "unknown resume request field"
            )
        if payload.get("schema") != CONTINUITY_SCHEMA:
            return self._rejected(
                "continuity.invalid_request", "schema mismatch"
            )
        scope = str(payload.get("scopeId") or "")
        session = str(payload.get("sessionId") or "")
        principal = str(payload.get("principal") or "")
        recipient = str(payload.get("recipient") or "")
        if principal != recipient:
            return self._rejected(
                "continuity.wrong_recipient",
                "caller is not the authorized recipient in this scope",
            )
        with self.lock:
            stream = self.streams.get((scope, session))
            head_revision = stream["head_revision"] if stream else 0
            stored_cursor = self.cursors.get((scope, session, recipient))
            request_cursor = payload.get("cursor")
            now = int(payload.get("now") or self.now_ms())
            reason: Optional[str] = None
            if not isinstance(request_cursor, Mapping):
                reason = "missing_cursor"
            elif int(request_cursor["revision"]) > head_revision:
                reason = "cursor_ahead"
            elif (
                now < int(request_cursor["verifiedAt"])
                or now - int(request_cursor["verifiedAt"]) > 300_000
            ):
                reason = "stale_cursor"
            start_revision = (
                0
                if reason in {"missing_cursor", "cursor_ahead"}
                else int(request_cursor["revision"])
            )
            visible: List[Dict[str, Any]] = []
            if stream:
                for entry in stream["entries"]:
                    if (
                        entry["checkpoint"].get("recipient") == recipient
                        and entry["revision"] > start_revision
                    ):
                        visible.append(entry)
            truncated = len(visible) > 32
            checkpoints: List[Dict[str, Any]] = []
            unresolved: List[str] = []
            for entry in visible[:32]:
                checkpoint = copy.deepcopy(entry["checkpoint"])
                capture = checkpoint.get("capture")
                if isinstance(capture, Mapping) and int(capture.get("expiresAt", 0)) <= now:
                    checkpoint.pop("capture", None)
                checkpoints.append(checkpoint)
                for setting in checkpoint.get("unresolvedSettings", []):
                    if setting not in unresolved:
                        unresolved.append(setting)
            revalidation = (
                {"required": True, "reason": reason, "bounded": True}
                if reason is not None
                else {"required": False, "bounded": False}
            )
            result = {
                "schema": CONTINUITY_SCHEMA,
                "scopeId": scope,
                "sessionId": session,
                "recipient": recipient,
                "headRevision": head_revision,
                "acknowledgedRevision": (
                    int(stored_cursor["revision"]) if stored_cursor else 0
                ),
                "acknowledgedCursor": (
                    copy.deepcopy(stored_cursor) if stored_cursor else None
                ),
                "revalidation": revalidation,
                "truncated": truncated,
                "checkpoints": checkpoints,
                "unresolvedSettings": unresolved,
            }
        return self._unwrap_ok(result)

    def acknowledge(self, payload: Any) -> Dict[str, Any]:
        if not isinstance(payload, Mapping):
            return self._rejected(
                "continuity.invalid_request",
                "acknowledge request must be an object",
            )
        if set(payload) != {
            "schema",
            "scopeId",
            "sessionId",
            "principal",
            "recipient",
            "revision",
            "delivered",
            "now",
        }:
            return self._rejected(
                "continuity.invalid_request",
                "unknown acknowledge request field",
            )
        if payload.get("schema") != CONTINUITY_SCHEMA:
            return self._rejected(
                "continuity.invalid_request", "schema mismatch"
            )
        scope = str(payload.get("scopeId") or "")
        session = str(payload.get("sessionId") or "")
        principal = str(payload.get("principal") or "")
        recipient = str(payload.get("recipient") or "")
        if principal != recipient:
            return self._rejected(
                "continuity.wrong_recipient",
                "caller is not the authorized recipient in this scope",
            )
        if payload.get("delivered") is not True:
            return self._rejected(
                "continuity.not_delivered",
                "a cursor advances only after delivery",
                retryable=True,
            )
        revision = payload.get("revision")
        if not isinstance(revision, int) or isinstance(revision, bool) or revision < 1:
            return self._rejected(
                "continuity.invalid_request", "revision must be a positive integer"
            )
        with self.lock:
            stream = self.streams.get((scope, session))
            head_revision = stream["head_revision"] if stream else 0
            if revision > head_revision:
                return self._rejected(
                    "continuity.unknown_revision",
                    "acknowledged revision is ahead of the stream head",
                    details={"headRevision": head_revision},
                )
            key = (scope, session, recipient)
            current = self.cursors.get(key)
            if current is not None and revision <= int(current["revision"]):
                return self._unwrap_ok(
                    {
                        "schema": CONTINUITY_SCHEMA,
                        "scopeId": scope,
                        "sessionId": session,
                        "recipient": recipient,
                        "revision": int(current["revision"]),
                        "advanced": False,
                        "cursor": copy.deepcopy(current),
                    }
                )
            cursor = {
                "revision": revision,
                "verifiedAt": int(payload.get("now") or self.now_ms()),
            }
            self.cursors[key] = copy.deepcopy(cursor)
            result = {
                "schema": CONTINUITY_SCHEMA,
                "scopeId": scope,
                "sessionId": session,
                "recipient": recipient,
                "revision": revision,
                "advanced": True,
                "cursor": copy.deepcopy(cursor),
            }
        return self._unwrap_ok(result)


class _MockHandler(BaseHTTPRequestHandler):
    server_version = "MockCortexContinuity/1"
    protocol_version = "HTTP/1.1"

    def log_message(self, *args: object) -> None:
        return

    @property
    def state(self) -> MockContinuityState:
        return self.server.state  # type: ignore[attr-defined]

    def _read_body(self) -> Any:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except ValueError:
            return {"raw": raw.decode("utf-8", "replace")}

    def _send(self, status: int, payload: Mapping[str, Any]) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):  # pragma: no cover
            return

    def _send_outcome(self, outcome: Mapping[str, Any]) -> None:
        status = outcome.get("status")
        if status == "ok":
            self._send(
                200,
                {
                    "success": True,
                    "status": "ok",
                    "result": outcome.get("result"),
                },
            )
            return
        if status == "unsupported":
            self._send(
                200,
                {
                    "success": True,
                    "status": "unsupported",
                    "reason": outcome.get("reason", "older_daemon"),
                    "supportedSchema": outcome.get(
                        "supportedSchema", CONTINUITY_SCHEMA
                    ),
                },
            )
            return
        code = str(outcome.get("code") or "continuity.invalid_request")
        http_status = 409
        if code in {"continuity.interrupted", "continuity.not_delivered"}:
            http_status = 503 if code == "continuity.interrupted" else 409
        elif code == "continuity.unauthorized":
            http_status = 403
        elif code.startswith("continuity.invalid"):
            http_status = 400
        payload: Dict[str, Any] = {
            "success": False,
            "status": "rejected",
            "code": code,
            "error": f"{code}: {outcome.get('message', '')}",
            "message": outcome.get("message", code),
            "retryable": bool(outcome.get("retryable")),
        }
        if isinstance(outcome.get("details"), Mapping):
            payload["details"] = dict(outcome["details"])
        self._send(http_status, payload)

    def _handle(self, method: str) -> None:
        route = self.path.split("?", 1)[0]
        body = self._read_body()
        state = self.state
        state.note(method, route, body)
        with state.lock:
            legacy_status = state.legacy_status
            force_status = state.force_status
        if legacy_status is not None and route.startswith("/v1/continuity/"):
            self._send(
                legacy_status,
                {
                    "success": False,
                    "error": "legacy daemon has no continuity extension",
                    "code": "http_error",
                },
            )
            return
        if force_status is not None:
            self._send(
                force_status,
                {
                    "success": False,
                    "error": "forced server failure",
                    "code": "unavailable",
                },
            )
            return
        if route == "/v1/continuity/capabilities" and method == "GET":
            self._send(200, state.capabilities())
            return
        if route == "/v1/continuity/append" and method == "POST":
            self._send_outcome(state.append(body))
            return
        if route == "/v1/continuity/resume" and method == "POST":
            self._send_outcome(state.resume(body))
            return
        if route == "/v1/continuity/acknowledge" and method == "POST":
            self._send_outcome(state.acknowledge(body))
            return
        self._send(
            404,
            {"success": False, "error": "not found", "code": "http_error"},
        )

    def do_GET(self) -> None:  # noqa: N802
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802
        self._handle("POST")


class MockContinuityServer:
    def __init__(self, state: Optional[MockContinuityState] = None) -> None:
        self.state = state or MockContinuityState()
        self._server: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self.base_url = ""

    def start(self) -> "MockContinuityServer":
        server = ThreadingHTTPServer(("127.0.0.1", 0), _MockHandler)
        server.daemon_threads = True
        server.state = self.state  # type: ignore[attr-defined]
        self._server = server
        self._thread = threading.Thread(
            target=server.serve_forever,
            kwargs={"poll_interval": 0.02},
            daemon=True,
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

    def __enter__(self) -> "MockContinuityServer":
        return self.start()

    def __exit__(self, *exc_info: object) -> bool:
        self.stop()
        return False


class HermesContinuityTestBase(unittest.TestCase):
    _ENV_KEYS = (
        "CORTEX_URL",
        "CORTEX_SCOPE",
        "CORTEX_TIMEOUT_S",
        "CORTEX_ALLOW_CLI",
        "CORTEX_CLI",
        "CORTEX_API_KEY",
        "HERMES_HOME",
    )

    def setUp(self) -> None:
        self._tmp = TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.home = Path(self._tmp.name) / "hermes"
        self.home.mkdir(parents=True)
        saved = {key: os.environ.get(key) for key in self._ENV_KEYS}

        def restore_env() -> None:
            for key, value in saved.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value

        self.addCleanup(restore_env)
        os.environ["CORTEX_ALLOW_CLI"] = "0"
        for key in (
            "CORTEX_URL",
            "CORTEX_SCOPE",
            "CORTEX_TIMEOUT_S",
            "CORTEX_CLI",
            "CORTEX_API_KEY",
            "HERMES_HOME",
        ):
            os.environ.pop(key, None)

        self.server = MockContinuityServer().start()
        self.addCleanup(self.server.stop)
        self.state = self.server.state

    def _write_sidecar(
        self,
        *,
        enabled: Optional[bool] = True,
        task_key: Optional[str] = TASK_KEY,
        recipient: Optional[str] = HERMES_PRINCIPAL,
        cursor_path: Optional[str] = None,
        url: Optional[str] = None,
        timeout_s: float = 1.0,
        scope: str = SCOPE,
    ) -> Path:
        payload: Dict[str, Any] = {
            "url": url or self.server.base_url,
            "scope": scope,
            "timeout_s": timeout_s,
        }
        if enabled is not None:
            payload["continuity_enabled"] = enabled
        if task_key is not None:
            payload["continuity_task_key"] = task_key
        if recipient is not None:
            payload["continuity_recipient"] = recipient
        if cursor_path is not None:
            payload["continuity_cursor_path"] = cursor_path
        path = self.home / "cortex.json"
        path.write_text(json.dumps(payload), encoding="utf-8")
        return path

    def _config(
        self,
        *,
        enabled: Optional[bool] = True,
        task_key: Optional[str] = TASK_KEY,
        recipient: Optional[str] = HERMES_PRINCIPAL,
        cursor_path: Optional[str] = None,
        url: Optional[str] = None,
        timeout_s: float = 1.0,
        scope: str = SCOPE,
    ) -> continuity.HermesContinuityConfig:
        self._write_sidecar(
            enabled=enabled,
            task_key=task_key,
            recipient=recipient,
            cursor_path=cursor_path,
            url=url,
            timeout_s=timeout_s,
            scope=scope,
        )
        return continuity.HermesContinuityConfig.from_sidecar(str(self.home))

    def _manager(
        self,
        *,
        cursor_path: Optional[str] = None,
        enabled: Optional[bool] = True,
        timeout_s: float = 1.0,
    ) -> continuity.HermesContinuityManager:
        config = self._config(
            cursor_path=cursor_path,
            enabled=enabled,
            timeout_s=timeout_s,
        )
        return continuity.HermesContinuityManager(config, clock=lambda: NOW)

    def _seed(
        self,
        *,
        revision: int = 1,
        prior_revision: int = 0,
        evidence_id: str = "ev_handbook_workshop_hours",
        content_hash: str = HASH_A,
        capture_text: str = "",
    ) -> Dict[str, Any]:
        cp = _checkpoint(
            revision=revision,
            prior_revision=prior_revision,
            evidence_id=evidence_id,
            content_hash=content_hash,
            capture_text=capture_text,
        )
        return self.state.seed_checkpoint(cp)


class TestOptInConfig(HermesContinuityTestBase):
    def test_opt_in_off_parses_keys_and_makes_zero_network_calls(self) -> None:
        config = self._config(
            enabled=False,
            cursor_path="state/cursors/continuity.json",
        )
        self.assertFalse(config.enabled)
        self.assertFalse(config.continuity_enabled)
        self.assertEqual(TASK_KEY, config.task_key)
        self.assertEqual(HERMES_PRINCIPAL, config.recipient)
        self.assertTrue(
            config.continuity_cursor_path.endswith(
                str(Path("state") / "cursors" / "continuity.json")
            )
        )
        self.assertEqual(
            str(self.home / "state" / "cursors" / "continuity.json"),
            config.cursor_path,
        )

        manager = continuity.HermesContinuityManager(config, clock=lambda: NOW)
        self.assertIsNone(manager.on_initialize("hermes-sess-1"))
        self.assertIsNone(manager.on_session_switch("hermes-sess-2"))
        self.assertEqual("", manager.render_prefetch_block(1200))
        ack = manager.acknowledge_delivered()
        self.assertEqual("disabled", ack["status"])
        handoff = manager.on_turn_handoff([], recipient=PI_PRINCIPAL)
        self.assertEqual("disabled", handoff["status"])
        compress = manager.on_pre_compress([], source_refs=[])
        self.assertEqual("disabled", compress["status"])

        self.assertEqual([], self.state.requests)
        self.assertFalse(Path(config.cursor_path).exists())
        diagnostics = manager.diagnostics()
        self.assertFalse(diagnostics["enabled"])
        self.assertEqual("disabled", diagnostics["state"])
        self.assertEqual("none", diagnostics["transport"])

    def test_from_sidecar_defaults_cursor_path_and_requires_explicit_flag(self) -> None:
        self._write_sidecar(enabled=None)
        config = continuity.HermesContinuityConfig.from_sidecar(str(self.home))
        self.assertFalse(config.enabled)
        self.assertEqual(TASK_KEY, config.task_key)
        self.assertEqual(
            str(self.home / "cortex" / "continuity-cursor.json"),
            config.cursor_path,
        )

        side = {"continuity_enabled": "true", "continuity_task_key": "k", "continuity_recipient": "r"}
        enabled = continuity.HermesContinuityConfig.from_sidecar(
            str(self.home), sidecar=side
        )
        self.assertTrue(enabled.enabled)
        self.assertEqual("k", enabled.task_key)
        self.assertEqual("r", enabled.recipient)


class TestColdStartResumeRenderAck(HermesContinuityTestBase):
    def test_cold_start_resume_renders_refs_and_explicit_ack_advances_cursor(self) -> None:
        self._seed(capture_text="RAW_CAPTURE_SECRET_TEXT")
        manager = self._manager()

        resumed = manager.on_initialize("hermes-sess-1")
        self.assertEqual("ok", resumed["status"])
        requests = self.state.requests
        self.assertEqual(1, len(requests))
        self.assertEqual("POST", requests[0]["method"])
        self.assertEqual("/v1/continuity/resume", requests[0]["path"])
        body = requests[0]["body"]
        self.assertEqual(CONTINUITY_SCHEMA, body["schema"])
        self.assertEqual(SCOPE, body["scopeId"])
        self.assertEqual(TASK_KEY, body["sessionId"])
        self.assertEqual(HERMES_PRINCIPAL, body["principal"])
        self.assertEqual(HERMES_PRINCIPAL, body["recipient"])
        self.assertIsNone(body["cursor"])
        self.assertEqual(NOW, body["now"])
        self.assertEqual(1, len(manager.pending_changes))
        self.assertEqual(1, len(manager.pending_warnings))
        self.assertEqual(1, manager.pending_changes[0]["revision"])

        block = manager.render_prefetch_block(1200)
        self.assertTrue(block.startswith(FENCE_OPEN))
        self.assertTrue(block.endswith(FENCE_CLOSE))
        self.assertIn("refs=ev_handbook_workshop_hours#b7a1c2d3", block)
        self.assertIn("instruction: false", block)
        self.assertIn("[continuity warning revision=1 action=prefetch", block)
        self.assertIn("guidance: stale; withheld until revalidated", block)
        self.assertIn("workshop.project_a_allowance", block)
        self.assertNotIn("RAW_CAPTURE_SECRET_TEXT", block)
        self.assertNotIn("capture", block)
        self.assertLessEqual(len(block), 1200 * 4)
        # Rendering is purely local: no network call.
        self.assertEqual(1, len(self.state.requests))

        ack = manager.acknowledge_delivered()
        self.assertEqual("ok", ack["status"])
        self.assertEqual(2, len(self.state.requests))
        ack_request = self.state.requests[1]
        self.assertEqual("/v1/continuity/acknowledge", ack_request["path"])
        ack_body = ack_request["body"]
        self.assertEqual(CONTINUITY_SCHEMA, ack_body["schema"])
        self.assertEqual(TASK_KEY, ack_body["sessionId"])
        self.assertEqual(HERMES_PRINCIPAL, ack_body["recipient"])
        self.assertEqual(1, ack_body["revision"])
        self.assertIs(True, ack_body["delivered"])
        self.assertEqual({"revision": 1, "verifiedAt": NOW}, ack["result"]["cursor"])
        self.assertIs(True, ack["result"]["advanced"])

        cursor_data = json.loads(manager.cursor_path.read_text(encoding="utf-8"))
        cursor_values = list(cursor_data["cursors"].values())
        self.assertIn({"revision": 1, "verifiedAt": NOW}, cursor_values)
        self.assertEqual([], manager.pending_changes)
        self.assertEqual("", manager.render_prefetch_block(1200))

        diagnostics = manager.diagnostics()
        self.assertEqual("acknowledged", diagnostics["state"])
        self.assertEqual(1, diagnostics["acknowledged_revision"])
        self.assertEqual(1, diagnostics["warnings_shown"])
        self.assertEqual("closed", diagnostics["circuit_state"])
        dump = json.dumps(diagnostics, sort_keys=True)
        for sentinel in (
            TASK_KEY,
            HERMES_PRINCIPAL,
            "ev_handbook_workshop_hours",
            HASH_A,
            "RAW_CAPTURE_SECRET_TEXT",
            "workshop.project_a_allowance",
        ):
            self.assertNotIn(sentinel, dump)

    def test_ack_before_render_is_rejected_without_network_call(self) -> None:
        self._seed()
        manager = self._manager()
        self.assertEqual("ok", manager.on_initialize("hermes-sess-1")["status"])
        self.assertEqual(1, len(self.state.requests))

        early = manager.acknowledge_delivered()
        self.assertEqual("rejected", early["status"])
        self.assertEqual("continuity.not_delivered", early["code"])
        self.assertIs(True, early["retryable"])
        self.assertEqual(1, len(self.state.requests))

        self.assertTrue(manager.render_prefetch_block(1200).startswith(FENCE_OPEN))
        acked = manager.acknowledge_delivered()
        self.assertEqual("ok", acked["status"])
        self.assertEqual(2, len(self.state.requests))
        repeated = manager.acknowledge_delivered()
        self.assertEqual("continuity.not_delivered", repeated["code"])
        self.assertEqual(2, len(self.state.requests))

    def test_render_respects_small_token_budget(self) -> None:
        self._seed()
        manager = self._manager()
        self.assertEqual("ok", manager.on_initialize("hermes-sess-1")["status"])
        block = manager.render_prefetch_block(80)
        self.assertTrue(block.startswith(FENCE_OPEN))
        self.assertTrue(block.endswith(FENCE_CLOSE))
        self.assertLessEqual(len(block), 80 * 4)


class TestCrashBeforeAckRedelivery(HermesContinuityTestBase):
    def test_crash_before_ack_redelivers_refs_without_duplicate_warning(self) -> None:
        self._seed()
        config = self._config()
        first = continuity.HermesContinuityManager(config, clock=lambda: NOW)
        self.assertEqual("ok", first.on_initialize("hermes-sess-1")["status"])
        first_block = first.render_prefetch_block(1200)
        self.assertIn("[continuity warning revision=1 action=prefetch", first_block)
        self.assertIn("refs=ev_handbook_workshop_hours#b7a1c2d3", first_block)
        # Crash before ack: only the resume happened.
        self.assertEqual(
            ["/v1/continuity/resume"],
            self.state.paths(),
        )

        second = continuity.HermesContinuityManager(config, clock=lambda: NOW)
        resumed = second.on_initialize("hermes-sess-1")
        self.assertEqual("ok", resumed["status"])
        resume_bodies = self.state.bodies("/v1/continuity/resume")
        self.assertEqual(2, len(resume_bodies))
        self.assertIsNone(resume_bodies[-1]["cursor"])
        self.assertEqual(1, len(second.pending_changes))

        redelivered = second.render_prefetch_block(1200)
        self.assertIn("refs=ev_handbook_workshop_hours#b7a1c2d3", redelivered)
        self.assertIn("guidance: stale; withheld until revalidated", redelivered)
        self.assertNotIn("[continuity warning", redelivered)
        warning = second.last_warning
        self.assertIsNotNone(warning)
        assert warning is not None
        self.assertIs(False, warning["show"])
        self.assertEqual("duplicate", warning["reason"])
        self.assertIs(True, warning["withholdGuidance"])

        ack = second.acknowledge_delivered()
        self.assertEqual("ok", ack["status"])
        self.assertEqual(1, ack["result"]["revision"])
        self.assertEqual(1, len(self.state.cursors))
        self.assertEqual(1, next(iter(self.state.cursors.values()))["revision"])

        third = continuity.HermesContinuityManager(config, clock=lambda: NOW)
        self.assertEqual("ok", third.on_initialize("hermes-sess-1")["status"])
        third_resume = self.state.bodies("/v1/continuity/resume")[-1]
        self.assertEqual({"revision": 1, "verifiedAt": NOW}, third_resume["cursor"])
        self.assertEqual([], third.pending_changes)
        self.assertEqual("", third.render_prefetch_block(1200))
        self.assertEqual(1, second.diagnostics()["warnings_shown"])


class TestWarningDedupAndRevisionBump(HermesContinuityTestBase):
    def test_dedup_by_revision_and_action_and_fresh_warning_on_revision_bump(self) -> None:
        self._seed()
        manager = self._manager()
        self.assertEqual("ok", manager.on_initialize("hermes-sess-1")["status"])

        first = manager.render_prefetch_block(1200)
        self.assertIn("[continuity warning revision=1 action=prefetch", first)
        self.assertIn("instruction: false", first)
        self.assertIs(True, manager.last_warning["show"])

        duplicate = manager.render_prefetch_block(1200)
        self.assertNotIn("[continuity warning", duplicate)
        self.assertIn("guidance: stale; withheld until revalidated", duplicate)
        self.assertEqual("duplicate", manager.last_warning["reason"])
        self.assertIs(True, manager.last_warning["withholdGuidance"])

        # Same revision, a different action gets its own display slot.
        other_action = manager.render_prefetch_block(1200, action="first-edit")
        self.assertIn("[continuity warning revision=1 action=first-edit", other_action)
        self.assertIs(True, manager.last_warning["show"])

        self.assertEqual("ok", manager.acknowledge_delivered()["status"])
        self._seed(
            revision=2,
            prior_revision=1,
            evidence_id="ev_grant_project_a_four_hours",
            content_hash=HASH_B,
        )
        switched = manager.on_session_switch("hermes-sess-2")
        self.assertEqual("ok", switched["status"])
        self.assertEqual(2, manager.pending_changes[0]["revision"])

        bumped = manager.render_prefetch_block(1200)
        self.assertIn("refs=ev_grant_project_a_four_hours#c8d9e0f1", bumped)
        self.assertIn("[continuity warning revision=2 action=prefetch", bumped)
        self.assertIs(True, manager.last_warning["show"])
        self.assertNotEqual(first, bumped)

        bumped_duplicate = manager.render_prefetch_block(1200)
        self.assertNotIn("[continuity warning", bumped_duplicate)
        self.assertIn("guidance: stale; withheld until revalidated", bumped_duplicate)
        self.assertEqual("duplicate", manager.last_warning["reason"])


class TestCircuitBreakerAndLegacyDegradation(HermesContinuityTestBase):
    def test_circuit_breaker_trips_on_transport_failure_per_instance(self) -> None:
        config_one = self._config(timeout_s=0.5, cursor_path="c1.json")
        manager_one = continuity.HermesContinuityManager(config_one, clock=lambda: NOW)
        config_two = self._config(timeout_s=0.5, cursor_path="c2.json")
        manager_two = continuity.HermesContinuityManager(config_two, clock=lambda: NOW)
        self.assertEqual("ok", manager_one.on_initialize("sess-1")["status"])
        self.assertEqual("ok", manager_two.on_initialize("sess-2")["status"])
        transport_one = manager_one.transport
        transport_two = manager_two.transport
        self.assertIsNotNone(transport_one)
        self.assertIsNotNone(transport_two)
        self.assertFalse(transport_one.is_circuit_open())
        self.assertFalse(transport_two.is_circuit_open())

        self.server.stop()
        requests_before = len(self.state.requests)
        offline = manager_one.on_session_switch("sess-offline")
        self.assertEqual("rejected", offline["status"])
        self.assertEqual("continuity.interrupted", offline["code"])
        self.assertIs(True, offline["retryable"])
        self.assertTrue(transport_one.is_circuit_open())
        diagnostics = manager_one.diagnostics()
        self.assertEqual("open", diagnostics["circuit_state"])
        self.assertIs(False, diagnostics["daemon_reachable"])
        self.assertGreaterEqual(diagnostics["consecutive_failures"], 1)

        requests_after_first = len(self.state.requests)
        self.assertEqual(requests_before, requests_after_first)
        while_open = manager_one.on_session_switch("sess-offline-2")
        self.assertEqual("rejected", while_open["status"])
        self.assertIs(True, while_open["retryable"])
        self.assertEqual(requests_after_first, len(self.state.requests))
        self.assertTrue(transport_one.is_circuit_open())

        # The second instance owns its own breaker and stays closed.
        self.assertFalse(transport_two.is_circuit_open())
        self.assertEqual(
            "closed", transport_two.circuit_status()["circuit_state"]
        )

    def test_http_500_is_typed_interrupted_and_keeps_breaker_closed(self) -> None:
        manager = self._manager()
        self.assertEqual("ok", manager.on_initialize("sess-1")["status"])
        self.state.force_status = 500
        failed = manager.on_session_switch("sess-failed")
        self.assertEqual("rejected", failed["status"])
        self.assertEqual("continuity.interrupted", failed["code"])
        self.assertIs(True, failed["retryable"])
        transport = manager.transport
        self.assertFalse(transport.is_circuit_open())
        self.assertEqual("closed", transport.circuit_status()["circuit_state"])
        self.assertEqual("error", manager.diagnostics()["state"])

        self.state.force_status = None
        recovered = manager.on_session_switch("sess-recovered")
        self.assertEqual("ok", recovered["status"])

    def test_legacy_daemon_404_and_501_degrade_to_typed_unsupported(self) -> None:
        for status in (404, 501):
            with self.subTest(status=status):
                tmp = TemporaryDirectory()
                self.addCleanup(tmp.cleanup)
                home = Path(tmp.name) / "hermes"
                home.mkdir(parents=True)
                with MockContinuityServer() as legacy_server:
                    legacy_server.state.legacy_status = status
                    sidecar = {
                        "url": legacy_server.base_url,
                        "scope": SCOPE,
                        "timeout_s": 0.5,
                        "continuity_enabled": True,
                        "continuity_task_key": TASK_KEY,
                        "continuity_recipient": HERMES_PRINCIPAL,
                        "continuity_cursor_path": "cursor.json",
                    }
                    (home / "cortex.json").write_text(
                        json.dumps(sidecar), encoding="utf-8"
                    )
                    config = continuity.HermesContinuityConfig.from_sidecar(
                        str(home)
                    )
                    manager = continuity.HermesContinuityManager(
                        config, clock=lambda: NOW
                    )
                    outcome = manager.on_initialize("sess-legacy")
                    self.assertEqual("unsupported", outcome["status"])
                    self.assertEqual("older_daemon", outcome["reason"])
                    self.assertEqual(
                        CONTINUITY_SCHEMA, outcome["supportedSchema"]
                    )
                    self.assertEqual(
                        ["/v1/continuity/resume"], legacy_server.state.paths()
                    )
                    self.assertEqual("", manager.render_prefetch_block(1200))

                    switched = manager.on_session_switch("sess-legacy-2")
                    self.assertEqual("unsupported", switched["status"])
                    self.assertEqual("older_daemon", switched["reason"])
                    ack = manager.acknowledge_delivered()
                    self.assertEqual("unsupported", ack["status"])
                    handoff = manager.on_turn_handoff(
                        [], recipient=PI_PRINCIPAL
                    )
                    self.assertEqual("unsupported", handoff["status"])
                    self.assertEqual(
                        ["/v1/continuity/resume"], legacy_server.state.paths()
                    )
                    diagnostics = manager.diagnostics()
                    self.assertTrue(diagnostics["degraded"])
                    self.assertEqual(
                        "older_daemon", diagnostics["degraded_reason"]
                    )
                    self.assertEqual("unsupported", diagnostics["state"])


class TestHermesToPiHandoff(HermesContinuityTestBase):
    def test_pre_compress_appends_refs_only_handoff_and_is_idempotent(self) -> None:
        manager = self._manager()
        self.assertEqual("ok", manager.on_initialize("hermes-sess-1")["status"])
        ref_one = {
            "scopeId": SCOPE,
            "evidenceId": "ev_decision_ms",
            "contentHash": HASH_A,
            "beliefId": "bel_api_requires_ms",
        }
        ref_two = {
            "scopeId": SCOPE,
            "evidenceId": "ev_exception_exporter",
            "contentHash": HASH_B,
        }
        messages = [
            {"role": "user", "content": "SECRET_TRANSCRIPT_USE_MILLISECONDS"},
            {"role": "assistant", "content": "SECRET_TRANSCRIPT_REPLY"},
        ]
        outcome = manager.on_pre_compress(
            messages,
            source_refs=[ref_one],
            unresolved_settings=["durations.legacy_exporter"],
            recipient=PI_PRINCIPAL,
            require_checkpoint=True,
        )
        self.assertEqual("ok", outcome["status"])
        self.assertEqual(1, outcome["result"]["ack"]["revision"])
        self.assertIs(False, outcome["result"]["duplicate"])
        append_bodies = self.state.bodies("/v1/continuity/append")
        self.assertEqual(1, len(append_bodies))
        append_body = append_bodies[0]
        self.assertEqual({"schema", "checkpoint"}, set(append_body))
        checkpoint = append_body["checkpoint"]
        self.assertTrue(set(checkpoint) <= ALLOWED_CHECKPOINT_KEYS)
        self.assertEqual(CONTINUITY_SCHEMA, checkpoint["schema"])
        self.assertEqual(SCOPE, checkpoint["scopeId"])
        self.assertEqual(TASK_KEY, checkpoint["sessionId"])
        self.assertEqual(HERMES_PRINCIPAL, checkpoint["sender"])
        self.assertEqual(HERMES_PRINCIPAL, checkpoint["actor"])
        self.assertEqual(PI_PRINCIPAL, checkpoint["recipient"])
        self.assertEqual(1, checkpoint["sequence"])
        self.assertEqual(0, checkpoint["priorSequence"])
        self.assertEqual([ref_one], checkpoint["sourceRefs"])
        self.assertEqual(
            ["durations.legacy_exporter"], checkpoint["unresolvedSettings"]
        )
        self.assertIsNone(checkpoint["lastAcknowledgedRevision"])
        self.assertIsNone(checkpoint["captureCommitment"])
        self.assertNotIn("capture", checkpoint)
        self.assertIsInstance(checkpoint["signature"], str)
        self.assertTrue(0 < len(checkpoint["signature"]) <= 256)
        serialized = json.dumps(append_body)
        self.assertNotIn("SECRET_TRANSCRIPT", serialized)
        self.assertNotIn("SECRET_TRANSCRIPT", manager.render_prefetch_block(1200))
        self.assertEqual(1, len(self.state.entries()))

        # Repeating the same refs-only handoff is idempotent (cached ack,
        # zero duplicate server entries and zero additional append call).
        repeated = manager.on_pre_compress(
            messages,
            source_refs=[ref_one],
            unresolved_settings=["durations.legacy_exporter"],
            recipient=PI_PRINCIPAL,
            require_checkpoint=True,
        )
        self.assertEqual("ok", repeated["status"])
        self.assertIs(True, repeated["result"]["duplicate"])
        self.assertEqual(1, repeated["result"]["ack"]["revision"])
        self.assertEqual(1, len(self.state.bodies("/v1/continuity/append")))
        self.assertEqual(1, len(self.state.entries()))

        second = manager.on_turn_handoff(
            [ref_two],
            recipient=PI_PRINCIPAL,
            unresolved_settings=["durations.legacy_exporter"],
        )
        self.assertEqual("ok", second["status"])
        self.assertEqual(2, second["result"]["ack"]["revision"])
        self.assertIs(False, second["result"]["duplicate"])
        self.assertEqual(2, len(self.state.entries()))
        entries = self.state.entries()
        self.assertEqual(2, entries[1]["checkpoint"]["sequence"])
        self.assertEqual(1, entries[1]["checkpoint"]["priorSequence"])
        self.assertNotEqual(
            entries[0]["checkpoint"]["checkpointId"],
            entries[1]["checkpoint"]["checkpointId"],
        )
        self.assertEqual(2, len(self.state.bodies("/v1/continuity/append")))

    def test_interrupted_compaction_append_retries_exact_bytes(self) -> None:
        manager = self._manager()
        self.assertEqual("ok", manager.on_initialize("hermes-sess-1")["status"])
        ref = {
            "scopeId": SCOPE,
            "evidenceId": "ev_compaction_decision",
            "contentHash": HASH_A,
        }
        self.state.interrupt_next_append = True
        outcome = manager.on_pre_compress(
            [{"role": "user", "content": "SECRET_COMPACT_TRANSCRIPT"}],
            source_refs=[ref],
            recipient=PI_PRINCIPAL,
            require_checkpoint=True,
        )
        self.assertEqual("ok", outcome["status"])
        self.assertIs(True, outcome["result"]["duplicate"])
        self.assertEqual(1, outcome["result"]["ack"]["revision"])
        append_bodies = self.state.bodies("/v1/continuity/append")
        self.assertEqual(2, len(append_bodies))
        self.assertEqual(append_bodies[0], append_bodies[1])
        self.assertEqual(1, len(self.state.entries()))
        self.assertNotIn(
            "SECRET_COMPACT_TRANSCRIPT", json.dumps(append_bodies[0])
        )
        self.assertEqual("ok", manager.diagnostics()["last_append_status"])

    def test_require_checkpoint_fails_closed_when_append_is_not_durable(self) -> None:
        manager = self._manager(timeout_s=0.5)
        self.assertEqual("ok", manager.on_initialize("hermes-sess-1")["status"])
        self.server.stop()
        ref = {
            "scopeId": SCOPE,
            "evidenceId": "ev_compaction_decision",
            "contentHash": HASH_A,
        }
        with self.assertRaises(RuntimeError) as caught:
            manager.on_pre_compress(
                [{"role": "user", "content": "SECRET_COMPACT_TRANSCRIPT"}],
                source_refs=[ref],
                recipient=PI_PRINCIPAL,
                require_checkpoint=True,
            )
        self.assertIn("BLOCKED_MISSING_PREREQUISITE", str(caught.exception))
        self.assertEqual("rejected", manager.last_append["status"])


class TestEd25519CheckpointSignerFallback(unittest.TestCase):
    def test_openssl_fallback_signs_ed25519_with_file_input(self) -> None:
        import builtins
        import shutil
        import subprocess
        from unittest import mock

        if shutil.which("openssl") is None:
            self.skipTest("openssl CLI not installed")
        with TemporaryDirectory(prefix="cortex-ed25519-fallback-") as tmp:
            root = Path(tmp)
            key_path = root / "key.pem"
            pub_path = root / "pub.pem"
            subprocess.run(
                ["openssl", "genpkey", "-algorithm", "ED25519", "-out", str(key_path)],
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=10,
            )
            subprocess.run(
                [
                    "openssl",
                    "pkey",
                    "-in",
                    str(key_path),
                    "-pubout",
                    "-out",
                    str(pub_path),
                ],
                check=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=10,
            )
            real_import = builtins.__import__

            def _block_cryptography(name: str, *args: Any, **kwargs: Any) -> Any:
                if name == "cryptography" or name.startswith("cryptography."):
                    raise ModuleNotFoundError("No module named 'cryptography'")
                return real_import(name, *args, **kwargs)

            unsigned = {
                "schema": CONTINUITY_SCHEMA,
                "checkpointId": "chk_hermes_fallback",
                "scopeId": SCOPE,
                "sessionId": TASK_KEY,
                "turnId": "hermes-pre-compress-fallback",
                "sender": HERMES_PRINCIPAL,
                "recipient": PI_PRINCIPAL,
                "sequence": 1,
                "priorSequence": 0,
                "sourceRefs": [
                    {
                        "scopeId": SCOPE,
                        "evidenceId": "ev_compaction_decision",
                        "contentHash": HASH_A,
                    }
                ],
                "unresolvedSettings": [],
                "lastAcknowledgedRevision": None,
                "actor": HERMES_PRINCIPAL,
                "createdAt": NOW,
                "captureCommitment": None,
            }
            with mock.patch("builtins.__import__", side_effect=_block_cryptography):
                signer = continuity.make_ed25519_checkpoint_signer(
                    key_path.read_text(encoding="utf-8")
                )
            signature = signer(copy.deepcopy(unsigned))
            self.assertEqual(128, len(signature))
            self.assertEqual(signature.lower(), signature)
            payload = {
                "actor": unsigned["actor"],
                "scopeId": unsigned["scopeId"],
                "checkpoint": unsigned,
            }
            data_path = root / "payload.bin"
            sig_path = root / "sig.bin"
            data_path.write_bytes(
                json.dumps(
                    payload,
                    sort_keys=True,
                    separators=(",", ":"),
                    ensure_ascii=False,
                ).encode("utf-8")
            )
            sig_path.write_bytes(bytes.fromhex(signature))
            verify = subprocess.run(
                [
                    "openssl",
                    "pkeyutl",
                    "-verify",
                    "-rawin",
                    "-pubin",
                    "-inkey",
                    str(pub_path),
                    "-in",
                    str(data_path),
                    "-sigfile",
                    str(sig_path),
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                timeout=10,
            )
            self.assertEqual(
                0,
                verify.returncode,
                verify.stderr.decode("utf-8", "replace"),
            )


if __name__ == "__main__":  # pragma: no cover - manual invocation
    unittest.main()
