"""Multi-scope read contract for the Hermes provider (doc 20 §2/§5, OB-17).

Covered here, over both the zero-dependency client and the Hermes surfaces:

* default recall omits the scope field (server searches every authorized scope),
* explicit ``scope`` / ``scope_id`` / ``scope_ids`` (list or ``"*"``) forward
  cleanly through :meth:`CortexClient.recall`, the ``cortex_recall`` tool and
  ``hermes cortex recall``,
* an explicitly pinned ``scope`` is honoured on recall and prefetch until the
  caller overrides it,
* writes and checkpoints stay strictly single-scope and reject ``"*"``,
* the CLI's ``--scope`` / ``--scopes`` / ``--all-scopes`` selection.

Stdlib ``unittest`` only; the provider/CLI tests reuse the loopback HTTP server
from ``test_hermes_provider`` (no public network, no third-party dependency).
"""

from __future__ import annotations

import contextlib
import importlib
import io
import json
import os
import socket
import sys
import time
import unittest
import urllib.parse
from pathlib import Path
from tempfile import TemporaryDirectory

try:  # discovery from the tests directory (the frozen gate command)
    from test_hermes_provider import (  # type: ignore
        ProviderTestBase,
        _run_cli,
        _wait_for,
    )
except ImportError:  # pragma: no cover - package-style import
    from .test_hermes_provider import (  # type: ignore
        ProviderTestBase,
        _run_cli,
        _wait_for,
    )

client_module = importlib.import_module("hermes.client")
plugin = importlib.import_module("hermes")

CortexClient = client_module.CortexClient
CortexConfig = client_module.CortexConfig
CortexError = client_module.CortexError
ALL_SCOPES_WILDCARD = client_module.ALL_SCOPES_WILDCARD

CHECKPOINT_MESSAGES = [
    {"role": "user", "content": "We ship the multi-scope provider on Tuesday."},
    {"role": "assistant", "content": "Recorded: Tuesday multi-scope release."},
]


def _capturing_client(*, scope: str = "private", pinned: bool = False) -> tuple:
    """A client whose ``_http`` records the payload instead of sending it."""
    client = CortexClient(
        CortexConfig(
            url="http://127.0.0.1:8787",
            scope=scope,
            scope_pinned=pinned,
            timeout_s=1.0,
            timeout_explicit=True,
            allow_cli_fallback=False,
        )
    )
    seen: list = []

    def fake_http(method, path, body, timeout):
        seen.append({"method": method, "path": path, "body": dict(body or {})})
        return {"status": "nothing_known", "items": []}

    client._http = fake_http  # type: ignore[assignment]
    return client, seen


