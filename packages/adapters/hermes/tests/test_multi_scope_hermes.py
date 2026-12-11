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
import unittest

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
        client.assert_belief("claim")
        self.assertEqual("private", seen[-1]["body"]["scope"])
        client.forget(evidence_id="ev_1", reason="retracted")
        self.assertEqual("private", seen[-1]["body"]["scope"])
        client.watch()
        self.assertIn("scope=private", seen[-1]["path"])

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
        self.assertEqual("private", forget_body["scope"])
        watch_path = self.state.ops("/v1/watch")[0]["path"]
        self.assertIn("scope=private", watch_path)
        self.assertNotIn("scopeIds", watch_path)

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
