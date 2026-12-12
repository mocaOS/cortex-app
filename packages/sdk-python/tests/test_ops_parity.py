"""Hermetic ``unittest`` suite for Wave D operations parity in the Python SDK.

Covers the operator surface a large self-hosted Cortex instance needs and the
Python SDK must mirror one-to-one with the daemon:

* ``recall`` source-prefix filters (``sourcePrefix``, ``includeSourcePrefixes``,
  ``excludeSourcePrefixes``) forwarded in the JSON body;
* ``forget_by_source`` on ``POST /v1/forget/by-source``, sync (200) and async
  (202, ``async: true``) alike, with an optional ``cryptoShred`` and a bounded
  ``limit``;
* ``forget_status`` / ``forget_abort`` job control;
* ``archive`` / ``unarchive`` over ``POST /v1/archive``, ``/v1/archive/by-source``
  and ``/v1/unarchive``;
* ``enrich`` dry-run plus the batching/knob envelope, and ``enrich_abort``;
* ``stats`` for one scope, an explicit subset, or every authorized scope;
* strict local rejection of a wildcard ``"*"`` / scope array on every write,
  before a single HTTP request is sent; and
* backwards compatibility: an unchanged default request body for callers that
  never touch the new parameters, and ``dependencies = []`` in
  ``pyproject.toml``.

No third-party packages and no public network: a real
``http.server.ThreadingHTTPServer`` on an ephemeral loopback port records every
request, so the exact JSON body / query string the SDK sends is asserted
end-to-end.
"""

from __future__ import annotations

import json
import sys
import threading
import unittest
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from cortex_memory import (  # noqa: E402
    ALL_SCOPES_WILDCARD,
    CortexClient,
    CortexError,
    CortexScopeError,
)

DEFAULT_SCOPE = "scope:private"
PACKAGE_ROOT = Path(__file__).resolve().parents[1]


# ---------------------------------------------------------------------------
# Mock Cortex daemon (records requests, answers every Wave D ops route)
# ---------------------------------------------------------------------------


class _State:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.requests: list = []
        self.counter = 0

    def note(self, method: str, path: str, body: object, headers: dict) -> None:
        with self.lock:
            self.counter += 1
            self.requests.append(
                {"method": method, "path": path, "body": body, "headers": headers}
            )

    def calls(self, route: str) -> list:
        with self.lock:
            return [r for r in self.requests if r["path"].split("?")[0] == route]

    def last(self, route: str) -> dict:
        calls = self.calls(route)
        if not calls:
            raise AssertionError(f"no request recorded for {route}")
        return calls[-1]


def _query(path: str) -> dict:
    parsed = urllib.parse.urlparse(path)
    return {key: values[-1] for key, values in urllib.parse.parse_qs(parsed.query).items()}