class TestScopeSelectionOnTheClient(unittest.TestCase):
    """``CortexClient.recall`` / writes — payload-level contract (no network)."""

    def test_default_recall_omits_every_scope_field(self) -> None:
        client, seen = _capturing_client()
        client.recall("release train")
        body = seen[-1]["body"]
        self.assertNotIn("scope", body)
        self.assertNotIn("scopeIds", body)
        self.assertEqual(client.ROUTE_RECALL, seen[-1]["path"])

    def test_pinned_scope_is_sent_on_recall(self) -> None:
        client, seen = _capturing_client(scope="team", pinned=True)
        client.recall("release train")
        self.assertEqual("team", seen[-1]["body"]["scope"])
        self.assertNotIn("scopeIds", seen[-1]["body"])

    def test_explicit_singular_scope_overrides_a_pin(self) -> None:
        client, seen = _capturing_client(scope="team", pinned=True)
        client.recall("release train", scope="scope:repo-billing")
        body = seen[-1]["body"]
        self.assertEqual("scope:repo-billing", body["scope"])
        self.assertNotIn("scopeIds", body)

    def test_explicit_wildcard_scope_is_sent_verbatim(self) -> None:
        client, seen = _capturing_client(scope="team", pinned=True)
        client.recall("release train", scope=ALL_SCOPES_WILDCARD)
        body = seen[-1]["body"]
        self.assertEqual("*", body["scope"])
        self.assertNotIn("scopeIds", body)

    def test_scope_ids_list_is_forwarded_without_a_singular_scope(self) -> None:
        client, seen = _capturing_client(scope="team", pinned=True)
        client.recall("release train", scope_ids=["scope:a", "scope:b"])
        body = seen[-1]["body"]
        self.assertEqual(["scope:a", "scope:b"], body["scopeIds"])
        self.assertNotIn("scope", body)

    def test_scope_ids_wildcard_is_forwarded(self) -> None:
        client, seen = _capturing_client()
        client.recall("release train", scope_ids=ALL_SCOPES_WILDCARD)
        body = seen[-1]["body"]
        self.assertEqual("*", body["scopeIds"])
        self.assertNotIn("scope", body)
        client.recall("release train again", scope_ids=["*"])
        self.assertEqual("*", seen[-1]["body"]["scopeIds"])

    def test_scope_ids_accepts_a_comma_separated_string(self) -> None:
        client, seen = _capturing_client()
        client.recall("release train", scope_ids="scope:a, scope:b")
        self.assertEqual(["scope:a", "scope:b"], seen[-1]["body"]["scopeIds"])

    def test_scope_ids_deduplicates_and_preserves_order(self) -> None:
        client, seen = _capturing_client()
        client.recall("release train", scope_ids=["scope:b", "scope:a", "scope:b"])
        self.assertEqual(["scope:b", "scope:a"], seen[-1]["body"]["scopeIds"])
        # An ordered tuple is accepted and keeps the caller's order.
        client.recall("release train", scope_ids=("scope:a", "scope:b"))
        self.assertEqual(["scope:a", "scope:b"], seen[-1]["body"]["scopeIds"])

    def test_empty_scope_ids_fails_closed_before_the_call(self) -> None:
        client, seen = _capturing_client()
        for empty in ([], ("",), " , ", ""):
            with self.assertRaises(CortexError) as caught:
                client.recall("release train", scope_ids=empty)
            self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual([], seen, "invalid scope_ids must not reach the transport")

    def test_concrete_scope_and_scope_ids_conflict_fails_closed(self) -> None:
        client, seen = _capturing_client()
        with self.assertRaises(CortexError) as caught:
            client.recall("release train", scope="scope:a", scope_ids=["scope:b"])
        self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual([], seen)

    def test_wildcard_mixed_with_concrete_ids_fails_closed(self) -> None:
        client, seen = _capturing_client()
        with self.assertRaises(CortexError) as caught:
            client.recall("release train", scope_ids=["*", "scope:a"])
        self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual([], seen)

    def test_non_string_scope_ids_fail_closed(self) -> None:
        client, seen = _capturing_client()
        with self.assertRaises(CortexError) as caught:
            client.recall("release train", scope_ids=[1, 2])
        self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual([], seen)

    def test_unordered_scope_ids_fail_closed(self) -> None:
        client, seen = _capturing_client()
        for unordered in ({"scope:a", "scope:b"}, frozenset({"scope:a"})):
            with self.assertRaises(CortexError) as caught:
                client.recall("release train", scope_ids=unordered)
            self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual([], seen, "a set has no caller order and must be rejected")

    def test_wildcard_scope_and_scope_ids_conflict_fails_closed(self) -> None:
        client, seen = _capturing_client()
        with self.assertRaises(CortexError) as caught:
            client.recall("release train", scope="*", scope_ids=["scope:a"])
        self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual([], seen)

    def test_non_string_singular_scope_fails_closed(self) -> None:
        client, seen = _capturing_client()
        with self.assertRaises(CortexError) as caught:
            client.recall("release train", scope=["scope:a"])
        self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual([], seen)

    def test_writes_default_to_one_concrete_scope(self) -> None:
        client, seen = _capturing_client()
        client.record("evidence")
        self.assertEqual("private", seen[-1]["body"]["scope"])
        self.assertNotIn("scopeIds", seen[-1]["body"])
        client.assert_belief("claim")
        self.assertEqual("private", seen[-1]["body"]["scope"])
        self.assertNotIn("scopeIds", seen[-1]["body"])
        # Unpinned by-id forget omits "scope" so the server resolves the
        # target record's owning scope (no false 403 against "private").
        client.forget(evidence_id="ev_1", reason="retracted")
        body = seen[-1]["body"]
        self.assertNotIn("scope", body)
        self.assertNotIn("scopeIds", body)
        client.forget(belief_id="bf_1", reason="retracted")
        body = seen[-1]["body"]
        self.assertNotIn("scope", body)
        self.assertNotIn("scopeIds", body)
        client.watch()
        self.assertIn("scope=private", seen[-1]["path"])
        self.assertNotIn("scopeIds", seen[-1]["path"])

    def test_forget_scope_variants_send_one_concrete_scope(self) -> None:
        client, seen = _capturing_client()
        # Value-target forget keeps the concrete single-scope default.
        client.forget(value="secret value", reason="retracted")
        body = seen[-1]["body"]
        self.assertEqual("private", body["scope"])
        self.assertNotIn("scopeIds", body)
        # An explicit scope is forwarded and stays single-scope.
        client.forget(evidence_id="ev_1", reason="retracted", scope="scope:repo-auth")
        body = seen[-1]["body"]
        self.assertEqual("scope:repo-auth", body["scope"])
        self.assertNotIn("scopeIds", body)
        # A pinned profile keeps the pin on by-id and value forget.
        pinned, pinned_seen = _capturing_client(scope="scope:repo-auth", pinned=True)
        pinned.forget(evidence_id="ev_1", reason="retracted")
        body = pinned_seen[-1]["body"]
        self.assertEqual("scope:repo-auth", body["scope"])
        self.assertNotIn("scopeIds", body)
        pinned.forget(belief_id="bf_1", reason="retracted")
        body = pinned_seen[-1]["body"]
        self.assertEqual("scope:repo-auth", body["scope"])
        self.assertNotIn("scopeIds", body)
        pinned.forget(value="secret value", reason="retracted")
        body = pinned_seen[-1]["body"]
        self.assertEqual("scope:repo-auth", body["scope"])
        self.assertNotIn("scopeIds", body)

    def test_writes_use_an_explicitly_pinned_scope(self) -> None:
        client, seen = _capturing_client(scope="scope:repo-auth", pinned=True)
        client.record("evidence")
        self.assertEqual("scope:repo-auth", seen[-1]["body"]["scope"])

    def test_writes_reject_the_wildcard(self) -> None:
        client, seen = _capturing_client()
        for call in (
            lambda: client.record("evidence", scope="*"),
            lambda: client.assert_belief("claim", scope="*"),
            lambda: client.forget(evidence_id="ev_1", reason="retracted", scope="*"),
            lambda: client.watch(scope="*"),
        ):
            with self.assertRaises(CortexError) as caught:
                call()
            self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual([], seen, "a wildcard write must never reach the transport")

    def test_writes_reject_a_scope_list(self) -> None:
        client, seen = _capturing_client()
        with self.assertRaises(CortexError) as caught:
            client.record("evidence", scope=["scope:a", "scope:b"])
        self.assertEqual("invalid_request", caught.exception.code)
        self.assertEqual([], seen)

    def test_wildcard_default_scope_still_writes_to_the_single_scope_default(self) -> None:
        config = CortexConfig.resolve(env={"CORTEX_SCOPE": "*"}, sidecar={})
        self.assertEqual("*", config.scope)
        self.assertFalse(config.scope_pinned)
        client = CortexClient(config)
        seen: list = []
        client._http = lambda method, path, body, timeout: (  # type: ignore[assignment]
            seen.append(dict(body or {})) or {"status": "nothing_known", "items": []}
        )
        client.record("evidence")
        self.assertEqual("private", seen[-1]["scope"])
        client.recall("release train")
        self.assertNotIn("scope", seen[-1])
        self.assertNotIn("scopeIds", seen[-1])


