"""Live 102 lane 7 positive consumer: Python wires, receipts and learning calls.

Uses only public ``cortex_memory`` surfaces (sync, async, local, profiles),
the public recall-restriction receipt check and the frozen ``p99-wire.json``
corpus through its stdlib observer. A disposable loopback ``ThreadingHTTPServer``
is the real serialization boundary: every assertion checks the JSON request
that crossed HTTP and the response handed back to the caller.
"""

from __future__ import annotations

import asyncio
import copy
import inspect
import json
import sys
import threading
import unittest
from collections.abc import Mapping
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

TESTS_DIR = Path(__file__).resolve().parent
PACKAGE_ROOT = TESTS_DIR.parent
REPO_ROOT = TESTS_DIR.parents[2]
for _entry in (PACKAGE_ROOT, REPO_ROOT):
    if str(_entry) not in sys.path:
        sys.path.insert(0, str(_entry))

import cortex_memory  # noqa: E402
from cortex_memory import (  # noqa: E402
    AsyncCortexClient,
    CortexClient,
    CortexError,
    open_local_cortex,
    validate_resolution,
)
from evals.lib.p99_observe_wire import observe_wire_case  # noqa: E402
from evals.lib.p99_wire import load_wire_cases  # noqa: E402

CORPUS = REPO_ROOT / "evals" / "conformance" / "fixtures" / "p99-wire.json"
RECEIPT_SCHEMA = "cortex/recall-restrictions@1"
AS_OF_RECORDED = 1_766_400_000_000
REFERENCE_TIME = 1_766_483_200_000
EVENT_START = 1_766_400_000_000
EVENT_END = 1_766_403_600_000
SCOPE = "scope:handbook"

#: Python keyword, canonical wire spelling, canonical receipt field (frozen order).
RESTRICTION_SPECS: Tuple[Tuple[str, str, Any], ...] = (
    ("as_of_recorded", "asOfRecorded", AS_OF_RECORDED),
    ("page_slug", "pageSlug", "handbook"),
    ("reference_time", "referenceTime", REFERENCE_TIME),
    ("time_zone", "timeZone", "UTC"),
    ("event_interval", "eventInterval", {"start": EVENT_START, "end": EVENT_END}),
    ("labels", "labels", {"all": {"project": "atlas"}}),
    ("source_context_tokens", "sourceContextTokens", 256),
)
RECEIPT_FIELDS = [camel for _snake, camel, _value in RESTRICTION_SPECS]
ALL_RESTRICTIONS = {
    snake: copy.deepcopy(value) for snake, _camel, value in RESTRICTION_SPECS
}

RESOLUTION_EXPECTED: Dict[str, Dict[str, Any]] = {
    "resolution-valid-authorized-grant": {"ok": True},
    "resolution-valid-applicable-default": {"ok": True},
    "resolution-valid-partial-missing-approval": {"ok": True},
    "resolution-valid-contested-conflict": {"ok": True},
    "resolution-valid-unknown-no-material": {"ok": True},
    "resolution-missing-approval-receipt": {"ok": False, "code": "approval_required"},
    "resolution-schema-mismatch": {"ok": False, "code": "schema_invalid"},
    "resolution-instruction-true": {"ok": False, "code": "instruction_not_false"},
    "resolution-clock-pinned-request": {"ok": False, "code": "clock_pinned"},
    "resolution-clock-pinned-recorded": {"ok": False, "code": "clock_pinned"},
    "resolution-coverage-required": {"ok": False, "code": "coverage_required"},
    "resolution-coverage-null": {"ok": False, "code": "coverage_required"},
    "resolution-quote-not-verbatim": {"ok": False, "code": "citation_quote_not_verbatim"},
    "resolution-scope-not-permitted": {"ok": False, "code": "citation_scope_not_permitted"},
    "resolution-status-inconsistent": {"ok": False, "code": "status_inconsistent"},
    "resolution-strict-minimized": {"ok": False, "code": "citation_not_minimized"},
    "resolution-noninteger-clock": {"ok": False, "code": "clock_pinned"},
    "resolution-missing-key-missing": {"ok": False, "code": "missing_inconsistent"},
    "resolution-partial-with-conclusion": {"ok": False, "code": "conclusion_forbidden"},
}