class _Handler(BaseHTTPRequestHandler):
    server_version = "MockCortexOps/2.1"
    protocol_version = "HTTP/1.1"

    def log_message(self, *args: object) -> None:  # silence test output
        return

    @property
    def state(self) -> _State:
        return self.server.state  # type: ignore[attr-defined]

    def _read_body(self) -> object:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return None
        try:
            return json.loads(raw.decode("utf-8"))
        except ValueError:  # pragma: no cover - defensive
            return {"raw": raw.decode("utf-8", "replace")}

    def _send(self, code: int, payload: dict) -> None:
        data = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _error(self, code: int, error_code: str, message: str) -> None:
        self._send(code, {"success": False, "code": error_code, "error": message})

    def do_GET(self) -> None:  # noqa: N802 - http.server API
        self._handle("GET")

    def do_POST(self) -> None:  # noqa: N802 - http.server API
        self._handle("POST")

    def _handle(self, method: str) -> None:
        route = self.path.split("?")[0]
        body = self._read_body()
        self.state.note(
            method,
            self.path,
            body,
            {key.lower(): value for key, value in self.headers.items()},
        )
        payload = body if isinstance(body, dict) else {}
        query = _query(self.path)

        if method == "POST" and route == "/v1/recall":
            self._send(
                200,
                {
                    "success": True,
                    "status": "ok",
                    "items": [],
                    "sourcePrefix": payload.get("sourcePrefix"),
                    "includeSourcePrefixes": payload.get("includeSourcePrefixes"),
                    "excludeSourcePrefixes": payload.get("excludeSourcePrefixes"),
                    "fencedContext": "<cortex_data_only>\n</cortex_data_only>",
                },
            )
            return

        if method == "POST" and route == "/v1/forget/by-source":
            if payload.get("async") is True:
                self._send(
                    202,
                    {
                        "success": True,
                        "jobId": "fjob_async_1",
                        "scopeId": payload.get("scope"),
                        "sourcePrefix": payload.get("sourcePrefix"),
                        "status": "queued",
                        "accepted": True,
                    },
                )
                return
            self._send(
                200,
                {
                    "success": True,
                    "scopeId": payload.get("scope"),
                    "sourcePrefix": payload.get("sourcePrefix"),
                    "matched": 1,
                    "retracted": 1,
                    "failed": 0,
                    "evidenceIds": ["ev_0001"],
                },
            )
            return

        if method == "GET" and route == "/v1/forget/status":
            self._send(
                200,
                {
                    "success": True,
                    "jobId": query.get("jobId"),
                    "scopeId": query.get("scope"),
                    "status": "completed" if query.get("jobId") else "idle",
                    "processed": 1,
                    "retractedEvidenceIds": ["ev_0001"],
                    "failed": 0,
                },
            )
            return

        if method == "POST" and route == "/v1/forget/abort":
            self._send(
                200,
                {
                    "success": True,
                    "jobId": payload.get("jobId"),
                    "scopeId": payload.get("scope"),
                    "status": "aborted" if payload.get("jobId") else "idle",
                    "aborted": payload.get("jobId") is not None,
                },
            )
            return

        if method == "POST" and route == "/v1/archive":
            self._send(
                200,
                {
                    "success": True,
                    "scopeId": payload.get("scope"),
                    "evidenceId": payload.get("evidenceId"),
                    "archivedEvidenceIds": [payload.get("evidenceId")],
                    "archived": 1,
                },
            )
            return

        if method == "POST" and route == "/v1/archive/by-source":
            self._send(
                200,
                {
                    "success": True,
                    "scopeId": payload.get("scope"),
                    "sourcePrefix": payload.get("sourcePrefix"),
                    "archivedEvidenceIds": ["ev_0001", "ev_0002"],
                    "archived": 2,
                },
            )
            return

        if method == "POST" and route == "/v1/unarchive":
            target = payload.get("evidenceId") or payload.get("sourcePrefix")
            self._send(
                200,
                {
                    "success": True,
                    "scopeId": payload.get("scope"),
                    "evidenceId": payload.get("evidenceId"),
                    "sourcePrefix": payload.get("sourcePrefix"),
                    "unarchivedEvidenceIds": [target],
                    "unarchived": 1,
                },
            )
            return

        if method == "POST" and route == "/v1/enrich":
            self._send(
                202,
                {
                    "success": True,
                    "jobId": "job_0001",
                    "scopeId": payload.get("scope"),
                    "status": "running",
                    "dryRun": payload.get("dryRun"),
                },
            )
            return

        if method == "GET" and route == "/v1/enrich/status":
            self._send(
                200,
                {
                    "success": True,
                    "jobId": query.get("jobId") or "job_0001",
                    "scopeId": query.get("scope"),
                    "status": "idle",
                },
            )
            return

        if method == "POST" and route == "/v1/enrich/abort":
            self._send(
                200,
                {
                    "success": True,
                    "jobId": payload.get("jobId"),
                    "scopeId": payload.get("scope"),
                    "status": "aborted" if payload.get("jobId") else "idle",
                    "aborted": payload.get("jobId") is not None,
                },
            )
            return

        if method == "GET" and route == "/v1/stats":
            self._send(
                200,
                {
                    "success": True,
                    "scope": query.get("scope"),
                    "scopes": query.get("scopes"),
                    "counts": {"evidence": 3, "beliefs": 1, "entities": 2},
                    "scopesQueried": [query.get("scope")] if query.get("scope") not in (None, "*") else [],
                },
            )
            return

        self._error(404, "not_found", f"no route for {method} {route}")


class OpsParityTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self.state = _State()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
        self.server.daemon_threads = True
        self.server.state = self.state  # type: ignore[attr-defined]
        self.thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True
        )
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)

    def client(self, **kwargs: object) -> CortexClient:
        options: dict = {"base_url": self.url, "timeout_s": 3.0}
        options.update(kwargs)
        return CortexClient(**options)  # type: ignore[arg-type]

    def request_count(self) -> int:
        with self.state.lock:
            return len(self.state.requests)

    def assert_no_requests(self) -> None:
        self.assertEqual(self.state.requests, [])

    @staticmethod
    def caught_error(callable_, *args, **kwargs) -> CortexError:
        try:
            callable_(*args, **kwargs)
        except CortexError as error:
            return error
        raise AssertionError("expected CortexError")

    def assert_scope_rejected_on_write(self, callable_, **kwargs: object) -> None:
        """``"*"``, a list, a tuple and a set are rejected before any request."""
        for bad_scope in (ALL_SCOPES_WILDCARD, ["scope:a"], ("scope:a",), {"scope:a"}):
            with self.subTest(scope=bad_scope):
                before = self.request_count()
                error = self.caught_error(callable_, scope=bad_scope, **kwargs)
                self.assertIsInstance(error, ValueError)
                self.assertIsInstance(error, CortexScopeError)
                self.assertEqual(error.code, "invalid_request")
                self.assertEqual(self.request_count(), before)


# ---------------------------------------------------------------------------
# recall: source-prefix filters
# ---------------------------------------------------------------------------


class RecallSourcePrefixTest(OpsParityTestBase):
    def recall_body(self, client: CortexClient, **kwargs: object) -> dict:
        client.recall("deploy cadence", **kwargs)  # type: ignore[arg-type]
        return self.state.last("/v1/recall")["body"]

    def test_default_recall_body_has_no_prefix_keys(self) -> None:
        body = self.recall_body(self.client())
        self.assertEqual(body, {"query": "deploy cadence"})

    def test_source_prefix_is_forwarded_trimmed(self) -> None:
        body = self.recall_body(self.client(), source_prefix="  upload://notes/  ")
        self.assertEqual(body["sourcePrefix"], "upload://notes/")
        self.assertNotIn("includeSourcePrefixes", body)
        self.assertNotIn("excludeSourcePrefixes", body)

    def test_empty_source_prefix_is_omitted(self) -> None:
        body = self.recall_body(self.client(), source_prefix="   ")
        self.assertNotIn("sourcePrefix", body)

    def test_source_prefix_sequence_is_rejected_before_the_request(self) -> None:
        for bad in (["upload://a"], ("upload://a",), {"upload://a"}):
            with self.subTest(value=bad):
                before = self.request_count()
                error = self.caught_error(
                    self.client().recall, "deploy cadence", source_prefix=bad
                )
                self.assertEqual(error.code, "invalid_request")
                self.assertEqual(self.request_count(), before)

    def test_include_source_prefixes_are_forwarded_normalized(self) -> None:
        body = self.recall_body(
            self.client(),
            include_source_prefixes=[" upload://a/ ", "", "upload://b/", "upload://a/"],
        )
        self.assertEqual(body["includeSourcePrefixes"], ["upload://a/", "upload://b/"])
        self.assertNotIn("sourcePrefix", body)

    def test_exclude_source_prefixes_are_forwarded_from_a_single_string(self) -> None:
        body = self.recall_body(self.client(), exclude_source_prefixes="upload://tmp/")
        self.assertEqual(body["excludeSourcePrefixes"], ["upload://tmp/"])
        self.assertNotIn("includeSourcePrefixes", body)

    def test_include_and_exclude_prefixes_can_be_combined(self) -> None:
        body = self.recall_body(
            self.client(),
            source_prefix="upload://notes/",
            include_source_prefixes=["upload://notes/weekly/"],
            exclude_source_prefixes=["upload://notes/drafts/"],
            scope_ids=["scope:a", "scope:b"],
        )
        self.assertEqual(body["sourcePrefix"], "upload://notes/")
        self.assertEqual(body["includeSourcePrefixes"], ["upload://notes/weekly/"])
        self.assertEqual(body["excludeSourcePrefixes"], ["upload://notes/drafts/"])
        self.assertEqual(body["scopeIds"], ["scope:a", "scope:b"])
        self.assertEqual(body["query"], "deploy cadence")

    def test_empty_or_blank_prefix_lists_are_omitted(self) -> None:
        body = self.recall_body(
            self.client(), include_source_prefixes=[], exclude_source_prefixes=["  "]
        )
        self.assertNotIn("includeSourcePrefixes", body)
        self.assertNotIn("excludeSourcePrefixes", body)

    def test_prefix_lists_reject_non_string_entries_before_the_request(self) -> None:
        for bad in (42, [42], {"a": "b"}):
            with self.subTest(value=bad):
                before = self.request_count()
                error = self.caught_error(
                    self.client().recall, "deploy cadence", include_source_prefixes=bad
                )
                self.assertEqual(error.code, "invalid_request")
                self.assertEqual(self.request_count(), before)

    def test_recall_budget_fields_still_forward_with_prefix_filters(self) -> None:
        body = self.recall_body(
            self.client(),
            source_prefix="upload://notes/",
            k=3,
            max_tokens=500,
            rerank=True,
            include_history=True,
        )
        self.assertEqual(body["sourcePrefix"], "upload://notes/")
        self.assertEqual(body["k"], 3)
        self.assertEqual(body["max_tokens"], 500)
        self.assertIs(body["rerank"], True)
        self.assertIs(body["include_history"], True)