class TestScopePinResolution(unittest.TestCase):
    """An unpinned profile is the multi-scope default; a pin is explicit."""

    def test_unpinned_default(self) -> None:
        config = CortexConfig.resolve(env={}, sidecar={})
        self.assertEqual("private", config.scope)
        self.assertFalse(config.scope_pinned)
        self.assertFalse(CortexConfig().scope_pinned)

    def test_env_scope_pins(self) -> None:
        config = CortexConfig.resolve(env={"CORTEX_SCOPE": "scope:repo-auth"}, sidecar={})
        self.assertEqual("scope:repo-auth", config.scope)
        self.assertTrue(config.scope_pinned)

    def test_sidecar_scope_pins(self) -> None:
        config = CortexConfig.resolve(env={}, sidecar={"scope": "team"})
        self.assertEqual("team", config.scope)
        self.assertTrue(config.scope_pinned)

    def test_explicit_override_pins(self) -> None:
        config = CortexConfig.resolve(env={}, sidecar={}, scope="org")
        self.assertTrue(config.scope_pinned)

    def test_wildcard_override_is_not_a_concrete_pin(self) -> None:
        config = CortexConfig.resolve(env={}, sidecar={}, scope="*")
        self.assertFalse(config.scope_pinned)

    def test_client_exposes_the_pin(self) -> None:
        self.assertTrue(
            CortexClient(CortexConfig(scope="team", scope_pinned=True)).scope_pinned
        )
        self.assertFalse(CortexClient(CortexConfig(scope="team")).scope_pinned)