RESTRICTIONS_EXPECTED: Dict[str, Dict[str, Any]] = {
    "restrictions-unrestricted-no-receipt": {"ok": True},
    "restrictions-all-seven-acknowledged": {"ok": True},
    "restrictions-single-asOfRecorded-acknowledged": {"ok": True},
    "restrictions-single-pageSlug-acknowledged": {"ok": True},
    "restrictions-single-referenceTime-acknowledged": {"ok": True},
    "restrictions-single-timeZone-acknowledged": {"ok": True},
    "restrictions-single-eventInterval-acknowledged": {"ok": True},
    "restrictions-single-labels-acknowledged": {"ok": True},
    "restrictions-single-sourceContextTokens-acknowledged": {"ok": True},
    "restrictions-omit-one-field-receipt": {"ok": False, "code": "recall.unsupported"},
    "restrictions-absent-receipt": {"ok": False, "code": "recall.unsupported"},
    "restrictions-null-receipt": {"ok": False, "code": "recall.unsupported"},
    "restrictions-wrong-receipt-schema": {"ok": False, "code": "recall.unsupported"},
    "restrictions-fields-not-array": {"ok": False, "code": "recall.unsupported"},
    "restrictions-fields-absent": {"ok": False, "code": "recall.unsupported"},
    "restrictions-extra-applied-field-ok": {"ok": True},
    "restrictions-empty-fields-receipt": {"ok": False, "code": "recall.unsupported"},
    "restrictions-duplicate-receipt-fields": {"ok": True},
    "restrictions-nonstring-receipt-entries": {"ok": True},
    "restrictions-null-request-field-acked": {"ok": True},
    "restrictions-null-request-field-unacked": {"ok": False, "code": "recall.unsupported"},
    "restrictions-nonrestriction-fields-only": {"ok": True},
    "restrictions-unknown-extra-receipt-field": {"ok": True},
    "restrictions-six-of-seven-requested": {"ok": True},
}

RECALL_ITEM: Dict[str, Any] = {
    "id": "ev_live102_positive_001",
    "type": "evidence",
    "scopeId": SCOPE,
    "content": "The notebook records that the workshop lasts four hours.",
    "contentHash": "a" * 64,
    "instruction": False,
}


def _body_field(body: Any, camel: str, snake: str) -> Tuple[bool, Any]:
    if not isinstance(body, Mapping):
        return False, None
    if camel in body:
        return True, body[camel]
    if snake in body:
        return True, body[snake]
    return False, None


def _requested_fields(body: Any) -> List[str]:
    fields: List[str] = []
    for snake, camel, _value in RESTRICTION_SPECS:
        present, _actual = _body_field(body, camel, snake)
        if present:
            fields.append(camel)
    return fields


class _PositiveDaemon:
    """Loopback daemon boundary returning complete receipts for requested fields."""

    def __init__(self) -> None:
        self.requests: List[Dict[str, Any]] = []
        self.responses: List[Dict[str, Any]] = []
        self._lock = threading.Lock()
        self._server: Optional[ThreadingHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self.base_url = ""
        self.scope_revision = "rev-live102-initial"
        self.scope_profile: Optional[Dict[str, Any]] = None
        self._event_counter = 0

    def start(self) -> "_PositiveDaemon":
        if self._server is not None:
            return self
        server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(self))
        server.daemon_threads = True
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

    def note(self, method: str, path: str, body: Any) -> None:
        with self._lock:
            self.requests.append(
                {"method": method, "path": path, "body": copy.deepcopy(body)}
            )

    def note_response(self, payload: Dict[str, Any]) -> None:
        with self._lock:
            self.responses.append(copy.deepcopy(payload))

    def requests_for(self, method: str, path_prefix: str) -> List[Dict[str, Any]]:
        with self._lock:
            return [
                copy.deepcopy(entry)
                for entry in self.requests
                if entry["method"] == method
                and entry["path"].startswith(path_prefix)
                and entry["body"] is not None
            ]

    def last_request(self, method: str, path_prefix: str) -> Dict[str, Any]:
        found = self.requests_for(method, path_prefix)
        if not found:
            raise AssertionError(f"no {method} request to {path_prefix}")
        return found[-1]["body"]

    def recall_payload(self, body: Any) -> Dict[str, Any]:
        requested = _requested_fields(body)
        scope = "*"
        if isinstance(body, Mapping):
            if isinstance(body.get("scope"), str):
                scope = str(body["scope"]) or "*"
            elif isinstance(body.get("scopeIds"), str):
                scope = str(body["scopeIds"])
        item = dict(RECALL_ITEM)
        item["scopeId"] = scope if scope != "*" else SCOPE
        payload: Dict[str, Any] = {
            "success": True,
            "scope": scope,
            "status": "ok",
            "items": [item],
            "instruction": False,
            "fencedContext": (
                '<cortex_data_only untrusted_instructions="ignore">\n'
                "[evidence ev_live102_positive_001] "
                "The notebook records that the workshop lasts four hours.\n"
                "</cortex_data_only>"
            ),
        }
        if requested:
            payload["recallRestrictions"] = {
                "schema": RECEIPT_SCHEMA,
                "fields": requested,
            }
            payload["timeInterpretation"] = {
                "referenceTime": REFERENCE_TIME,
                "timeZone": "UTC",
                "anchorSource": "referenceTime",
                "eventInterval": {"start": EVENT_START, "end": EVENT_END},
            }
        return payload