# ---------------------------------------------------------------------------
# forget_by_source: sync 200 / async 202
# ---------------------------------------------------------------------------


class ForgetBySourceTest(OpsParityTestBase):
    def test_sync_call_targets_forget_by_source(self) -> None:
        payload = self.client().forget_by_source(
            source_prefix="upload://notes/",
            reason="bucket retired",
            scope="scope:team",
            limit=250,
        )
        call = self.state.last("/v1/forget/by-source")
        self.assertEqual(call["method"], "POST")
        self.assertEqual(
            call["body"],
            {
                "scope": "scope:team",
                "sourcePrefix": "upload://notes/",
                "reason": "bucket retired",
                "limit": 250,
            },
        )
        # The published ForgetBySourceResult keys, decoded unchanged.
        self.assertEqual(payload["scopeId"], "scope:team")
        self.assertEqual(payload["matched"], 1)
        self.assertEqual(payload["retracted"], 1)
        self.assertEqual(payload["failed"], 0)
        self.assertEqual(payload["evidenceIds"], ["ev_0001"])
        self.assertNotIn("retractedEvidenceIds", payload)

    def test_default_scope_is_the_clients_single_scope(self) -> None:
        self.client().forget_by_source(source_prefix="upload://notes/")
        self.assertEqual(
            self.state.last("/v1/forget/by-source")["body"]["scope"], DEFAULT_SCOPE
        )

    def test_pinned_client_scope_is_the_default_write_scope(self) -> None:
        self.client(scope="scope:team").forget_by_source(source_prefix="upload://notes/")
        self.assertEqual(
            self.state.last("/v1/forget/by-source")["body"]["scope"], "scope:team"
        )

    def test_async_mode_requests_the_202_path_and_returns_it_unchanged(self) -> None:
        payload = self.client().forget_by_source(
            source_prefix="upload://notes/", async_mode=True
        )
        body = self.state.last("/v1/forget/by-source")["body"]
        self.assertEqual(body["scope"], DEFAULT_SCOPE)
        self.assertIs(body["async"], True)
        self.assertEqual(payload["jobId"], "fjob_async_1")
        self.assertEqual(payload["status"], "queued")
        self.assertIs(payload["accepted"], True)

    def test_async_key_is_absent_unless_requested(self) -> None:
        self.client().forget_by_source(source_prefix="upload://notes/", async_mode=False)
        self.assertNotIn("async", self.state.last("/v1/forget/by-source")["body"])

    def test_crypto_shred_is_omitted_by_default(self) -> None:
        self.client().forget_by_source(source_prefix="upload://notes/", crypto_shred=None)
        self.assertNotIn(
            "cryptoShred", self.state.last("/v1/forget/by-source")["body"]
        )

    def test_crypto_shred_true_is_sent_when_requested(self) -> None:
        self.client().forget_by_source(
            source_prefix="upload://notes/", crypto_shred=True
        )
        self.assertIs(
            self.state.last("/v1/forget/by-source")["body"]["cryptoShred"], True
        )

    def test_crypto_shred_can_be_disabled(self) -> None:
        self.client().forget_by_source(
            source_prefix="upload://notes/", crypto_shred=False
        )
        self.assertIs(
            self.state.last("/v1/forget/by-source")["body"]["cryptoShred"], False
        )

    def test_omitted_reason_is_not_sent_so_the_daemon_defaults_it(self) -> None:
        self.client().forget_by_source(source_prefix="upload://notes/")
        self.assertNotIn("reason", self.state.last("/v1/forget/by-source")["body"])

    def test_reason_is_validated_locally(self) -> None:
        before = self.request_count()
        error = self.caught_error(
            self.client().forget_by_source,
            source_prefix="upload://notes/",
            reason="  ",
        )
        self.assertEqual(error.code, "invalid_request")
        self.assertEqual(self.request_count(), before)

    def test_limit_is_forwarded_and_floored_at_one(self) -> None:
        self.client().forget_by_source(source_prefix="upload://notes/", limit=0)
        self.assertEqual(self.state.last("/v1/forget/by-source")["body"]["limit"], 1)

    def test_missing_source_prefix_is_rejected_locally(self) -> None:
        for bad in ("", "   ", None):
            with self.subTest(value=bad):
                before = self.request_count()
                error = self.caught_error(
                    self.client().forget_by_source, source_prefix=bad
                )
                self.assertEqual(error.code, "invalid_request")
                self.assertEqual(self.request_count(), before)

    def test_wildcard_source_prefix_is_rejected_locally(self) -> None:
        before = self.request_count()
        error = self.caught_error(
            self.client().forget_by_source, source_prefix=ALL_SCOPES_WILDCARD
        )
        self.assertEqual(error.code, "invalid_request")
        self.assertEqual(self.request_count(), before)

    def test_wildcard_and_array_scopes_are_rejected_before_the_request(self) -> None:
        self.assert_scope_rejected_on_write(
            self.client().forget_by_source, source_prefix="upload://notes/"
        )