class TestProviderMultiScope(ProviderTestBase):
    """Provider hooks and the ``cortex_recall`` tool against the loopback API."""

    def _unpin(self) -> None:
        """Remove the profile's scope pin: the multi-scope default state."""
        os.environ.pop("CORTEX_SCOPE", None)
        (self.home / "cortex.json").write_text(
            json.dumps({"url": self.url}), encoding="utf-8"
        )

    def _recall_bodies(self) -> list:
        return [request["body"] for request in self.state.ops("/v1/recall")]

    def test_unpinned_tool_recall_searches_all_authorized_scopes(self) -> None:
        self._unpin()
        provider = self.provider()
        payload = json.loads(
            provider.handle_tool_call("cortex_recall", {"query": "release train"})
        )
        self.assertTrue(payload["success"])
        body = self._recall_bodies()[0]
        self.assertNotIn("scope", body)
        self.assertNotIn("scopeIds", body)

    def test_unpinned_prefetch_omits_the_scope_and_stays_fast(self) -> None:
        self._unpin()
        provider = self.provider()
        self.assertIn("[evidence ev_0001]", provider.prefetch("when do releases train leave?"))
        body = self._recall_bodies()[0]
        self.assertNotIn("scope", body)
        self.assertNotIn("scopeIds", body)
        self.assertIs(False, body["use_decomposer"])

    def test_queue_prefetch_keeps_the_full_scope_default(self) -> None:
        self._unpin()
        provider = self.provider()
        provider.queue_prefetch("when do releases train leave?")
        self.assertTrue(_wait_for(lambda: len(self.state.ops("/v1/recall")) == 1))
        body = self._recall_bodies()[0]
        self.assertNotIn("scope", body)
        self.assertIs(False, body["use_decomposer"])

    def test_pinned_profile_recall_and_prefetch_keep_the_pin(self) -> None:
        provider = self.provider()  # base fixture pins scope=private
        provider.prefetch("when do releases train leave?")
        provider.handle_tool_call("cortex_recall", {"query": "release train"})
        for body in self._recall_bodies():
            self.assertEqual("private", body["scope"])
            self.assertNotIn("scopeIds", body)

    def test_tool_scope_id_overrides_a_pinned_profile(self) -> None:
        provider = self.provider()
        payload = json.loads(
            provider.handle_tool_call(
                "cortex_recall", {"query": "release train", "scope_id": "scope:repo-auth"}
            )
        )
        self.assertTrue(payload["success"])
        body = self._recall_bodies()[0]
        self.assertEqual("scope:repo-auth", body["scope"])
        self.assertNotIn("scopeIds", body)

    def test_tool_scope_alias_is_forwarded(self) -> None:
        self._unpin()
        provider = self.provider()
        provider.handle_tool_call(
            "cortex_recall", {"query": "release train", "scope": "scope:repo-billing"}
        )
        self.assertEqual("scope:repo-billing", self._recall_bodies()[0]["scope"])

    def test_tool_scope_ids_list_is_forwarded(self) -> None:
        self._unpin()
        provider = self.provider()
        payload = json.loads(
            provider.handle_tool_call(
                "cortex_recall",
                {"query": "release train", "scope_ids": ["scope:a", "scope:b"]},
            )
        )
        self.assertTrue(payload["success"])
        body = self._recall_bodies()[0]
        self.assertEqual(["scope:a", "scope:b"], body["scopeIds"])
        self.assertNotIn("scope", body)

    def test_tool_scope_ids_wildcard_is_forwarded(self) -> None:
        self._unpin()
        provider = self.provider()
        provider.handle_tool_call(
            "cortex_recall", {"query": "release train", "scope_ids": "*"}
        )
        body = self._recall_bodies()[0]
        self.assertEqual("*", body["scopeIds"])
        self.assertNotIn("scope", body)

    def test_tool_scope_id_wildcard_is_forwarded(self) -> None:
        self._unpin()
        provider = self.provider()
        provider.handle_tool_call(
            "cortex_recall", {"query": "release train", "scope_id": "*"}
        )
        body = self._recall_bodies()[0]
        self.assertEqual("*", body["scope"])
        self.assertNotIn("scopeIds", body)

    def test_tool_scope_conflict_and_empty_list_fail_closed(self) -> None:
        self._unpin()
        provider = self.provider()
        conflict = json.loads(
            provider.handle_tool_call(
                "cortex_recall",
                {"query": "q", "scope_id": "scope:a", "scope_ids": ["scope:b"]},
            )
        )
        self.assertFalse(conflict["success"])
        self.assertEqual("invalid_request", conflict["code"])
        empty = json.loads(
            provider.handle_tool_call("cortex_recall", {"query": "q", "scope_ids": []})
        )
        self.assertFalse(empty["success"])
        self.assertEqual("invalid_request", empty["code"])
        bad_type = json.loads(
            provider.handle_tool_call("cortex_recall", {"query": "q", "scope_ids": [1]})
        )
        self.assertFalse(bad_type["success"])
        self.assertEqual("invalid_request", bad_type["code"])
        self.assertEqual([], self.state.ops("/v1/recall"))

    def test_tool_returns_scope_provenance_when_the_server_reports_it(self) -> None:
        self.state.recall_response = {
            "status": "ok",
            "items": [
                {
                    "type": "evidence",
                    "id": "ev_0001",
                    "text": "Deploys go out on Tuesdays after 14:00 UTC.",
                    "scopeId": "scope:repo-auth",
                }
            ],
            "scopesQueried": ["scope:repo-auth", "scope:repo-billing"],
            "scopeFacets": [{"scopeId": "scope:repo-auth", "count": 1}],
        }
        provider = self.provider()
        payload = json.loads(
            provider.handle_tool_call("cortex_recall", {"query": "release train"})
        )
        self.assertTrue(payload["success"])
        self.assertEqual(
            ["scope:repo-auth", "scope:repo-billing"], payload["scopes_queried"]
        )
        self.assertEqual([{"scopeId": "scope:repo-auth", "count": 1}], payload["scope_facets"])
        self.assertEqual("scope:repo-auth", payload["items"][0]["scope_id"])

    def test_tool_reports_an_honest_empty_scope_answer(self) -> None:
        # An authorized set that carries no data must answer honestly with an
        # empty scopes_queried/scope_facets, never fall back to another scope.
        self.state.recall_response = {
            "status": "nothing_known",
            "items": [],
            "scopesQueried": [],
            "scopeFacets": [],
            "abstentionReason": "scope_empty",
        }
        provider = self.provider()
        payload = json.loads(
            provider.handle_tool_call("cortex_recall", {"query": "unknown thing"})
        )
        self.assertTrue(payload["success"])
        self.assertEqual("nothing_known", payload["status"])
        self.assertEqual([], payload["scopes_queried"])
        self.assertEqual([], payload["scope_facets"])

    def test_recall_tool_schema_declares_multi_scope_arguments(self) -> None:
        schema = {
            entry["name"]: entry for entry in plugin.CortexMemoryProvider().get_tool_schemas()
        }["cortex_recall"]
        properties = schema["parameters"]["properties"]
        self.assertEqual("string", properties["scope_id"]["type"])
        self.assertIn("scope_ids", properties)
        self.assertTrue(properties["scope_ids"]["description"])
        self.assertIn("every authorized scope", properties["scope_ids"]["description"])
        self.assertIn("every authorized scope", properties["scope_id"]["description"])
        self.assertIn("every scope you are authorized to read", schema["description"])
        self.assertEqual(["query"], schema["parameters"]["required"])

    def test_writes_and_checkpoints_stay_strictly_single_scope(self) -> None:
        self._unpin()
        provider = self.provider()
        provider.sync_turn("a durable turn", "recorded", session_id="sess-1")
        provider.handle_tool_call("cortex_record", {"content": "Deploys are Tuesdays."})
        self.assertTrue(_wait_for(lambda: len(self.state.ops("/v1/record")) >= 2))
        provider.handle_tool_call(
            "cortex_assert",
            {
                "content": "Release trains leave on Tuesdays.",
                "claim_key": "release-train#departure-day",
                "derived_from": ["ev_0001"],
            },
        )
        provider.handle_tool_call(
            "cortex_forget", {"evidence_id": "ev_0001", "reason": "retracted"}
        )
        provider.handle_tool_call("cortex_watch", {"since_seq": 3})
        provider.on_pre_compress(CHECKPOINT_MESSAGES)
        record_bodies = [request["body"] for request in self.state.ops("/v1/record")]
        self.assertGreaterEqual(len(record_bodies), 2)
        for body in record_bodies:
            self.assertEqual("private", body["scope"])
            self.assertNotIn("scopeIds", body)
        assert_body = self.state.ops("/v1/assert")[0]["body"]
        self.assertEqual("private", assert_body["scope"])
        forget_body = self.state.ops("/v1/forget")[0]["body"]
        # Unpinned by-id forget omits "scope" so the server resolves the
        # target record's owning scope.
        self.assertNotIn("scope", forget_body)
        self.assertNotIn("scopeIds", forget_body)
        watch_path = self.state.ops("/v1/watch")[0]["path"]
        self.assertIn("scope=private", watch_path)
        self.assertNotIn("scopeIds", watch_path)

    def test_write_tools_reject_non_concrete_scopes_with_zero_http(self) -> None:
        self._unpin()
        provider = self.provider()
        base_args = {
            "cortex_record": {"content": "Deploys are Tuesdays."},
            "cortex_assert": {
                "content": "Release trains leave on Tuesdays.",
                "claim_key": "release-train#departure-day",
                "derived_from": ["ev_0001"],
            },
            "cortex_forget": {"evidence_id": "ev_0001", "reason": "retracted"},
            "cortex_watch": {"since_seq": 3},
        }
        invalid_scopes = (
            {"scope": "*"},
            {"scope": ["scope:a", "scope:b"]},
            {"scope_id": "*"},
            {"scope_ids": ["scope:a"]},
        )
        before = len(self.state.requests)
        for tool, args in base_args.items():
            for scope_args in invalid_scopes:
                with self.subTest(tool=tool, scope_args=scope_args):
                    payload = json.loads(
                        provider.handle_tool_call(tool, {**args, **scope_args})
                    )
                    self.assertIs(False, payload["success"])
                    self.assertEqual("invalid_request", payload["code"])
        self.assertEqual(
            before,
            len(self.state.requests),
            "an invalid write scope must never reach the transport",
        )

    def test_write_tools_forward_a_concrete_scope(self) -> None:
        self._unpin()
        provider = self.provider()
        concrete = "scope:repo-auth"

        record_payload = json.loads(
            provider.handle_tool_call(
                "cortex_record", {"content": "Deploys are Tuesdays.", "scope": concrete}
            )
        )
        self.assertTrue(record_payload["success"])
        record_body = self.state.ops("/v1/record")[0]["body"]
        self.assertEqual(concrete, record_body["scope"])
        self.assertNotIn("scopeIds", record_body)

        assert_payload = json.loads(
            provider.handle_tool_call(
                "cortex_assert",
                {
                    "content": "Release trains leave on Tuesdays.",
                    "claim_key": "release-train#departure-day",
                    "derived_from": ["ev_0001"],
                    "scope": concrete,
                },
            )
        )
        self.assertTrue(assert_payload["success"])
        assert_body = self.state.ops("/v1/assert")[0]["body"]
        self.assertEqual(concrete, assert_body["scope"])
        self.assertNotIn("scopeIds", assert_body)

        forget_payload = json.loads(
            provider.handle_tool_call(
                "cortex_forget",
                {"evidence_id": "ev_0001", "reason": "retracted", "scope": concrete},
            )
        )
        self.assertTrue(forget_payload["success"])
        forget_body = self.state.ops("/v1/forget")[0]["body"]
        self.assertEqual(concrete, forget_body["scope"])
        self.assertNotIn("scopeIds", forget_body)

        watch_payload = json.loads(
            provider.handle_tool_call(
                "cortex_watch", {"since_seq": 3, "scope": concrete}
            )
        )
        self.assertTrue(watch_payload["success"])
        watch_path = self.state.ops("/v1/watch")[0]["path"]
        query = urllib.parse.parse_qs(urllib.parse.urlsplit(watch_path).query)
        self.assertEqual([concrete], query.get("scope"))
        self.assertNotIn("scopeIds", watch_path)

    def test_forget_tool_by_id_scope_resolution(self) -> None:
        self._unpin()
        provider = self.provider()
        for target in ({"evidence_id": "ev_0001"}, {"belief_id": "bf_0001"}):
            with self.subTest(target=target):
                self.state.requests.clear()
                payload = json.loads(
                    provider.handle_tool_call(
                        "cortex_forget", {**target, "reason": "retracted"}
                    )
                )
                self.assertTrue(payload["success"])
                body = self.state.ops("/v1/forget")[0]["body"]
                self.assertNotIn("scope", body)
                self.assertNotIn("scopeIds", body)

        self.state.requests.clear()
        provider.handle_tool_call(
            "cortex_forget", {"value": "secret", "reason": "retracted"}
        )
        body = self.state.ops("/v1/forget")[0]["body"]
        self.assertEqual("private", body["scope"])
        self.assertNotIn("scopeIds", body)

        self.state.requests.clear()
        provider.handle_tool_call(
            "cortex_forget",
            {
                "evidence_id": "ev_0001",
                "reason": "retracted",
                "scope": "scope:repo-auth",
            },
        )
        body = self.state.ops("/v1/forget")[0]["body"]
        self.assertEqual("scope:repo-auth", body["scope"])
        self.assertNotIn("scopeIds", body)

        os.environ["CORTEX_SCOPE"] = "scope:repo-auth"
        (self.home / "cortex.json").write_text(
            json.dumps({"url": self.url, "scope": "scope:repo-auth"}),
            encoding="utf-8",
        )
        pinned = self.provider()
        self.state.requests.clear()
        pinned.handle_tool_call(
            "cortex_forget", {"evidence_id": "ev_0001", "reason": "retracted"}
        )
        body = self.state.ops("/v1/forget")[0]["body"]
        self.assertEqual("scope:repo-auth", body["scope"])
        self.assertNotIn("scopeIds", body)

    def test_recall_tool_rejects_non_string_scope_id(self) -> None:
        self._unpin()
        provider = self.provider()
        for key in ("scope_id", "scope"):
            with self.subTest(key=key):
                payload = json.loads(
                    provider.handle_tool_call(
                        "cortex_recall",
                        {"query": "release train", key: ["a", "b"]},
                    )
                )
                self.assertIs(False, payload["success"])
                self.assertEqual("invalid_request", payload["code"])
                self.assertNotIn("['a', 'b']", json.dumps(payload))
        self.assertEqual([], self.state.ops("/v1/recall"))

    def test_assert_tool_rejects_bare_string_derived_from_and_quotes(self) -> None:
        provider = self.provider()
        base = {
            "content": "Release trains leave on Tuesdays.",
            "claim_key": "release-train#departure-day",
        }
        for extra, field in (
            ({"derived_from": "ev_0001"}, "derived_from"),
            ({"derived_from": ["ev_0001"], "quotes": "verbatim"}, "quotes"),
        ):
            with self.subTest(field=field):
                payload = json.loads(
                    provider.handle_tool_call("cortex_assert", {**base, **extra})
                )
                self.assertIs(False, payload["success"])
                self.assertEqual("invalid_request", payload["code"])
                self.assertIn(field, payload["error"])
        self.assertEqual([], self.state.ops("/v1/assert"))

    def test_record_tool_returns_integrity_receipt_fields(self) -> None:
        provider = self.provider()
        client = provider._bind_client()
        seen: list = []

        def fake_http(method, path, body, timeout):
            seen.append({"method": method, "path": path, "body": dict(body or {})})
            return {
                "evidence": {
                    "evidence_id": "ev_0042",
                    "contentHash": "sha256:abc123",
                    "signature": "sig-xyz",
                    "seq": 7,
                    "recordedAt": "2026-12-19T00:00:00Z",
                    "integrity": "agent_verified",
                }
            }

        client._http = fake_http  # type: ignore[assignment]
        payload = json.loads(
            provider.handle_tool_call(
                "cortex_record",
                {
                    "content": "Deploys are Tuesdays.",
                    "integrity_level": "agent_verified",
                },
            )
        )
        self.assertTrue(payload["success"])
        self.assertEqual("ev_0042", payload["evidence_id"])
        self.assertEqual("sha256:abc123", payload["content_hash"])
        self.assertEqual("sig-xyz", payload["signature"])
        self.assertEqual(7, payload["seq"])
        self.assertEqual("2026-12-19T00:00:00Z", payload["recorded_at"])
        self.assertEqual("agent_verified", payload["integrity"])
        self.assertEqual(client.ROUTE_RECORD, seen[-1]["path"])
        self.assertEqual("agent_verified", seen[-1]["body"]["integrity"])

    def test_recall_tool_forwards_abstention_reason(self) -> None:
        provider = self.provider()
        for response_shape, expected in (
            (
                {"abstentionReason": "scope_empty", "abstention_reason": "ignored"},
                "scope_empty",
            ),
            ({"abstention_reason": "below_floor"}, "below_floor"),
        ):
            with self.subTest(expected=expected):
                self.state.recall_response = {
                    "status": "nothing_known",
                    "items": [],
                    **response_shape,
                }
                payload = json.loads(
                    provider.handle_tool_call(
                        "cortex_recall", {"query": "unknown thing"}
                    )
                )
                self.assertTrue(payload["success"])
                self.assertEqual(expected, payload["abstention_reason"])

    def test_watch_tool_rejects_a_wildcard_scope(self) -> None:
        provider = self.provider()
        payload = json.loads(
            provider.handle_tool_call("cortex_watch", {"scope": "*"})
        )
        self.assertFalse(payload["success"])
        self.assertEqual("invalid_request", payload["code"])
        self.assertEqual([], self.state.ops("/v1/watch"))

    def test_checkpoint_follows_an_explicit_pin(self) -> None:
        os.environ["CORTEX_SCOPE"] = "scope:repo-auth"
        (self.home / "cortex.json").write_text(
            json.dumps({"url": self.url, "scope": "scope:repo-auth"}), encoding="utf-8"
        )
        provider = self.provider()
        self.assertTrue(provider.on_pre_compress(CHECKPOINT_MESSAGES))
        body = self.state.ops("/v1/record")[0]["body"]
        self.assertEqual("scope:repo-auth", body["scope"])

    def test_system_prompt_teaches_multi_scope_recall(self) -> None:
        block = self.provider().system_prompt_block()
        self.assertIn("authorized to read", block)
        self.assertIn("scope_id", block)
        self.assertIn("scope_ids", block)
        self.assertIn("single-scope", block)

    def test_recall_status_reports_the_pin(self) -> None:
        provider = self.provider()
        self.assertTrue(provider.recall_status()["scope_pinned"])
        self._unpin()
        provider = self.provider()
        self.assertFalse(provider.recall_status()["scope_pinned"])