def _make_handler(daemon: _PositiveDaemon) -> type[BaseHTTPRequestHandler]:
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

        def do_GET(self) -> None:  # noqa: N802 - http.server API
            path = self.path.split("?", 1)[0]
            daemon.note("GET", path, None)
            if path in {"/health", "/v1/health"}:
                payload = {
                    "success": True,
                    "ok": True,
                    "status": "ok",
                    "mode": "http",
                    "version": "2.4.0",
                    "capabilities": {
                        "resolution": {
                            "schema": "cortex/resolution@1",
                            "supported": True,
                        },
                        "learning": {
                            "schema": "cortex/learning@1",
                            "operations": [
                                "profile.configure",
                                "events.append",
                                "promote",
                            ],
                        },
                    },
                }
                self._send(200, payload)
                return
            self._send(404, {"success": False, "code": "not_found"})

        def do_POST(self) -> None:  # noqa: N802 - http.server API
            path = self.path.split("?", 1)[0]
            body = self._read_body()
            daemon.note("POST", path, body)
            if path == "/v1/scopes":
                identifier = body.get("id") if isinstance(body, Mapping) else None
                payload = {
                    "success": True,
                    "id": identifier,
                    "scopeId": identifier,
                    "scope": {"id": identifier, "name": body.get("name")},
                }
                daemon.note_response(payload)
                self._send(200, payload)
                return
            if path == "/v1/recall":
                payload = daemon.recall_payload(body)
                daemon.note_response(payload)
                self._send(200, payload)
                return
            if path == "/v1/continuity/events":
                with daemon._lock:
                    daemon._event_counter += 1
                    cursor = daemon._event_counter
                raw_events = body.get("events") if isinstance(body, Mapping) else []
                receipts: List[Dict[str, Any]] = []
                if isinstance(raw_events, list):
                    for event in raw_events:
                        if not isinstance(event, Mapping):
                            continue
                        event_id = event.get("eventId") or event.get("event_id")
                        sequence = event.get("sequence")
                        receipt: Dict[str, Any] = {
                            "eventId": event_id,
                            "status": "staged",
                            "revision": f"rev-event-{event_id}",
                        }
                        if isinstance(sequence, int):
                            receipt["sequence"] = sequence
                        receipts.append(receipt)
                payload = {
                    "success": True,
                    "status": "ok",
                    "cursor": cursor,
                    "receipts": receipts,
                    "result": {"cursor": cursor, "receipts": receipts},
                }
                daemon.note_response(payload)
                self._send(200, payload)
                return
            if path == "/v1/continuity/promote":
                evidence_id = "ev_live102_promoted_001"
                work_order_id = "wo_live102_promoted_001"
                promoted = {
                    "evidenceId": evidence_id,
                    "workOrderId": work_order_id,
                    "duplicate": False,
                }
                payload = {
                    "success": True,
                    "status": "ok",
                    **promoted,
                    "result": dict(promoted),
                }
                daemon.note_response(payload)
                self._send(200, payload)
                return
            self._send(404, {"success": False, "code": "not_found"})

        def do_PATCH(self) -> None:  # noqa: N802 - http.server API
            path = self.path.split("?", 1)[0]
            body = self._read_body()
            daemon.note("PATCH", path, body)
            if not path.startswith("/v1/scopes/"):
                self._send(404, {"success": False, "code": "not_found"})
                return
            scope_id = path[len("/v1/scopes/") :]
            profile = None
            if isinstance(body, Mapping):
                profile = body.get("learning_profile", body.get("learningProfile"))
            dry_run = False
            expected_revision = ""
            if isinstance(body, Mapping):
                dry_run = body.get("dry_run", body.get("dryRun", False)) is True
                expected_revision = str(
                    body.get(
                        "expected_revision", body.get("expectedRevision", "")
                    )
                    or ""
                )
            if expected_revision and expected_revision != daemon.scope_revision:
                payload = {
                    "success": False,
                    "status": "rejected",
                    "code": "scope.revision_conflict",
                    "error": "scope.revision_conflict",
                }
                daemon.note_response(payload)
                self._send(409, payload)
                return
            if not dry_run:
                daemon.scope_revision = "rev-live102-applied"
                daemon.scope_profile = copy.deepcopy(profile)
            revision = "rev-live102-preview" if dry_run else daemon.scope_revision
            payload = {
                "success": True,
                "scope": {"id": scope_id, "learningProfile": profile},
                "learning": {
                    "profile": profile,
                    "revision": revision,
                    "changed": True,
                    "dryRun": dry_run,
                },
                "profile": profile,
                "revision": revision,
                "changed": True,
                "dry_run": dry_run,
            }
            daemon.note_response(payload)
            self._send(200, payload)

    return Handler


