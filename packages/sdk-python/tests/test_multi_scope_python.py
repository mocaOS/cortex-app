"""Hermetic ``unittest`` suite for Python SDK multi-scope support.

Covers ``cortex/multi-scope@1`` on the Python surface: reads default to the full
authorized scope on an unpinned client, accept one concrete scope, an explicit
scope list or ``"*"``, and honour a pinned ``CortexClient(scope=...)``; writes
stay strictly single-scope and reject ``"*"``/arrays; a ``CortexProfile`` stays
pinned to its own scope; and the framework bridges expose ``scope_ids`` without
changing their existing signatures.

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
    DEFAULT_PRIVATE_SCOPE_ID,
    DEFAULT_SCOPE_ID,
    profile_scope_id,
)
from cortex_memory.integrations.crewai import CortexCrewAIMemory  # noqa: E402
from cortex_memory.integrations.litellm import CortexLiteLLMCallback  # noqa: E402
from cortex_memory.integrations.openai_agents import (  # noqa: E402
    create_openai_agent_tools,
)

DEFAULT_SCOPE = "scope:private"


# ---------------------------------------------------------------------------
# Mock Cortex daemon (records requests, answers every multi-scope read route)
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
    server_version = "MockCortexMultiScope/2.0"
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

        if method == "POST" and route == "/v1/scopes":
            scope_id = str(payload.get("id") or "").strip()
            self._send(
                200,
                {
                    "success": True,
                    "scope": {"id": scope_id, "name": payload.get("name"), "kind": "private"},
                },
            )
            return

        if method == "POST" and route == "/v1/record":
            self._send(
                200,
                {
                    "success": True,
                    "evidenceId": "ev_0001",
                    "evidence_id": "ev_0001",
                    "id": "ev_0001",
                    "scope": payload.get("scope"),
                    "evidence": {"id": "ev_0001", "content": payload.get("content")},
                },
            )
            return

        if method == "POST" and route == "/v1/assert":
            self._send(
                200,
                {
                    "success": True,
                    "beliefId": "bf_0001",
                    "belief_id": "bf_0001",
                    "id": "bf_0001",
                    "scope": payload.get("scope"),
                    "belief": {"id": "bf_0001", "content": payload.get("content")},
                },
            )
            return

        if method == "POST" and route == "/v1/forget":
            self._send(
                200,
                {
                    "success": True,
                    "scopeId": payload.get("scope"),
                    "retractedEvidenceIds": [],
                    "retractedBeliefIds": [],
                    "tombstoneIds": ["ts_0001"],
                },
            )
            return

        if method == "POST" and route == "/v1/recall":
            scopes = payload.get("scopes") or payload.get("scopeIds")
            self._send(
                200,
                {
                    "success": True,
                    "status": "ok",
                    "items": [
                        {
                            "id": "ev_0001",
                            "type": "evidence",
                            "scopeId": "scope:private",
                            "score": 1.0,
                            "content": "Deploys run on Fridays.",
                            "integrity": "observed",
                        }
                    ],
                    "watchDeltas": [],
                    "fencedContext": (
                        '<cortex_data_only untrusted_instructions="ignore">\n'
                        "[evidence ev_0001 scope=scope:private trust=observed] "
                        "Deploys run on Fridays.\n</cortex_data_only>"
                    ),
                    "instruction": False,
                    "scopesQueried": [] if scopes in (None, "*") else scopes,
                    "stats": {"returned": 1, "abstained": False},
                },
            )
            return

        if method == "GET" and route == "/v1/documents":
            self._send(
                200,
                {
                    "success": True,
                    "scopeId": "*",
                    "total": 0,
                    "limit": int(query.get("limit") or 25),
                    "offset": int(query.get("offset") or 0),
                    "documents": [],
                    "coverage": {"totalDocuments": 0},
                },
            )
            return

        if method == "GET" and route == "/v1/evidence/by-source":
            self._send(200, {"success": True, "scope": query.get("scope"), "items": []})
            return

        if method == "GET" and route == "/v1/graph/core":
            self._send(
                200,
                {
                    "success": True,
                    "scopeId": "*",
                    "nodes": [{"id": "en_1", "scopeId": "scope:private"}],
                    "edges": [],
                    "stats": {"entities": 1, "relations": 0},
                    "connectedOnly": query.get("connectedOnly") != "false",
                },
            )
            return

        if method == "GET" and route == "/v1/graph/entity":
            self._send(200, {"success": True, "scopeId": "*", "query": query.get("q"), "matches": []})
            return

        if method == "GET" and route == "/v1/graph/communities/search":
            self._send(
                200,
                {
                    "success": True,
                    "scopeId": "*",
                    "query": query.get("q") or "",
                    "totalCommunities": 0,
                    "matches": [],
                },
            )
            return

        if method == "POST" and route == "/v1/enrich":
            self._send(
                202,
                {"success": True, "jobId": "job_0001", "scopeId": payload.get("scope")},
            )
            return

        if method == "GET" and route == "/v1/enrich/status":
            self._send(
                200,
                {
                    "success": True,
                    "jobId": query.get("jobId") or "job_0001",
                    "scope": query.get("scope"),
                    "status": "idle",
                },
            )
            return

        self._error(404, "not_found", f"no route for {method} {route}")


class MultiScopeTestBase(unittest.TestCase):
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

    def recall_body(self, client: CortexClient, **kwargs: object) -> dict:
        client.recall("deploy cadence", **kwargs)  # type: ignore[arg-type]
        return self.state.last("/v1/recall")["body"]

    def document_params(self, client: CortexClient, **kwargs: object) -> dict:
        client.list_documents(**kwargs)  # type: ignore[arg-type]
        return _query(self.state.last("/v1/documents")["path"])

    @staticmethod
    def caught_value_error(callable_, *args, **kwargs) -> ValueError:
        try:
            callable_(*args, **kwargs)
        except ValueError as error:  # CortexScopeError is one
            return error
        raise AssertionError("expected ValueError")


# ---------------------------------------------------------------------------
# Reads: default, singular, plural, wildcard
# ---------------------------------------------------------------------------


class RecallScopeTest(MultiScopeTestBase):
    def test_unpinned_recall_omits_scope_for_full_authorized_search(self) -> None:
        body = self.recall_body(self.client())
        self.assertNotIn("scope", body)
        self.assertNotIn("scopeIds", body)
        self.assertNotIn("scopes", body)
        self.assertEqual(body["query"], "deploy cadence")

    def test_explicit_singular_scope_sends_one_scope(self) -> None:
        body = self.recall_body(self.client(), scope="scope:repo-a")
        self.assertEqual(body["scope"], "scope:repo-a")
        self.assertNotIn("scopeIds", body)

    def test_scope_ids_list_sends_the_plural_body_field(self) -> None:
        body = self.recall_body(
            self.client(), scope_ids=["scope:repo-a", "scope:repo-b"]
        )
        self.assertEqual(body["scopeIds"], ["scope:repo-a", "scope:repo-b"])
        self.assertNotIn("scope", body)

    def test_scope_ids_are_deduplicated_and_keep_caller_order(self) -> None:
        body = self.recall_body(
            self.client(),
            scope_ids=["scope:b", "scope:a", "scope:b"],
        )
        self.assertEqual(body["scopeIds"], ["scope:b", "scope:a"])

    def test_scope_ids_accepts_a_comma_separated_string(self) -> None:
        body = self.recall_body(self.client(), scope_ids="scope:a, scope:b")
        self.assertEqual(body["scopeIds"], ["scope:a", "scope:b"])

    def test_scope_ids_wildcard_sends_the_wildcard(self) -> None:
        body = self.recall_body(self.client(), scope_ids=ALL_SCOPES_WILDCARD)
        self.assertEqual(body["scopeIds"], ALL_SCOPES_WILDCARD)

    def test_singular_wildcard_sends_the_wildcard(self) -> None:
        body = self.recall_body(self.client(), scope=ALL_SCOPES_WILDCARD)
        self.assertEqual(body["scope"], ALL_SCOPES_WILDCARD)
        self.assertNotIn("scopeIds", body)

    def test_scope_ids_sequence_wildcard_entry_is_the_wildcard(self) -> None:
        body = self.recall_body(self.client(), scope_ids=["*"])
        self.assertEqual(body["scopeIds"], ALL_SCOPES_WILDCARD)

    def test_legacy_scope_id_keyword_still_pins_one_scope(self) -> None:
        body = self.recall_body(self.client(), scope_id="scope:repo-a")
        self.assertEqual(body["scope"], "scope:repo-a")

    def test_conflicting_scope_and_scope_ids_raise_before_the_request(self) -> None:
        client = self.client()
        error = self.caught_value_error(
            client.recall, "deploy cadence", scope="scope:a", scope_ids=["scope:b"]
        )
        self.assertIsInstance(error, CortexScopeError)
        self.assertIsInstance(error, CortexError)
        self.assertEqual(getattr(error, "code", ""), "invalid_request")
        self.assertEqual(self.state.calls("/v1/recall"), [])

    def test_empty_scope_ids_raise_before_the_request(self) -> None:
        client = self.client()
        self.caught_value_error(client.recall, "deploy cadence", scope_ids=[])
        self.caught_value_error(client.recall, "deploy cadence", scope_ids="")
        self.caught_value_error(client.recall, "deploy cadence", scope_ids=["  "])
        self.caught_value_error(client.recall, "deploy cadence", scope_ids=42)
        self.assertEqual(self.state.calls("/v1/recall"), [])

    def test_scope_sequence_is_not_accepted_as_a_singular_scope(self) -> None:
        self.caught_value_error(self.client().recall, "deploy cadence", scope=["scope:a"])
        self.assertEqual(self.state.calls("/v1/recall"), [])

    def test_wildcard_scope_with_concrete_scope_ids_uses_the_explicit_list(self) -> None:
        body = self.recall_body(
            self.client(), scope="*", scope_ids=["scope:repo-a"]
        )
        self.assertEqual(body["scopeIds"], ["scope:repo-a"])

    def test_recall_budget_fields_still_forward(self) -> None:
        body = self.recall_body(
            self.client(),
            scope_ids=["scope:a"],
            k=3,
            max_tokens=500,
            rerank=True,
            include_history=True,
        )
        self.assertEqual(body["scopeIds"], ["scope:a"])
        self.assertEqual(body["k"], 3)
        self.assertEqual(body["max_tokens"], 500)
        self.assertIs(body["rerank"], True)
        self.assertIs(body["include_history"], True)


class PinnedClientTest(MultiScopeTestBase):
    def test_pinned_client_sends_its_scope_on_reads(self) -> None:
        client = self.client(scope="scope:team")
        body = self.recall_body(client)
        self.assertEqual(body["scope"], "scope:team")
        self.assertNotIn("scopeIds", body)

    def test_pinned_client_explicit_scope_ids_override_the_pin(self) -> None:
        client = self.client(scope="scope:team")
        body = self.recall_body(client, scope_ids=ALL_SCOPES_WILDCARD)
        self.assertEqual(body["scopeIds"], ALL_SCOPES_WILDCARD)
        self.assertNotIn("scope", body)

    def test_pinned_client_explicit_singular_scope_overrides_the_pin(self) -> None:
        client = self.client(scope="scope:team")
        body = self.recall_body(client, scope="scope:repo-a")
        self.assertEqual(body["scope"], "scope:repo-a")

    def test_scope_id_positional_argument_still_pins(self) -> None:
        client = CortexClient(self.url, None, "scope:legacy", 3.0)
        self.assertEqual(client.scope, "scope:legacy")
        body = self.recall_body(client)
        self.assertEqual(body["scope"], "scope:legacy")

    def test_pinned_wildcard_client_is_unpinned(self) -> None:
        client = self.client(scope=ALL_SCOPES_WILDCARD)
        self.assertIsNone(client.scope)
        self.assertEqual(client.scope_id, DEFAULT_SCOPE)
        body = self.recall_body(client)
        self.assertNotIn("scope", body)
        self.assertNotIn("scopeIds", body)

    def test_unpinned_client_keeps_scope_private_as_its_single_scope_default(self) -> None:
        client = self.client()
        self.assertIsNone(client.scope)
        self.assertEqual(client.scope_id, DEFAULT_PRIVATE_SCOPE_ID)

    def test_conflicting_constructor_scopes_raise(self) -> None:
        error = self.caught_value_error(
            CortexClient, self.url, None, "scope:a", 3.0, scope="scope:b"
        )
        self.assertIsInstance(error, ValueError)
        self.assertEqual(getattr(error, "code", ""), "invalid_options")


# ---------------------------------------------------------------------------
# Reads: documents, graph, entity and community projections
# ---------------------------------------------------------------------------


class ReadProjectionScopeTest(MultiScopeTestBase):
    def test_list_documents_defaults_to_full_authorized_scope(self) -> None:
        params = self.document_params(self.client())
        self.assertNotIn("scope", params)
        self.assertNotIn("scopes", params)

    def test_list_documents_scope_ids_use_the_comma_separated_query(self) -> None:
        params = self.document_params(
            self.client(), scope_ids=["scope:repo-a", "scope:repo-b"]
        )
        self.assertEqual(params["scopes"], "scope:repo-a,scope:repo-b")
        self.assertNotIn("scope", params)

    def test_list_documents_wildcard_uses_scope_star(self) -> None:
        params = self.document_params(self.client(), scope_ids=ALL_SCOPES_WILDCARD)
        self.assertEqual(params["scope"], ALL_SCOPES_WILDCARD)

    def test_list_documents_honours_a_pinned_scope(self) -> None:
        params = self.document_params(self.client(scope="scope:team"))
        self.assertEqual(params["scope"], "scope:team")

    def test_list_documents_keeps_filters_next_to_the_scope(self) -> None:
        params = self.document_params(
            self.client(), scope_ids=["scope:a"], q="runbook", limit=5, offset=0
        )
        self.assertEqual(params["scopes"], "scope:a")
        self.assertEqual(params["q"], "runbook")
        self.assertEqual(params["limit"], "5")
        self.assertEqual(params["offset"], "0")

    def test_graph_core_defaults_to_full_scope(self) -> None:
        self.client().graph_core(limit=4)
        params = _query(self.state.last("/v1/graph/core")["path"])
        self.assertNotIn("scope", params)
        self.assertNotIn("scopes", params)
        self.assertEqual(params["limit"], "4")

    def test_graph_core_scope_ids_and_wildcard(self) -> None:
        client = self.client()
        client.graph_core(scope_ids=["scope:a", "scope:b"])
        params = _query(self.state.calls("/v1/graph/core")[-1]["path"])
        self.assertEqual(params["scopes"], "scope:a,scope:b")
        client.graph_core(scope="*", connected_only=False)
        params = _query(self.state.calls("/v1/graph/core")[-1]["path"])
        self.assertEqual(params["scope"], "*")
        self.assertEqual(params["connectedOnly"], "false")

    def test_lookup_entity_defaults_to_full_scope_and_forwards_the_query(self) -> None:
        self.client().lookup_entity("Vulcan Quartz", limit=3, neighbor_limit=5)
        params = _query(self.state.last("/v1/graph/entity")["path"])
        self.assertNotIn("scope", params)
        self.assertEqual(params["q"], "Vulcan Quartz")
        self.assertEqual(params["limit"], "3")
        self.assertEqual(params["neighbor_limit"], "5")

    def test_lookup_entity_scope_ids_and_pin(self) -> None:
        self.client().lookup_entity("Vulcan", scope_ids=["scope:a", "scope:b"])
        params = _query(self.state.calls("/v1/graph/entity")[-1]["path"])
        self.assertEqual(params["scopes"], "scope:a,scope:b")
        self.client(scope="scope:team").lookup_entity("Vulcan")
        params = _query(self.state.calls("/v1/graph/entity")[-1]["path"])
        self.assertEqual(params["scope"], "scope:team")

    def test_lookup_entity_requires_a_query(self) -> None:
        with self.assertRaises(CortexError) as caught:
            self.client().lookup_entity("  ")
        self.assertEqual(caught.exception.code, "invalid_request")
        self.assertEqual(self.state.calls("/v1/graph/entity"), [])

    def test_search_communities_defaults_to_full_scope(self) -> None:
        self.client().search_communities("billing")
        params = _query(self.state.last("/v1/graph/communities/search")["path"])
        self.assertNotIn("scope", params)
        self.assertEqual(params["q"], "billing")

    def test_search_communities_scope_ids_list_and_wildcard(self) -> None:
        client = self.client()
        client.search_communities("billing", scope_ids=["scope:a"], limit=4)
        params = _query(self.state.calls("/v1/graph/communities/search")[-1]["path"])
        self.assertEqual(params["scopes"], "scope:a")
        self.assertEqual(params["limit"], "4")
        client.search_communities("", scope_ids="*")
        params = _query(self.state.calls("/v1/graph/communities/search")[-1]["path"])
        self.assertEqual(params["scope"], "*")
        self.assertNotIn("q", params)

    def test_projection_reads_reject_conflicting_scope_arguments(self) -> None:
        client = self.client()
        self.caught_value_error(client.list_documents, scope="scope:a", scope_ids=["scope:b"])
        self.caught_value_error(client.graph_core, scope="scope:a", scope_ids=[])
        self.caught_value_error(client.lookup_entity, "x", scope="a", scope_ids=["b"])
        self.caught_value_error(client.search_communities, scope="a", scope_ids=["b"])
        self.assertEqual(self.state.requests, [])


# ---------------------------------------------------------------------------
# Writes: strictly single-scope
# ---------------------------------------------------------------------------


class WriteScopeTest(MultiScopeTestBase):
    def test_record_defaults_to_scope_private(self) -> None:
        self.client().record("Deploys run on Fridays.")
        body = self.state.last("/v1/record")["body"]
        self.assertEqual(body["scope"], DEFAULT_SCOPE)

    def test_record_honours_a_pinned_scope(self) -> None:
        self.client(scope="scope:team").record("Deploys run on Fridays.")
        body = self.state.last("/v1/record")["body"]
        self.assertEqual(body["scope"], "scope:team")

    def test_record_accepts_an_explicit_single_scope(self) -> None:
        client = self.client()
        client.record("Deploys run on Fridays.", scope_id="scope:repo-a")
        self.assertEqual(self.state.last("/v1/record")["body"]["scope"], "scope:repo-a")
        client.record("Deploys run on Fridays.", scope="scope:repo-b")
        self.assertEqual(self.state.last("/v1/record")["body"]["scope"], "scope:repo-b")

    def test_writes_reject_the_wildcard(self) -> None:
        client = self.client()
        self.caught_value_error(client.record, "x", scope=ALL_SCOPES_WILDCARD)
        self.caught_value_error(client.record, "x", scope_id=ALL_SCOPES_WILDCARD)
        self.caught_value_error(
            client.assert_belief, "k", "x", scope=ALL_SCOPES_WILDCARD
        )
        self.caught_value_error(
            client.forget, value="x", reason="gone", scope=ALL_SCOPES_WILDCARD
        )
        self.caught_value_error(
            client.evidence_by_source, "doc://x", scope=ALL_SCOPES_WILDCARD
        )
        self.caught_value_error(client.enrich, scope=ALL_SCOPES_WILDCARD)
        self.assertEqual(self.state.requests, [])

    def test_writes_reject_a_scope_array(self) -> None:
        client = self.client()
        self.caught_value_error(client.record, "x", scope=["scope:a"])
        self.caught_value_error(client.record, "x", scope_id=["scope:a", "scope:b"])
        self.caught_value_error(
            client.assert_belief, "k", "x", scope_id={"scope:a"}
        )
        self.caught_value_error(
            client.forget, value="x", reason="gone", scope_id=("scope:a",)
        )
        self.assertEqual(self.state.requests, [])

    def test_assert_belief_defaults_to_scope_private(self) -> None:
        self.client().assert_belief("deploy.day", "Deploys run on Fridays.")
        self.assertEqual(self.state.last("/v1/assert")["body"]["scope"], DEFAULT_SCOPE)

    def test_forget_defaults_to_scope_private(self) -> None:
        self.client().forget(value="Deploys run on Fridays.", reason="deploy moved")
        self.assertEqual(self.state.last("/v1/forget")["body"]["scope"], DEFAULT_SCOPE)

    def test_evidence_by_source_is_single_scope(self) -> None:
        client = self.client()
        client.evidence_by_source("doc://one")
        params = _query(self.state.last("/v1/evidence/by-source")["path"])
        self.assertEqual(params["scope"], DEFAULT_SCOPE)
        client.evidence_by_source("doc://one", scope="scope:repo-a")
        params = _query(self.state.calls("/v1/evidence/by-source")[-1]["path"])
        self.assertEqual(params["scope"], "scope:repo-a")

    def test_enrich_defaults_to_scope_private_and_honours_a_scope(self) -> None:
        client = self.client()
        client.enrich()
        self.assertEqual(self.state.last("/v1/enrich")["body"]["scope"], DEFAULT_SCOPE)
        client.enrich(scope="scope:repo-a")
        self.assertEqual(
            self.state.calls("/v1/enrich")[-1]["body"]["scope"], "scope:repo-a"
        )

    def test_enrich_status_scopes_only_when_no_job_id_is_given(self) -> None:
        client = self.client()
        client.enrich_status(job_id="job_0001")
        params = _query(self.state.calls("/v1/enrich/status")[-1]["path"])
        self.assertNotIn("scope", params)
        client.enrich_status()
        params = _query(self.state.calls("/v1/enrich/status")[-1]["path"])
        self.assertEqual(params["scope"], DEFAULT_SCOPE)

    def test_write_conflicting_scope_arguments_raise(self) -> None:
        client = self.client()
        self.caught_value_error(
            client.record, "x", scope="scope:a", scope_id="scope:b"
        )
        self.assertEqual(self.state.requests, [])


# ---------------------------------------------------------------------------
# Profiles and framework bridges stay pinned / expose scope_ids
# ---------------------------------------------------------------------------


class ProfilePinningTest(MultiScopeTestBase):
    def test_profile_recall_is_pinned_to_the_profile_scope(self) -> None:
        profile = self.client().profile("my-project")
        profile.recall("deploy cadence")
        body = self.state.last("/v1/recall")["body"]
        self.assertEqual(body["scope"], profile_scope_id("my-project"))
        self.assertNotIn("scopeIds", body)

    def test_profile_recall_ignores_a_pinned_client_scope(self) -> None:
        profile = self.client(scope="scope:team").profile("billing")
        profile.recall("invoice cadence")
        body = self.state.last("/v1/recall")["body"]
        self.assertEqual(body["scope"], profile_scope_id("billing"))

    def test_profile_list_is_pinned_to_the_profile_scope(self) -> None:
        profile = self.client().profile("my-project")
        profile.list(limit=5)
        params = _query(self.state.last("/v1/documents")["path"])
        self.assertEqual(params["scope"], profile_scope_id("my-project"))

    def test_openai_tool_recall_stays_in_the_tool_scope_by_default(self) -> None:
        tools = create_openai_agent_tools(self.client(), scope_id="scope:profile:tools")
        tools["cortex_recall"](query="deploy cadence")
        body = self.state.last("/v1/recall")["body"]
        self.assertEqual(body["scope"], "scope:profile:tools")
        self.assertNotIn("scopeIds", body)

    def test_openai_tool_recall_forwards_explicit_scope_ids(self) -> None:
        tools = create_openai_agent_tools(self.client(), scope_id="scope:profile:tools")
        result = tools["cortex_recall"](
            query="deploy cadence", scope_ids=["scope:repo-a", "scope:repo-b"]
        )
        body = self.state.last("/v1/recall")["body"]
        self.assertEqual(body["scopeIds"], ["scope:repo-a", "scope:repo-b"])
        self.assertNotIn("scope", body)
        self.assertEqual(result["status"], "ok")
        self.assertIn("<cortex_data_only", result["context"])

    def test_openai_tool_recall_wildcard(self) -> None:
        tools = create_openai_agent_tools(self.client(), scope_id="scope:profile:tools")
        tools["cortex_recall"](query="deploy cadence", scope_ids="*")
        body = self.state.last("/v1/recall")["body"]
        self.assertEqual(body["scopeIds"], ALL_SCOPES_WILDCARD)

    def test_crewai_search_forwards_scope_ids(self) -> None:
        memory = CortexCrewAIMemory(self.client(), profile="crew")
        memory.search("renewal quarter", scope_ids="*")
        body = self.state.last("/v1/recall")["body"]
        self.assertEqual(body["scopeIds"], ALL_SCOPES_WILDCARD)

    def test_crewai_search_defaults_to_the_profile_scope(self) -> None:
        memory = CortexCrewAIMemory(self.client(), profile="crew")
        memory.search("renewal quarter")
        body = self.state.last("/v1/recall")["body"]
        self.assertEqual(body["scope"], profile_scope_id("crew"))
        self.assertNotIn("scopeIds", body)

    def test_litellm_injection_forwards_scope_ids(self) -> None:
        callback = CortexLiteLLMCallback(self.client(), profile="billing")
        messages = callback.inject_memory_context(
            [{"role": "user", "content": "refund window?"}], scope_ids=["scope:a"]
        )
        body = self.state.last("/v1/recall")["body"]
        self.assertEqual(body["scopeIds"], ["scope:a"])
        self.assertTrue(any("<cortex_data_only" in str(m.get("content")) for m in messages))


if __name__ == "__main__":  # pragma: no cover
    unittest.main()