def _closed_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])
    finally:
        sock.close()


class TestCliFallbackParity(unittest.TestCase):
    """CLI fallback preserves scope/timeout semantics (fake Python CLI)."""

    def setUp(self) -> None:
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.log = Path(self.tmp.name) / "cli-log.json"
        self.sleep_flag = Path(self.tmp.name) / "sleep"
        self.script = Path(self.tmp.name) / "fake-cortex"
        self.script.write_text(
            f"#!{sys.executable}\n"
            "import json, os, sys, time\n"
            "stdin_text = sys.stdin.read()\n"
            f"log_path = {str(self.log)!r}\n"
            f"sleep_flag = {str(self.sleep_flag)!r}\n"
            "entry = {\n"
            "    'argv': sys.argv[1:],\n"
            "    'stdin': stdin_text,\n"
            "    'env': {\n"
            "        k: os.environ.get(k)\n"
            "        for k in ('CORTEX_SCOPE', 'CORTEX_URL', 'CORTEX_ALLOW_CLI')\n"
            "    },\n"
            "}\n"
            "with open(log_path, 'w', encoding='utf-8') as fh:\n"
            "    json.dump(entry, fh)\n"
            "if os.path.exists(sleep_flag):\n"
            "    time.sleep(5)\n"
            "print(json.dumps({\n"
            "    'status': 'ok',\n"
            "    'items': [],\n"
            "    'deltas': [],\n"
            "    'next_seq': 7,\n"
            "}))\n",
            encoding="utf-8",
        )
        self.script.chmod(0o755)
        self.url = f"http://127.0.0.1:{_closed_port()}"

    def _client(
        self, *, timeout_s: float = 2.0, timeout_explicit: bool = True
    ) -> "CortexClient":
        return CortexClient(
            CortexConfig(
                url=self.url,
                scope="private",
                timeout_s=timeout_s,
                timeout_explicit=timeout_explicit,
                cli=str(self.script),
                allow_cli_fallback=True,
            )
        )

    def _logged(self) -> dict:
        return json.loads(self.log.read_text(encoding="utf-8"))

    def test_watch_cli_fallback_forwards_scope_and_since_seq(self) -> None:
        result = self._client().watch(scope="scope:team", since_seq=5)
        self.assertEqual("ok", result["status"])
        entry = self._logged()
        self.assertEqual(
            ["watch", "--json", "--scope", "scope:team", "--since-seq", "5"],
            entry["argv"],
        )
        body = json.loads(entry["stdin"])
        self.assertEqual("scope:team", body["scope"])
        self.assertEqual(5, body["since_seq"])
        self.assertEqual("scope:team", entry["env"]["CORTEX_SCOPE"])

    def test_recall_cli_fallback_forwards_scope_subset_without_widening(self) -> None:
        self._client().recall("x", scope_ids=["scope:a", "scope:b"])
        entry = self._logged()
        argv = entry["argv"]
        self.assertEqual(
            ["recall", "--json", "--scopes", "scope:a,scope:b"], argv
        )
        self.assertNotIn("--all-scopes", argv)
        self.assertFalse(any("*" in part for part in argv))
        body = json.loads(entry["stdin"])
        self.assertEqual(["scope:a", "scope:b"], body["scopeIds"])
        self.assertNotIn("scope", body)
        self.assertIsNone(entry["env"]["CORTEX_SCOPE"])

    def test_explicit_timeout_bounds_cli_fallback_without_headroom(self) -> None:
        self.sleep_flag.write_text("sleep", encoding="utf-8")
        client = self._client(timeout_s=0.5, timeout_explicit=True)
        started = time.monotonic()
        with self.assertRaises(CortexError) as caught:
            client.record("slow durable note")
        elapsed = time.monotonic() - started
        self.assertEqual("cli_failed", caught.exception.code)
        self.assertEqual("cli", caught.exception.transport)
        # The CLI timeout is the explicit 0.5 s budget, not 0.5 + 30 s.
        self.assertLess(elapsed, 4.0)