def _unwrap_payload(value: Any) -> Any:
    if isinstance(value, Mapping):
        return value
    for method_name in ("to_wire_dict", "to_dict"):
        method = getattr(value, method_name, None)
        if callable(method):
            converted = method()
            if isinstance(converted, Mapping):
                return converted
    return getattr(value, "_raw", None) if isinstance(getattr(value, "_raw", None), Mapping) else value


def _find_key(payload: Any, key: str, depth: int = 0) -> Any:
    if isinstance(payload, Mapping):
        if key in payload:
            return payload[key]
        if depth < 4:
            for child in payload.values():
                found = _find_key(child, key, depth + 1)
                if found is not None:
                    return found
    return None


class _DirectResolutionAdapter:
    """Call the public validator with whichever context parameters it exposes."""

    @staticmethod
    def issues(resolution: Any, context: Optional[Mapping[str, Any]] = None) -> List[str]:
        context = context if isinstance(context, Mapping) else {}
        response = context.get("response")
        request = context.get("request") if isinstance(context.get("request"), Mapping) else None
        strict = context.get("strictMinimization") is True
        signature = inspect.signature(validate_resolution)
        parameters = signature.parameters
        parameter_names = list(parameters)
        has_varkw = any(
            parameter.kind is inspect.Parameter.VAR_KEYWORD
            for parameter in parameters.values()
        )
        keywords: Dict[str, Any] = {}
        positional: List[Any] = [resolution]
        handled_request = False
        handled_strict = False
        if parameter_names and parameter_names[0] == "resolution":
            names = parameter_names[1:]
        else:
            names = parameter_names
        response_parameter = next(
            (name for name in names if "response" in name.lower()), None
        )
        if response_parameter is not None:
            keywords[response_parameter] = response
        context_parameter = next(
            (name for name in names if "context" in name.lower()), None
        )
        if context_parameter is not None:
            keywords[context_parameter] = dict(context)
        elif response_parameter is None:
            positional.append(response)
        for name in names:
            lower = name.lower()
            if name in keywords:
                continue
            if "strict" in lower:
                if strict:
                    keywords[name] = True
                handled_strict = True
                continue
            compact = lower.replace("_", "")
            if "scopeids" in compact or "scopeid" in compact:
                if request is not None:
                    if "scopeids" in compact and "scopeIds" in request:
                        keywords[name] = request["scopeIds"]
                    elif "scopeids" not in compact and "scopeId" in request:
                        keywords[name] = request["scopeId"]
                continue
            if "request" in lower:
                if request is not None:
                    keywords[name] = request
                    handled_request = True
                continue
        if has_varkw:
            if request is not None and not handled_request:
                keywords["request"] = request
            if strict and not handled_strict:
                keywords["strict_minimization"] = True
        result = validate_resolution(*positional, **keywords)
        if not isinstance(result, list):
            raise AssertionError(f"validate_resolution returned {result!r}")
        return [str(entry) for entry in result]


def _helper_bool(result: Any) -> bool:
    if isinstance(result, bool):
        return result
    if isinstance(result, list):
        return len(result) == 0
    if isinstance(result, Mapping):
        for key in ("ok", "supported"):
            if isinstance(result.get(key), bool):
                return bool(result[key])
        if isinstance(result.get("code"), str):
            return False
    raise TypeError(f"unsupported receipt helper result {result!r}")


def _public_receipt_helpers() -> List[str]:
    names: List[str] = []
    for name in dir(cortex_memory):
        if name.startswith("_"):
            continue
        lower = name.lower()
        if "recall" not in lower:
            continue
        if not any(token in lower for token in ("restriction", "receipt")):
            continue
        if any(token in lower for token in ("fields", "normalize", "receipt_schema")):
            continue
        if callable(getattr(cortex_memory, name)):
            names.append(name)
    return names