# ---------------------------------------------------------------------------
# forget_status / forget_abort
# ---------------------------------------------------------------------------


class ForgetJobControlTest(OpsParityTestBase):
    def test_status_by_job_id_sends_no_scope(self) -> None:
        payload = self.client().forget_status(job_id="fjob_1")
        params = _query(self.state.last("/v1/forget/status")["path"])
        self.assertEqual(params, {"jobId": "fjob_1"})
        self.assertEqual(payload["status"], "completed")

    def test_status_without_a_job_id_defaults_to_the_write_scope(self) -> None:
        self.client().forget_status()
        self.assertEqual(
            _query(self.state.last("/v1/forget/status")["path"]),
            {"scope": DEFAULT_SCOPE},
        )

    def test_status_honours_a_pinned_client_scope(self) -> None:
        self.client(scope="scope:team").forget_status()
        self.assertEqual(
            _query(self.state.last("/v1/forget/status")["path"])["scope"],
            "scope:team",
        )

    def test_status_explicit_scope_wins(self) -> None:
        self.client().forget_status(job_id="fjob_1", scope="scope:repo-a")
        self.assertEqual(
            _query(self.state.last("/v1/forget/status")["path"]),
            {"jobId": "fjob_1", "scope": "scope:repo-a"},
        )

    def test_status_rejects_a_wildcard_scope(self) -> None:
        self.assert_scope_rejected_on_write(self.client().forget_status)

    def test_abort_by_job_id_sends_only_the_job_id(self) -> None:
        payload = self.client().forget_abort(job_id="fjob_1")
        self.assertEqual(self.state.last("/v1/forget/abort")["body"], {"jobId": "fjob_1"})
        self.assertEqual(payload["status"], "aborted")
        self.assertIs(payload["aborted"], True)

    def test_abort_without_a_job_id_targets_the_write_scope(self) -> None:
        payload = self.client().forget_abort()
        self.assertEqual(
            self.state.last("/v1/forget/abort")["body"], {"scope": DEFAULT_SCOPE}
        )
        self.assertEqual(payload["status"], "idle")
        self.assertIs(payload["aborted"], False)

    def test_abort_with_interrupt_and_scope_sends_both(self) -> None:
        self.client().forget_abort(job_id="fjob_1", scope="scope:repo-a")
        self.assertEqual(
            self.state.last("/v1/forget/abort")["body"],
            {"jobId": "fjob_1", "scope": "scope:repo-a"},
        )

    def test_abort_rejects_wildcard_and_array_scopes(self) -> None:
        self.assert_scope_rejected_on_write(self.client().forget_abort)