class TestCliMultiScope(ProviderTestBase):
    """``hermes cortex recall`` scope selection against the loopback API."""

    def _argv(self, *parts: str) -> list:
        return ["cortex", "--hermes-home", str(self.home), *parts]

    def _body(self) -> dict:
        return self.state.ops("/v1/recall")[0]["body"]

    def _unpin(self) -> None:
        """Remove the profile's scope pin: the multi-scope default state."""
        os.environ.pop("CORTEX_SCOPE", None)
        (self.home / "cortex.json").write_text(
            json.dumps({"url": self.url}), encoding="utf-8"
        )

    def test_unpinned_default_searches_all_authorized_scopes(self) -> None:
        self._unpin()
        code, out = _run_cli(self._argv("recall", "release train", "--json"))
        payload = json.loads(out)
        self.assertEqual(0, code)
        self.assertEqual("*", payload["scope"])
        body = self._body()
        # No explicit CLI selection: the client sends no scope at all, so the
        # server searches every authorized scope.
        self.assertNotIn("scope", body)
        self.assertNotIn("scopeIds", body)

        human_code, human_out = _run_cli(self._argv("recall", "release train"))
        self.assertEqual(0, human_code)
        self.assertIn("scope=*", human_out)

    def test_pinned_default_respects_the_scope_pin(self) -> None:
        # Base fixture pins scope=private (env + sidecar): the CLI default must
        # not override an operator's deliberate pin.
        code, out = _run_cli(self._argv("recall", "release train", "--json"))
        payload = json.loads(out)
        self.assertEqual(0, code)
        self.assertEqual("private", payload["scope"])
        body = self._body()
        self.assertEqual("private", body["scope"])
        self.assertNotIn("scopeIds", body)

        human_code, human_out = _run_cli(self._argv("recall", "release train"))
        self.assertEqual(0, human_code)
        self.assertIn("scope=private", human_out)
        self.assertNotIn("scope=*", human_out)

    def test_all_scopes_flag_overrides_a_pinned_profile(self) -> None:
        code, out = _run_cli(
            self._argv("recall", "release train", "--all-scopes", "--json")
        )
        payload = json.loads(out)
        self.assertEqual(0, code)
        self.assertEqual("*", payload["scope"])
        body = self._body()
        self.assertEqual("*", body["scopeIds"])
        self.assertNotIn("scope", body)

    def test_scope_flag_narrows_to_one_scope(self) -> None:
        code, out = _run_cli(
            self._argv("recall", "release train", "--scope", "scope:repo-auth", "--json")
        )
        payload = json.loads(out)
        self.assertEqual(0, code)
        self.assertEqual("scope:repo-auth", payload["scope"])
        body = self._body()
        self.assertEqual("scope:repo-auth", body["scope"])
        self.assertNotIn("scopeIds", body)

    def test_scopes_flag_forwards_a_subset(self) -> None:
        code, out = _run_cli(
            self._argv("recall", "release train", "--scopes", "scope:a,scope:b", "--json")
        )
        payload = json.loads(out)
        self.assertEqual(0, code)
        self.assertEqual("scope:a,scope:b", payload["scope"])
        body = self._body()
        self.assertEqual(["scope:a", "scope:b"], body["scopeIds"])
        self.assertNotIn("scope", body)

    def test_empty_scopes_flag_fails_closed(self) -> None:
        code, out = _run_cli(self._argv("recall", "release train", "--scopes", "", "--json"))
        payload = json.loads(out)
        self.assertEqual(1, code)
        self.assertFalse(payload["success"])
        self.assertEqual("invalid_request", payload["code"])
        self.assertEqual([], self.state.ops("/v1/recall"))

    def test_scope_and_scopes_are_mutually_exclusive(self) -> None:
        with contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit):
                _run_cli(
                    self._argv(
                        "recall", "release train", "--scope", "scope:a",
                        "--scopes", "scope:b,scope:c",
                    )
                )
        self.assertEqual([], self.state.ops("/v1/recall"))

    def test_sync_record_remains_single_scope(self) -> None:
        code, out = _run_cli(self._argv("sync", "Deploys are Tuesdays.", "--json"))
        payload = json.loads(out)
        self.assertEqual(0, code)
        self.assertEqual("record", payload["mode"])
        body = self.state.ops("/v1/record")[0]["body"]
        self.assertEqual("private", body["scope"])
        self.assertNotIn("scopeIds", body)

    def test_status_reports_the_scope_pin(self) -> None:
        code, out = _run_cli(self._argv("status", "--json"))
        payload = json.loads(out)
        self.assertEqual(0, code)
        self.assertEqual("private", payload["scope"])
        self.assertTrue(payload["scope_pinned"])


if __name__ == "__main__":  # pragma: no cover - manual invocation
    unittest.main()