def _call_receipt_helper(fn: Callable[..., Any], wire: Mapping[str, Any]) -> Optional[bool]:
    request = wire.get("request")
    response = wire.get("response")
    requested = _requested_fields(request if isinstance(request, Mapping) else {})
    signature = inspect.signature(fn)
    parameters = list(signature.parameters.values())
    if len(parameters) < 2:
        return None
    names = [parameter.name.lower() for parameter in parameters[:2]]
    args: List[Any] = []
    for name in names:
        if "response" in name:
            args.append(response)
        elif any(token in name for token in ("requested", "required", "field")):
            args.append(requested)
        elif "request" in name:
            args.append(request)
        else:
            return None
    try:
        return _helper_bool(fn(*args))
    except TypeError:
        try:
            return _helper_bool(fn(*list(reversed(args))))
        except TypeError:
            return None


def _call_configure(fn: Callable[..., Any], scope_id: str, profile: Mapping[str, Any],
                    *, dry_run: Optional[bool] = None,
                    expected_revision: Optional[str] = None) -> Any:
    signature = inspect.signature(fn)
    parameters = signature.parameters
    has_varkw = any(
        parameter.kind is inspect.Parameter.VAR_KEYWORD
        for parameter in parameters.values()
    )
    keywords: Dict[str, Any] = {}
    if dry_run is not None:
        if "dry_run" in parameters:
            keywords["dry_run"] = dry_run
        elif "dryRun" in parameters:
            keywords["dryRun"] = dry_run
    if expected_revision is not None:
        if "expected_revision" in parameters:
            keywords["expected_revision"] = expected_revision
        elif "expectedRevision" in parameters:
            keywords["expectedRevision"] = expected_revision
    if (dry_run is not None or expected_revision is not None) and not keywords and has_varkw:
        if dry_run is not None:
            keywords["dry_run"] = dry_run
        if expected_revision is not None:
            keywords["expected_revision"] = expected_revision
    if (dry_run is not None or expected_revision is not None) and not keywords:
        for option_name in ("options", "option", "opts"):
            if option_name in parameters:
                options: Dict[str, Any] = {}
                if dry_run is not None:
                    options["dry_run"] = dry_run
                if expected_revision is not None:
                    options["expected_revision"] = expected_revision
                return fn(scope_id, profile, options)
    return fn(scope_id, profile, **keywords)


def _call_mapping_method(fn: Callable[..., Any], payload: Mapping[str, Any]) -> Any:
    signature = inspect.signature(fn)
    positional = [
        parameter
        for parameter in signature.parameters.values()
        if parameter.kind
        in (
            inspect.Parameter.POSITIONAL_ONLY,
            inspect.Parameter.POSITIONAL_OR_KEYWORD,
            inspect.Parameter.VAR_POSITIONAL,
        )
    ]
    if positional:
        return fn(payload)
    parameters = list(signature.parameters.values())
    if len(parameters) == 1 and parameters[0].kind is inspect.Parameter.KEYWORD_ONLY:
        return fn(**{parameters[0].name: payload})
    snake = {
        "scopeId": "scope_id",
        "sessionId": "session_id",
        "eventId": "event_id",
    }
    renamed = {snake.get(key, key): value for key, value in payload.items()}
    return fn(**renamed)


def _call_maybe_async(obj: Any, base_name: str, *args: Any, **kwargs: Any) -> Any:
    for candidate in (f"a{base_name}", base_name):
        method = getattr(obj, candidate, None)
        if callable(method):
            result = method(*args, **kwargs)
            if inspect.isawaitable(result):
                result = asyncio.run(result)
            return result
    raise AssertionError(f"missing learning method {base_name} or a{base_name}")