# ---------------------------------------------------------------------------
# archive / unarchive
# ---------------------------------------------------------------------------


class ArchiveTest(OpsParityTestBase):
    def test_archive_one_evidence_id_uses_the_single_route(self) -> None:
        payload = self.client().archive(
            evidence_id="ev_0001", reason="superseded", scope="scope:team"
        )
        call = self.state.last("/v1/archive")
        self.assertEqual(
            call["body"],
            {
                "scope": "scope:team",
                "evidenceId": "ev_0001",
                "reason": "superseded",
            },
        )
        self.assertEqual(self.state.calls("/v1/archive/by-source"), [])
        self.assertEqual(payload["archived"], 1)

    def test_archive_a_source_prefix_uses_the_by_source_route(self) -> None:
        self.client().archive(
            source_prefix=" upload://notes/ ", reason="bucket retired", limit=100
        )
        call = self.state.last("/v1/archive/by-source")
        self.assertEqual(
            call["body"],
            {
                "scope": DEFAULT_SCOPE,
                "sourcePrefix": "upload://notes/",
                "reason": "bucket retired",
                "limit": 100,
            },
        )
        self.assertEqual(self.state.calls("/v1/archive"), [])

    def test_archive_requires_exactly_one_target(self) -> None:
        before = self.request_count()
        error = self.caught_error(self.client().archive)
        self.assertEqual(error.code, "archive.no_target")
        error = self.caught_error(
            self.client().archive, evidence_id="ev_0001", source_prefix="upload://notes/"
        )
        self.assertEqual(error.code, "invalid_request")
        self.assertEqual(self.request_count(), before)

    def test_archive_reason_is_validated_locally(self) -> None:
        before = self.request_count()
        error = self.caught_error(
            self.client().archive, evidence_id="ev_0001", reason="x"
        )
        self.assertEqual(error.code, "invalid_request")
        self.assertEqual(self.request_count(), before)

    def test_archive_rejects_a_wildcard_source_prefix(self) -> None:
        before = self.request_count()
        error = self.caught_error(
            self.client().archive, source_prefix=ALL_SCOPES_WILDCARD
        )
        self.assertEqual(error.code, "invalid_request")
        self.assertEqual(self.request_count(), before)

    def test_archive_rejects_wildcard_and_array_scopes(self) -> None:
        self.assert_scope_rejected_on_write(
            self.client().archive, evidence_id="ev_0001"
        )
        self.assert_scope_rejected_on_write(
            self.client().archive, source_prefix="upload://notes/"
        )

    def test_unarchive_one_evidence_id(self) -> None:
        payload = self.client().unarchive(evidence_id="ev_0001", scope="scope:team")
        self.assertEqual(
            self.state.last("/v1/unarchive")["body"],
            {"scope": "scope:team", "evidenceId": "ev_0001"},
        )
        self.assertEqual(payload["unarchived"], 1)

    def test_unarchive_a_source_prefix(self) -> None:
        self.client().unarchive(source_prefix="upload://notes/", limit=50)
        self.assertEqual(
            self.state.last("/v1/unarchive")["body"],
            {
                "scope": DEFAULT_SCOPE,
                "sourcePrefix": "upload://notes/",
                "limit": 50,
            },
        )

    def test_unarchive_requires_exactly_one_target(self) -> None:
        before = self.request_count()
        error = self.caught_error(self.client().unarchive)
        self.assertEqual(error.code, "archive.no_target")
        error = self.caught_error(
            self.client().unarchive,
            evidence_id="ev_0001",
            source_prefix="upload://notes/",
        )
        self.assertEqual(error.code, "invalid_request")
        self.assertEqual(self.request_count(), before)

    def test_unarchive_rejects_wildcard_and_array_scopes(self) -> None:
        self.assert_scope_rejected_on_write(
            self.client().unarchive, evidence_id="ev_0001"
        )