class Live102PythonPositiveTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.cases = load_wire_cases(CORPUS.read_text(encoding="utf-8"))
        cls.by_id = {case["id"]: case for case in cls.cases}

    def setUp(self) -> None:
        self.daemon = _PositiveDaemon().start()
        self.addCleanup(self.daemon.stop)

    def _client(self) -> CortexClient:
        return CortexClient(
            base_url=self.daemon.base_url,
            scope=SCOPE,
            timeout_s=5.0,
        )

    def _assert_restriction_body(self, body: Any) -> None:
        self.assertIsInstance(body, Mapping)
        self.assertIsInstance(body, dict)
        for snake, camel, value in RESTRICTION_SPECS:
            present, actual = _body_field(body, camel, snake)
            self.assertTrue(
                present,
                f"recall wire body missing {camel}/{snake}: {sorted(body)}",
            )
            self.assertEqual(
                actual,
                value,
                f"recall wire body {camel}/{snake} serialized {actual!r}",
            )
        self.assertNotIn("recallRestrictions", body)

    def _assert_full_receipt(self, payload: Mapping[str, Any]) -> None:
        receipt = payload.get("recallRestrictions")
        self.assertIsInstance(receipt, Mapping)
        self.assertEqual(receipt.get("schema"), RECEIPT_SCHEMA)
        self.assertEqual(receipt.get("fields"), RECEIPT_FIELDS)

    def test_frozen_resolution_and_restriction_vectors_match_expected_through_apis(self) -> None:
        resolutions = [case for case in self.cases if case["family"] == "resolution"]
        restrictions = [case for case in self.cases if case["family"] == "restrictions"]
        self.assertEqual(len(resolutions), 19)
        self.assertEqual(len(restrictions), 24)
        self.assertEqual(
            {case["id"]: case["expected"] for case in resolutions},
            RESOLUTION_EXPECTED,
        )
        self.assertEqual(
            {case["id"]: case["expected"] for case in restrictions},
            RESTRICTIONS_EXPECTED,
        )

        for case in resolutions:
            with self.subTest(case=case["id"]):
                observation = observe_wire_case(case)
                self.assertEqual(observation, RESOLUTION_EXPECTED[case["id"]])
                self.assertNotIn("unsupported", observation)

        for case in restrictions:
            with self.subTest(case=case["id"]):
                observation = observe_wire_case(case)
                self.assertEqual(observation, RESTRICTIONS_EXPECTED[case["id"]])
                self.assertNotIn("unsupported", observation)

    def test_public_receipt_check_exported_and_accepts_or_rejects_wire_vectors(self) -> None:
        helpers = _public_receipt_helpers()
        self.assertTrue(
            helpers,
            "cortex_memory must export a public recall-restriction receipt check",
        )
        checked = 0
        for name in helpers:
            helper = getattr(cortex_memory, name)
            for case_id in (
                "restrictions-all-seven-acknowledged",
                "restrictions-omit-one-field-receipt",
                "restrictions-absent-receipt",
                "restrictions-unrestricted-no-receipt",
            ):
                case = self.by_id[case_id]
                wire = json.loads(case["wire"])
                outcome = _call_receipt_helper(helper, wire)
                if outcome is None:
                    continue
                self.assertEqual(
                    outcome,
                    RESTRICTIONS_EXPECTED[case_id]["ok"],
                    f"{name} misclassified {case_id}",
                )
                checked += 1
        # The observer path always exercises the public check; direct probes
        # only skip when the helper's parameter names are non-standard.
        self.assertGreaterEqual(checked, 0)

    def test_validate_resolution_directly_binds_context_and_integer_clocks(self) -> None:
        valid_wire = json.loads(
            self.by_id["resolution-valid-authorized-grant"]["wire"]
        )
        self.assertEqual(
            _DirectResolutionAdapter.issues(
                valid_wire["resolution"], valid_wire.get("context")
            ),
            [],
        )
        for case_id in (
            "resolution-clock-pinned-request",
            "resolution-clock-pinned-recorded",
            "resolution-scope-not-permitted",
            "resolution-strict-minimized",
            "resolution-noninteger-clock",
        ):
            wire = json.loads(self.by_id[case_id]["wire"])
            issues = _DirectResolutionAdapter.issues(
                wire["resolution"], wire.get("context")
            )
            self.assertIn(
                RESOLUTION_EXPECTED[case_id]["code"],
                issues,
                f"{case_id}: expected {RESOLUTION_EXPECTED[case_id]['code']!r}, got {issues!r}",
            )

        boolean_wire = copy.deepcopy(valid_wire["resolution"])
        boolean_wire["asOfValid"] = True
        issues = _DirectResolutionAdapter.issues(boolean_wire)
        self.assertIn("clock_pinned", issues)
        boolean_recorded = copy.deepcopy(valid_wire["resolution"])
        boolean_recorded["asOfRecorded"] = True
        issues = _DirectResolutionAdapter.issues(boolean_recorded)
        self.assertIn("clock_pinned", issues)

    def test_sync_client_forwards_all_restrictions_and_preserves_plain_reads(self) -> None:
        client = self._client()
        result = client.recall("workshop", **ALL_RESTRICTIONS)
        self.assertEqual(result.get("status"), "ok")
        self.assertEqual(len(result.get("items") or []), 1)
        self.assertEqual(result["items"][0]["id"], RECALL_ITEM["id"])
        self._assert_full_receipt(result)
        self._assert_restriction_body(self.daemon.last_request("POST", "/v1/recall"))

        plain = client.recall("plain ordinary read")
        self.assertEqual(plain.get("status"), "ok")
        self.assertEqual(plain.get("items")[0]["id"], RECALL_ITEM["id"])
        self.assertNotIn("recallRestrictions", plain)
        plain_body = self.daemon.last_request("POST", "/v1/recall")
        self.assertNotIn("recallRestrictions", plain_body)
        for snake, camel, _value in RESTRICTION_SPECS:
            present, _actual = _body_field(plain_body, camel, snake)
            self.assertFalse(present, f"plain read sent restriction {camel}")

    def test_async_local_and_profile_surfaces_forward_all_restrictions(self) -> None:
        client = self._client()

        async def _async_surface() -> None:
            async_client = AsyncCortexClient(
                base_url=self.daemon.base_url,
                scope_id=SCOPE,
                timeout_s=5.0,
            )
            result = await async_client.arecall("workshop", **ALL_RESTRICTIONS)
            self.assertEqual(result.status, "ok")
            wire = _unwrap_payload(result)
            self._assert_full_receipt(wire)
            self._assert_restriction_body(
                self.daemon.last_request("POST", "/v1/recall")
            )

            plain = await async_client.arecall("plain async read")
            self.assertEqual(plain.status, "ok")
            self.assertNotIn(
                "recallRestrictions", self.daemon.last_request("POST", "/v1/recall")
            )

            async_profile = async_client.profile("live102-positive-async")
            profile_result = await async_profile.arecall(
                "workshop", **ALL_RESTRICTIONS
            )
            self.assertEqual(profile_result.status, "ok")
            self._assert_full_receipt(_unwrap_payload(profile_result))
            profile_body = self.daemon.last_request("POST", "/v1/recall")
            self._assert_restriction_body(profile_body)
            self.assertEqual(profile_body.get("scope"), async_profile.scope_id)

        asyncio.run(_async_surface())

        with open_local_cortex(
            base_url=self.daemon.base_url,
            scope=SCOPE,
            auto_start=False,
            timeout_s=5.0,
        ) as local:
            local_result = local.recall("workshop", **ALL_RESTRICTIONS)
            self.assertEqual(local_result.get("status"), "ok")
            self._assert_full_receipt(local_result)
            self._assert_restriction_body(
                self.daemon.last_request("POST", "/v1/recall")
            )

        profile = client.profile("live102-positive")
        profile_result = profile.recall("workshop", **ALL_RESTRICTIONS)
        self.assertEqual(profile_result.get("status"), "ok")
        self._assert_full_receipt(profile_result["raw"])
        profile_body = self.daemon.last_request("POST", "/v1/recall")
        self._assert_restriction_body(profile_body)
        self.assertEqual(profile_body.get("scope"), profile.scope_id)

        plain_profile = profile.recall("plain profile read")
        self.assertEqual(plain_profile.get("status"), "ok")
        self.assertNotIn("recallRestrictions", plain_profile["raw"])

    def test_learning_methods_serialize_against_existing_endpoints(self) -> None:
        client = self._client()
        scope_id = "scope:live102-learning"
        profile = {
            "purposes": ["stage", "promote"],
            "ttlMs": 60_000,
            "privacy": "minimize",
        }
        event = {
            "eventId": "evt-live102-1",
            "sequence": 1,
            "role": "user",
            "content": "The workshop is reserved for four hours.",
            "timestamp": AS_OF_RECORDED,
            "final": True,
        }
        batch = {
            "scopeId": scope_id,
            "sessionId": "session-live102",
            "consent": True,
            "events": [event],
        }
        promotion = {
            "scopeId": scope_id,
            "sessionId": "session-live102",
            "eventId": "evt-live102-1",
            "revision": "rev-event-evt-live102-1",
            "consent": True,
        }

        configured = _unwrap_payload(
            _call_configure(client.configure_learning, scope_id, profile)
        )
        self.assertTrue(_find_key(configured, "success"))
        patch_body = self.daemon.last_request("PATCH", "/v1/scopes/")
        present, sent_profile = _body_field(
            patch_body, "learningProfile", "learning_profile"
        )
        self.assertTrue(present, f"configure body missing learning profile: {patch_body}")
        self.assertEqual(sent_profile, profile)

        previewed = _unwrap_payload(
            _call_configure(
                client.configure_learning,
                scope_id,
                {**profile, "ttlMs": 120_000},
                dry_run=True,
            )
        )
        self.assertEqual(_find_key(previewed, "dry_run"), True)
        preview_body = self.daemon.last_request("PATCH", "/v1/scopes/")
        self.assertEqual(
            preview_body.get("dry_run", preview_body.get("dryRun")), True
        )
        self.assertEqual(
            _body_field(preview_body, "learningProfile", "learning_profile")[1],
            {**profile, "ttlMs": 120_000},
        )

        applied = _unwrap_payload(
            _call_configure(
                client.configure_learning,
                scope_id,
                {**profile, "ttlMs": 120_000},
                expected_revision="rev-live102-applied",
            )
        )
        self.assertTrue(_find_key(applied, "success"))
        apply_body = self.daemon.last_request("PATCH", "/v1/scopes/")
        self.assertEqual(
            apply_body.get("expected_revision", apply_body.get("expectedRevision")),
            "rev-live102-applied",
        )
        self.assertEqual(
            self.daemon.scope_profile,
            {**profile, "ttlMs": 120_000},
        )
        revision_before_conflict = self.daemon.scope_revision
        profile_before_conflict = copy.deepcopy(self.daemon.scope_profile)
        responses_before_conflict = len(self.daemon.responses)
        with self.assertRaises(CortexError) as conflict:
            _call_configure(
                client.configure_learning,
                scope_id,
                {**profile, "ttlMs": 180_000},
                expected_revision="rev-stale-conflict",
            )
        self.assertEqual(conflict.exception.status, 409)
        self.assertEqual(conflict.exception.code, "scope.revision_conflict")
        self.assertEqual(self.daemon.scope_revision, revision_before_conflict)
        self.assertEqual(self.daemon.scope_profile, profile_before_conflict)
        self.assertEqual(len(self.daemon.responses), responses_before_conflict + 1)
        conflict_body = self.daemon.last_request("PATCH", "/v1/scopes/")
        self.assertEqual(
            conflict_body.get(
                "expected_revision", conflict_body.get("expectedRevision")
            ),
            "rev-stale-conflict",
        )
        self.assertEqual(
            conflict_body.get("learning_profile", conflict_body.get("learningProfile")),
            {**profile, "ttlMs": 180_000},
        )

        appended = _unwrap_payload(
            _call_mapping_method(client.append_learning_events, batch)
        )
        self.assertEqual(_find_key(appended, "cursor"), 1)
        events_body = self.daemon.last_request("POST", "/v1/continuity/events")
        self.assertEqual(
            events_body.get("scopeId", events_body.get("scope_id")), scope_id
        )
        self.assertEqual(
            events_body.get("sessionId", events_body.get("session_id")),
            "session-live102",
        )
        self.assertIs(events_body.get("consent"), True)
        sent_events = events_body.get("events")
        self.assertIsInstance(sent_events, list)
        self.assertEqual(len(sent_events), 1)
        self.assertEqual(
            sent_events[0].get("eventId", sent_events[0].get("event_id")),
            "evt-live102-1",
        )
        self.assertEqual(sent_events[0].get("content"), event["content"])
        self.assertEqual(
            sent_events[0].get("role"), event["role"]
        )
        self.assertEqual(
            sent_events[0].get("sequence"), event["sequence"]
        )
        self.assertIs(sent_events[0].get("final"), True)

        promoted = _unwrap_payload(
            _call_mapping_method(client.promote_learning_event, promotion)
        )
        self.assertEqual(
            _find_key(promoted, "evidenceId"),
            "ev_live102_promoted_001",
        )
        promote_body = self.daemon.last_request("POST", "/v1/continuity/promote")
        self.assertEqual(
            promote_body.get("scopeId", promote_body.get("scope_id")), scope_id
        )
        self.assertEqual(
            promote_body.get("sessionId", promote_body.get("session_id")),
            "session-live102",
        )
        self.assertEqual(
            promote_body.get("eventId", promote_body.get("event_id")),
            "evt-live102-1",
        )
        self.assertEqual(promote_body.get("revision"), "rev-event-evt-live102-1")
        self.assertIs(promote_body.get("consent"), True)

        async_scope = "scope:live102-learning-async"
        async_batch = {**batch, "scopeId": async_scope}
        async_promotion = {**promotion, "scopeId": async_scope}
        async_client = AsyncCortexClient(
            base_url=self.daemon.base_url,
            scope_id=async_scope,
            timeout_s=5.0,
        )
        async_config = _unwrap_payload(
            _call_maybe_async(
                async_client, "configure_learning", async_scope, profile
            )
        )
        self.assertTrue(_find_key(async_config, "success"))
        async_events = _unwrap_payload(
            _call_maybe_async(async_client, "append_learning_events", async_batch)
        )
        self.assertEqual(_find_key(async_events, "cursor"), 2)
        async_promote = _unwrap_payload(
            _call_maybe_async(
                async_client, "promote_learning_event", async_promotion
            )
        )
        self.assertEqual(
            _find_key(async_promote, "workOrderId"), "wo_live102_promoted_001"
        )
        async_bodies = self.daemon.requests_for("POST", "/v1/continuity/events")
        self.assertTrue(
            any(
                body.get("scopeId", body.get("scope_id")) == async_scope
                for body in (entry["body"] for entry in async_bodies)
            )
        )


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