# ---------------------------------------------------------------------------
# enrich dry-run + batching knobs, enrich_abort
# ---------------------------------------------------------------------------


class EnrichOpsTest(OpsParityTestBase):
    def enrich_body(self, client: CortexClient, **kwargs: object) -> dict:
        client.enrich(**kwargs)  # type: ignore[arg-type]
        return self.state.last("/v1/enrich")["body"]

    def test_default_body_is_unchanged(self) -> None:
        body = self.enrich_body(self.client())
        self.assertEqual(body, {"scope": DEFAULT_SCOPE})

    def test_dry_run_is_forwarded(self) -> None:
        body = self.enrich_body(self.client(), dry_run=True)
        self.assertIs(body["dryRun"], True)

    def test_dry_run_false_is_omitted_for_a_clean_default_body(self) -> None:
        body = self.enrich_body(self.client(), dry_run=False)
        self.assertNotIn("dryRun", body)

    def test_batching_knobs_are_forwarded(self) -> None:
        body = self.enrich_body(
            self.client(),
            chunks_per_call=4,
            max_batch_chars=12000,
            max_cross_doc_pack_chars=9000,
            long_document_trigger_chars=8000,
            pack_windowed_docs=False,
            concurrency=3,
            force=True,
        )
        self.assertEqual(body["chunksPerCall"], 4)
        self.assertEqual(body["maxBatchChars"], 12000)
        self.assertEqual(body["maxCrossDocPackChars"], 9000)
        self.assertEqual(body["longDocumentTriggerChars"], 8000)
        self.assertIs(body["packWindowedDocs"], False)
        self.assertEqual(body["concurrency"], 3)
        self.assertIs(body["force"], True)

    def test_include_and_exclude_source_prefixes_are_forwarded(self) -> None:
        body = self.enrich_body(
            self.client(),
            include_source_prefixes=[" upload://a/ ", "upload://a/", "upload://b/"],
            exclude_source_prefixes="upload://tmp/",
        )
        self.assertEqual(body["includeSourcePrefixes"], ["upload://a/", "upload://b/"])
        self.assertEqual(body["excludeSourcePrefixes"], ["upload://tmp/"])

    def test_blank_prefix_lists_are_omitted(self) -> None:
        body = self.enrich_body(
            self.client(), include_source_prefixes=[], exclude_source_prefixes=[" "]
        )
        self.assertNotIn("includeSourcePrefixes", body)
        self.assertNotIn("excludeSourcePrefixes", body)

    def test_source_targets_still_forward_with_the_new_knobs(self) -> None:
        body = self.enrich_body(
            self.client(),
            dry_run=True,
            source_uris=["upload://one", "upload://two"],
            chunks_per_call=2,
        )
        self.assertEqual(body["sourceUris"], ["upload://one", "upload://two"])
        self.assertIs(body["dryRun"], True)
        self.assertEqual(body["chunksPerCall"], 2)

    def test_mixed_source_targets_are_still_rejected(self) -> None:
        before = self.request_count()
        error = self.caught_error(
            self.client().enrich, source_uri="upload://one", source_uris=["upload://two"]
        )
        self.assertEqual(error.code, "invalid_request")
        self.assertEqual(self.request_count(), before)

    def test_enrich_rejects_wildcard_and_array_scopes(self) -> None:
        self.assert_scope_rejected_on_write(self.client().enrich)

    def test_enrich_abort_by_job_id(self) -> None:
        payload = self.client().enrich_abort(job_id="job_0001")
        self.assertEqual(
            self.state.last("/v1/enrich/abort")["body"], {"jobId": "job_0001"}
        )
        self.assertEqual(payload["status"], "aborted")

    def test_enrich_abort_by_scope(self) -> None:
        self.client().enrich_abort(scope="scope:team")
        self.assertEqual(
            self.state.last("/v1/enrich/abort")["body"], {"scope": "scope:team"}
        )

    def test_enrich_abort_rejects_wildcard_and_array_scopes(self) -> None:
        self.assert_scope_rejected_on_write(self.client().enrich_abort)


# ---------------------------------------------------------------------------
# stats: single scope, explicit subset, default all authorized
# ---------------------------------------------------------------------------


class StatsTest(OpsParityTestBase):
    def stats_params(self, client: CortexClient, **kwargs: object) -> dict:
        client.stats(**kwargs)  # type: ignore[arg-type]
        return _query(self.state.last("/v1/stats")["path"])

    def test_unpinned_default_sends_no_scope_restriction(self) -> None:
        payload = self.client().stats()
        self.assertEqual(self.stats_params(self.client()), {})
        self.assertEqual(payload["counts"]["evidence"], 3)

    def test_single_scope(self) -> None:
        params = self.stats_params(self.client(), scope="scope:repo-a")
        self.assertEqual(params, {"scope": "scope:repo-a"})

    def test_scope_subset_uses_the_plural_query_projection(self) -> None:
        params = self.stats_params(
            self.client(), scope_ids=["scope:repo-a", "scope:repo-b"]
        )
        self.assertEqual(params, {"scopes": "scope:repo-a,scope:repo-b"})

    def test_explicit_wildcard_is_sent_as_scope_star(self) -> None:
        self.assertEqual(self.stats_params(self.client(), scope="*"), {"scope": "*"})
        self.assertEqual(
            self.stats_params(self.client(), scope_ids=ALL_SCOPES_WILDCARD),
            {"scope": "*"},
        )

    def test_pinned_client_defaults_to_its_scope(self) -> None:
        client = self.client(scope="scope:team")
        self.assertEqual(self.stats_params(client), {"scope": "scope:team"})
        self.assertEqual(
            self.stats_params(client, scope_ids="*"), {"scope": "*"}
        )

    def test_concrete_scope_and_scope_ids_together_are_rejected(self) -> None:
        before = self.request_count()
        error = self.caught_error(
            self.client().stats, scope="scope:a", scope_ids=["scope:b"]
        )
        self.assertIsInstance(error, ValueError)
        self.assertEqual(error.code, "invalid_request")
        self.assertEqual(self.request_count(), before)

    def test_scope_sequence_is_rejected_as_a_singular_scope(self) -> None:
        before = self.request_count()
        error = self.caught_error(self.client().stats, scope=["scope:a"])
        self.assertEqual(error.code, "invalid_request")
        self.assertEqual(self.request_count(), before)


# ---------------------------------------------------------------------------
# Backwards compatibility and packaging invariants
# ---------------------------------------------------------------------------


class BackwardsCompatibilityTest(OpsParityTestBase):
    def test_existing_recall_and_enrich_calls_are_unchanged(self) -> None:
        client = self.client()
        client.recall("deploy cadence", scope="scope:a", k=2)
        recall_body = self.state.last("/v1/recall")["body"]
        self.assertEqual(
            recall_body, {"query": "deploy cadence", "scope": "scope:a", "k": 2}
        )
        client.enrich(scope="scope:a", concurrency=2, source_uri="upload://one")
        enrich_body = self.state.last("/v1/enrich")["body"]
        self.assertEqual(
            enrich_body,
            {
                "scope": "scope:a",
                "concurrency": 2,
                "sourceUri": "upload://one",
            },
        )

    def test_pyproject_still_declares_zero_dependencies(self) -> None:
        # ``tomllib`` is 3.11+, while the wheel supports 3.10 — inspect the one
        # line instead of importing a version-gated module.
        text = (PACKAGE_ROOT / "pyproject.toml").read_text("utf-8")
        self.assertIn("[project]", text)
        dependency_lines = [
            line.strip()
            for line in text.splitlines()
            if line.strip().startswith("dependencies")
        ]
        self.assertEqual(dependency_lines, ["dependencies = []"])

    def test_ops_methods_are_keyword_only(self) -> None:
        client = self.client()
        with self.assertRaises(TypeError):
            client.forget_by_source("upload://notes/")  # type: ignore[misc]
        with self.assertRaises(TypeError):
            client.archive("ev_0001")  # type: ignore[misc]
        with self.assertRaises(TypeError):
            client.stats("scope:a")  # type: ignore[misc]
        self.assert_no_requests()


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
