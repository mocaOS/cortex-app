"""Cortex v2.1.3 Hermes hardening suite: red-proofs and positive controls.

Covers the security, erasure, checkpoint-ledger, config/secret and CLI-parity
fixes in the v2.1.3 provider. Stdlib ``unittest`` only, zero third-party
dependencies and no public network: loopback HTTP via the shared mock server in
``test_hermes_provider``.
"""

from __future__ import annotations

import dataclasses
import importlib
import json
import os
import stat
import sys
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

PLUGIN_DIR = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PLUGIN_DIR.parent))
plugin = importlib.import_module(PLUGIN_DIR.name)
client_module = importlib.import_module(f"{PLUGIN_DIR.name}.client")
config_schema = importlib.import_module(f"{PLUGIN_DIR.name}.config_schema")
cli = importlib.import_module(f"{PLUGIN_DIR.name}.cli")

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

CortexClient = client_module.CortexClient
CortexConfig = client_module.CortexConfig
CortexError = client_module.CortexError


class TestErasureHardening(ProviderTestBase):
    """P0-1: erasure survives on_pre_compress and the erasure detector is tight."""

    def _forget(self, provider, **args):
        payload = json.loads(provider.handle_tool_call("cortex_forget", args))
        self.assertTrue(payload["success"], payload)
        return payload

    def test_forget_value_erased_from_checkpoint_and_transcript(self) -> None:
        provider = self.provider()
        self._forget(
            provider,
            value="ORION-7",
            reason="user asked to forget the launch code",
        )
        provider.sync_turn(
            "What is the launch code ORION-7?",
            "The launch code is ORION-7.",
            session_id="sess-1",
        )
        time.sleep(0.2)
        self.assertEqual(0, len(self.state.ops("/v1/record")))

        transcript_messages = [
            {"role": "user", "content": "The launch code is ORION-7."},
            {
                "role": "assistant",
                "content": (
                    "cortex_forget(value='ORION-7', crypto_shred=True) "
                    "tombstone_id: ts_0001 crypto_shredded: true"
                ),
            },
            {"role": "user", "content": "Standup is on Tuesday at ten."},
        ]
        provider.on_session_end(transcript_messages)

        checkpoint_messages = [
            {"role": "user", "content": "The launch code is ORION-7."},
            {
                "role": "assistant",
                "content": (
                    "cortex_forget(value='ORION-7') tombstone_id: ts_0001 "
                    "crypto_shredded: true"
                ),
            },
            {"role": "user", "content": "Standup is on Tuesday at ten."},
        ]
        result = provider.on_pre_compress(checkpoint_messages, require_checkpoint=True)
        self.assertIn("ckpt_", result)

        # Restart provider (fresh erasure state, same HERMES_HOME) and archive
        # another transcript containing an MCP-driven forget row.
        restarted = self.provider()
        restarted_result = restarted.on_pre_compress(
            [
                {
                    "role": "assistant",
                    "content": (
                        "cortex_forget(evidence_id='ev_0003', crypto_shred=True) "
                        "tombstone_id: ts_0004"
                    ),
                },
                {"role": "user", "content": "Standup is on Tuesday at ten."},
            ],
            require_checkpoint=True,
        )
        self.assertIn("ckpt_", restarted_result)

        records = self.state.ops("/v1/record")
        source_classes = [record["body"]["source_class"] for record in records]
        self.assertIn("hermes_transcript", source_classes)
        self.assertIn("hermes_checkpoint", source_classes)
        self.assertGreaterEqual(len(records), 3)
        for record in records:
            body = record["body"]
            self.assertNotIn("ORION-7", body["content"])
            self.assertNotIn("cortex_forget", body["content"])
            if body["source_class"] in {"hermes_transcript", "hermes_checkpoint"}:
                self.assertIn("Standup is on Tuesday at ten.", body["content"])

    def test_crypto_shred_camel_case_turn_is_not_skipped(self) -> None:
        # Positive control: camelCase metadata is not an erasure report.
        provider = self.provider()
        provider.sync_turn(
            "Retention metadata uses cryptoShred: true for old blobs.",
            "Noted: cryptoShred: true is set.",
            session_id="sess-1",
        )
        self.assertTrue(_wait_for(lambda: len(self.state.ops("/v1/record")) == 1))
        body = self.state.ops("/v1/record")[0]["body"]
        self.assertEqual("hermes_turn", body["source_class"])
        self.assertIn("cryptoShred: true", body["content"])

    def test_conversational_forget_with_unrelated_ev_id_is_not_skipped(self) -> None:
        # Positive control: "forget one of the two values? ev_1234" is a
        # question, not an erasure action on ev_1234.
        provider = self.provider()
        provider.sync_turn(
            "Should we keep both or forget one of the two values? ev_1234",
            "Let's keep both values.",
            session_id="sess-1",
        )
        self.assertTrue(_wait_for(lambda: len(self.state.ops("/v1/record")) == 1))
        body = self.state.ops("/v1/record")[0]["body"]
        self.assertEqual("hermes_turn", body["source_class"])
        self.assertIn("ev_1234", body["content"])


class TestCheckpointLedgerScoping(ProviderTestBase):
    """P0-2: checkpoint ledger entries are scoped by target."""

    MESSAGES = [
        {"role": "user", "content": "We ship the provider on Tuesday."},
        {"role": "assistant", "content": "Recorded: Tuesday release."},
    ]

    def test_two_scopes_both_write_and_same_target_reuses_cache(self) -> None:
        provider_private = self.provider()
        first = provider_private.on_pre_compress(self.MESSAGES, require_checkpoint=True)
        # A second provider in the same HERMES_HOME targeting another scope
        # must neither reuse the private-scope cache nor overwrite its entry.
        with mock.patch.dict(os.environ, {"CORTEX_SCOPE": "team"}):
            provider_team = self.provider()
        second = provider_team.on_pre_compress(self.MESSAGES, require_checkpoint=True)
        self.assertIn("ev_", first)
        self.assertIn("ev_", second)
        self.assertNotEqual(first, second)
        self.assertEqual(2, len(self.state.ops("/v1/record")))
        scopes = [record["body"]["scope"] for record in self.state.ops("/v1/record")]
        self.assertEqual(["private", "team"], scopes)

        ledger_path = self.home / "cortex" / "checkpoints.json"
        ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        entries = ledger["entries"]
        self.assertEqual(2, len(entries))
        self.assertEqual({"private", "team"}, {entry["scope"] for entry in entries.values()})

        # Same target + same transcript reuses the durable ledger cache.
        again = provider_private.on_pre_compress(self.MESSAGES, require_checkpoint=True)
        self.assertEqual(first, again)
        self.assertEqual(2, len(self.state.ops("/v1/record")))


class TestFailClosedEvidenceId(ProviderTestBase):
    """P1-1: fail closed when /v1/record returns no evidence id."""

    MESSAGES = [{"role": "user", "content": "We ship the provider on Tuesday."}]

    def test_missing_evidence_id_blocks_and_best_effort_returns_empty(self) -> None:
        provider = self.provider()
        self.state.record_response = {}
        with self.assertRaises(RuntimeError) as caught:
            provider.on_pre_compress(self.MESSAGES, require_checkpoint=True)
        self.assertIn("BLOCKED_MISSING_PREREQUISITE", str(caught.exception))
        ledger_path = self.home / "cortex" / "checkpoints.json"
        self.assertFalse(ledger_path.exists())

        result = provider.on_pre_compress(self.MESSAGES)
        self.assertEqual("", result)
        self.assertNotIn("pending-id", result)
        self.assertNotIn("durable: cortex v2", result)
        self.assertFalse(ledger_path.exists())

    def test_present_evidence_id_succeeds_and_caches(self) -> None:
        provider = self.provider()
        self.state.record_response = {"evidenceId": "ev_ok123"}
        result = provider.on_pre_compress(self.MESSAGES, require_checkpoint=True)
        self.assertIn("ev_ok123", result)
        self.assertIn("durable: cortex v2", result)
        ledger_path = self.home / "cortex" / "checkpoints.json"
        self.assertTrue(ledger_path.exists())
        ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        self.assertEqual(1, len(ledger["entries"]))
        entry = next(iter(ledger["entries"].values()))
        self.assertEqual(["ev_ok123"], entry["evidence_ids"])

        before = len(self.state.ops("/v1/record"))
        cached = provider.on_pre_compress(self.MESSAGES, require_checkpoint=True)
        self.assertEqual(result, cached)
        self.assertEqual(before, len(self.state.ops("/v1/record")))

    def test_blank_cached_checkpoint_ids_do_not_short_circuit_durable_write(self) -> None:
        provider = self.provider()
        rows = plugin._evidence_rows(self.MESSAGES)
        digest = plugin._rows_digest(rows)
        checkpoint_id = f"ckpt_{digest[:32]}"
        target_fp, _, _ = provider._checkpoint_target(provider._bind_client())
        ledger_path = self.home / "cortex" / "checkpoints.json"
        ledger_path.parent.mkdir(parents=True, exist_ok=True)
        ledger_path.write_text(
            json.dumps(
                {
                    "version": 1,
                    "entries": {
                        f"{target_fp}:{checkpoint_id}": {
                            "evidence_ids": ["", "   "],
                            "url": self.url,
                            "scope": "private",
                            "digest": digest,
                        }
                    },
                }
            ),
            encoding="utf-8",
        )
        provider._checkpoints_loaded = False
        line = provider.on_pre_compress(self.MESSAGES, require_checkpoint=True)
        self.assertIn("ev_", line)
        self.assertNotIn("pending-id", line)
        self.assertEqual(1, len(self.state.ops("/v1/record")))


class TestIntegrityIdempotencyAuthor(ProviderTestBase):
    """P0-3: integrity marking, namespaced idempotency, retry and turn_author."""

    def test_all_archive_paths_send_agent_derived_integrity(self) -> None:
        provider = self.provider()
        provider.sync_turn("user turn", "assistant reply", session_id="sess-1")
        self.assertTrue(_wait_for(lambda: len(self.state.ops("/v1/record")) == 1))
        provider.on_session_end([{"role": "user", "content": "Session decision: Tuesday."}])
        provider.on_pre_compress(
            [{"role": "user", "content": "Checkpoint decision: Wednesday."}],
            require_checkpoint=True,
        )
        records = self.state.ops("/v1/record")
        self.assertEqual(3, len(records))
        self.assertEqual(
            ["hermes_turn", "hermes_transcript", "hermes_checkpoint"],
            [record["body"]["source_class"] for record in records],
        )
        for record in records:
            self.assertEqual("agent_derived", record["body"].get("integrity"))

    def test_session_end_and_pre_compress_idempotency_keys_differ(self) -> None:
        messages = [
            {"role": "user", "content": "Identical transcript."},
            {"role": "assistant", "content": "Identical reply."},
        ]
        provider = self.provider()
        provider.on_session_end(messages)
        provider.on_pre_compress(messages, require_checkpoint=True)
        records = self.state.ops("/v1/record")
        self.assertEqual(2, len(records))
        keys = [record["body"]["idempotency_key"] for record in records]
        self.assertRegex(keys[0], r"^[0-9a-f]{64}$")
        self.assertRegex(keys[1], r"^[0-9a-f]{64}$")
        self.assertNotEqual(keys[0], keys[1])

    def test_failed_sync_turn_can_retry_the_same_turn(self) -> None:
        provider = self.provider()
        self.state.fail = True
        provider.sync_turn("retry the decided turn", "ship on Tuesday", session_id="sess-1")
        self.assertTrue(_wait_for(lambda: len(self.state.ops("/v1/record")) == 1))
        self.assertTrue(_wait_for(lambda: not provider._turns_seen))

        self.state.fail = False
        provider.sync_turn("retry the decided turn", "ship on Tuesday", session_id="sess-1")
        self.assertTrue(_wait_for(lambda: len(self.state.ops("/v1/record")) == 2))
        records = self.state.ops("/v1/record")
        self.assertEqual("hermes_turn", records[1]["body"]["source_class"])
        self.assertIn("retry the decided turn", records[1]["body"]["content"])

    def test_sync_turn_captures_turn_author_id(self) -> None:
        provider = self.provider()
        provider.sync_turn(
            "what did Alice decide?",
            "We ship on Tuesday.",
            session_id="sess-1",
            turn_author={"id": "u_42", "name": "Alice", "is_bot": False},
        )
        self.assertTrue(_wait_for(lambda: len(self.state.ops("/v1/record")) == 1))
        body = self.state.ops("/v1/record")[0]["body"]
        self.assertEqual("u_42", body["metadata"]["turn_author"])


class TestRecallStatusCompatibility(ProviderTestBase):
    """P0-4: recall_status is dual-access (v1.0.7 properties + dict access)."""

    def test_recall_status_supports_attributes_and_dict_access(self) -> None:
        provider = self.provider()
        provider.prefetch("when do releases train leave?")
        status = provider.recall_status()
        self.assertIsInstance(status, plugin.CortexRecallStatus)
        self.assertEqual("cortex", status.provider_label)
        self.assertEqual(2, status.count)
        self.assertEqual(status["indicator"], status.glyph)
        self.assertEqual("cortex", status["provider"])
        self.assertEqual(status["last_item_count"], status.count)
        roundtrip = json.loads(json.dumps(status))
        self.assertEqual(status["provider"], roundtrip["provider"])
        self.assertEqual(status["state"], roundtrip["state"])


class TestConfigSchemaCompatibility(unittest.TestCase):
    """P0-4: config_schema is a dataclass record yet still iterates as panel."""

    def test_config_schema_is_dataclass_and_iterates_panel_dicts(self) -> None:
        schema = config_schema.CONFIG_SCHEMA
        self.assertTrue(dataclasses.is_dataclass(schema))
        self.assertEqual("provider", schema.storage)
        self.assertEqual("cortex", schema.name)
        self.assertEqual(10, len(schema.fields))
        panel = list(schema)
        self.assertEqual(10, len(panel))
        self.assertEqual(10, len(schema))
        self.assertTrue(all(isinstance(field, dict) for field in panel))
        provider_panel = plugin.CortexMemoryProvider().get_config_schema()
        self.assertEqual(
            [field["key"] for field in provider_panel],
            [field["key"] for field in panel],
        )
        self.assertEqual(provider_panel, panel)


class TestConfigSaveHardening(unittest.TestCase):
    """P0-4: save_config parity, secret stripping, timeout validation, 0600."""

    def setUp(self) -> None:
        self.tmp = TemporaryDirectory()
        self.home_a = Path(self.tmp.name) / "a"
        self.home_b = Path(self.tmp.name) / "b"
        self.home_a.mkdir(parents=True)
        self.home_b.mkdir(parents=True)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _seed(self, home: Path) -> None:
        (home / "cortex.json").write_text(
            json.dumps(
                {
                    "api_key": "old-secret",
                    "unknown_old": "stale",
                    "scope": "private",
                }
            ),
            encoding="utf-8",
        )

    def test_provider_and_schema_save_identical_clean_file(self) -> None:
        self._seed(self.home_a)
        self._seed(self.home_b)
        values = {
            "url": "http://127.0.0.1:9999",
            "scope": "team",
            "timeout_s": 7,
            "api_key": "cortex_rw_SECRET_A",
            "password": "pw_SECRET_B",
            "token": "tok_SECRET_C",
            "secret": "sec_SECRET_D",
            "authorization": "Bearer SECRET_E",
            "bearer": "SECRET_F",
            "unknown": "unknown_SECRET_G",
        }
        provider = plugin.CortexMemoryProvider()
        provider.save_config(dict(values), str(self.home_a))
        config_schema.save_config(dict(values), str(self.home_b))

        raw_a = (self.home_a / "cortex.json").read_text(encoding="utf-8")
        raw_b = (self.home_b / "cortex.json").read_text(encoding="utf-8")
        self.assertEqual(raw_a, raw_b)
        data = json.loads(raw_a)
        self.assertEqual("http://127.0.0.1:9999", data["url"])
        self.assertEqual("team", data["scope"])
        self.assertEqual(7, data["timeout_s"])
        for key in (
            "api_key",
            "password",
            "token",
            "secret",
            "authorization",
            "bearer",
            "unknown",
            "unknown_old",
        ):
            self.assertNotIn(key, data)
        for leaked in (
            "cortex_rw_SECRET_A",
            "pw_SECRET_B",
            "tok_SECRET_C",
            "sec_SECRET_D",
            "SECRET_E",
            "SECRET_F",
            "unknown_SECRET_G",
            "old-secret",
            "stale",
        ):
            self.assertNotIn(leaked, raw_a)
        for home in (self.home_a, self.home_b):
            mode = stat.S_IMODE((home / "cortex.json").stat().st_mode)
            self.assertEqual(0o600, mode)
        self.assertEqual(data, config_schema.load_config(str(self.home_a)))

    def test_invalid_timeout_is_rejected_by_both_savers(self) -> None:
        provider = plugin.CortexMemoryProvider()
        for bad in (0, "abc", 121):
            with self.assertRaises(ValueError):
                provider.save_config({"timeout_s": bad}, str(self.home_a))
            with self.assertRaises(ValueError):
                config_schema.save_config({"timeout_s": bad}, str(self.home_b))
        self.assertFalse((self.home_a / "cortex.json").exists())
        self.assertFalse((self.home_b / "cortex.json").exists())

    def test_provider_read_write_config_fields_round_trip(self) -> None:
        provider = plugin.CortexMemoryProvider()
        values = {
            "url": "http://127.0.0.1:9123",
            "scope": "team",
            "cli": "/usr/local/bin/cortex",
            "timeout_s": "9",
            "read_only": "true",
            "sync_turns": "false",
            "api_key": "cortex_rw_SECRET",
            "unknown": "x",
        }
        provider.write_config_fields(values, str(self.home_a))
        payload = provider.read_config_fields(str(self.home_a))
        self.assertIn("values", payload)
        self.assertEqual({}, payload["placeholders"])
        loaded = payload["values"]
        self.assertEqual("http://127.0.0.1:9123", loaded["url"])
        self.assertEqual("team", loaded["scope"])
        self.assertEqual("/usr/local/bin/cortex", loaded["cli"])
        self.assertEqual(9, loaded["timeout_s"])
        self.assertIs(True, loaded["read_only"])
        self.assertIs(False, loaded["sync_turns"])
        self.assertNotIn("api_key", loaded)
        self.assertNotIn("unknown", loaded)
        raw = (self.home_a / "cortex.json").read_text(encoding="utf-8")
        self.assertNotIn("cortex_rw_SECRET", raw)
        mode = stat.S_IMODE((self.home_a / "cortex.json").stat().st_mode)
        self.assertEqual(0o600, mode)

        # Hermes v1.0.7 write_config_fields contract: None clears a stored key.
        provider.write_config_fields({"cli": None}, str(self.home_a))
        after_clear = provider.read_config_fields(str(self.home_a))["values"]
        self.assertNotIn("cli", after_clear)
        self.assertEqual("team", after_clear["scope"])

        # Also round-trips through the initialized provider home (no explicit arg).
        other = plugin.CortexMemoryProvider()
        other.initialize("sess-rt", hermes_home=str(self.home_b))
        other.write_config_fields({"url": "http://127.0.0.1:9555", "scope": "org"})
        roundtripped = other.read_config_fields()["values"]
        self.assertEqual("http://127.0.0.1:9555", roundtripped["url"])
        self.assertEqual("org", roundtripped["scope"])

    def test_mcp_value_erasure_marker_redacts_value_on_fresh_provider(self) -> None:
        fresh = plugin.CortexMemoryProvider()
        rows = [
            ("user", "The launch code is ORION-7 and deploys stay Tuesday."),
            (
                "assistant",
                "cortex_forget(value='ORION-7') tombstone_id: ts_0001 crypto_shredded: true",
            ),
        ]
        cleaned = fresh._erasable_rows(rows)
        self.assertEqual(1, len(cleaned))
        self.assertNotIn("ORION-7", cleaned[0][1])
        self.assertIn("[forgotten]", cleaned[0][1])
        self.assertIn("deploys stay Tuesday", cleaned[0][1])

    def test_cli_failure_redacts_secrets_in_generic_exceptions(self) -> None:
        secret = "cortex_rw_SUPERSECRET_CLI_99"
        exc = RuntimeError(f"boom calling http://user:pass@127.0.0.1:8787/?token=TOK with {secret}")
        failure = cli._failure(exc)
        self.assertNotIn(secret, failure["error"])
        self.assertNotIn("user:pass", failure["error"])
        self.assertIn("[REDACTED]", failure["error"])


class TestSecretScopeHardening(unittest.TestCase):
    """P0-4: _secret re-raises UnscopedSecretError and never falls back."""

    def test_unscoped_secret_error_is_reraised_and_env_is_not_used(self) -> None:
        class UnscopedSecretError(RuntimeError):
            code = "unscoped_secret"

        provider = plugin.CortexMemoryProvider()
        fake = mock.Mock(side_effect=UnscopedSecretError("unscoped"))
        with mock.patch.object(plugin, "_hermes_get_secret", fake):
            with mock.patch.dict(
                os.environ, {"CORTEX_API_KEY": "cortex_rw_ENV_FALLBACK"}
            ):
                with self.assertRaises(UnscopedSecretError):
                    provider._secret("CORTEX_API_KEY")
        self.assertEqual(1, fake.call_count)

    def test_generic_secret_failure_never_falls_back_to_env(self) -> None:
        provider = plugin.CortexMemoryProvider()
        fake = mock.Mock(side_effect=RuntimeError("boom"))
        with mock.patch.object(plugin, "_hermes_get_secret", fake):
            with mock.patch.dict(
                os.environ, {"CORTEX_API_KEY": "cortex_rw_ENV_FALLBACK"}
            ):
                self.assertEqual("", provider._secret("CORTEX_API_KEY"))


class TestContestedAlternativesAndRedaction(ProviderTestBase):
    """P1-5 / P1-7 / P1-8 / P2-4 hardening checks."""

    def _contested_item(self) -> dict:
        return {
            "type": "belief",
            "id": "bf_1",
            "text": "Claim A",
            "standing": "accepted",
            "scopeId": "scope:alpha",
            "sourceUri": "https://docs.example/claims.pdf",
            "locator": {
                "kind": "page",
                "sourceUri": "https://docs.example/claims.pdf",
                "page": 3,
                "section": "Rollout",
            },
            "citations": [
                {"evidenceId": "ev_1", "sourceUri": "https://docs.example/claims.pdf"}
            ],
            "contestedAlternatives": [
                {"beliefId": "bf_2", "content": "Claim B", "standing": "proposed"}
            ],
        }

    def test_contested_alternatives_render_in_prefetch_tool_and_cli(self) -> None:
        self.state.recall_response = {"status": "ok", "items": [self._contested_item()]}
        provider = self.provider()
        query = "what is the contested claim?"
        fenced = provider.prefetch(query)
        self.assertIn("contested alternative", fenced)
        self.assertIn("Claim B", fenced)
        self.assertIn("bf_2", fenced)
        self.assertIn("standing=proposed", fenced)
        self.assertIn("scope=scope:alpha", fenced)
        self.assertIn("source: https://docs.example/claims.pdf", fenced)

        tool = json.loads(provider.handle_tool_call("cortex_recall", {"query": query}))
        self.assertTrue(tool["success"])
        self.assertIn("contested alternative", tool["fenced"])
        self.assertIn("Claim B", tool["fenced"])
        self.assertIn("bf_2", tool["fenced"])
        self.assertIn("standing=proposed", tool["fenced"])

        code, out = _run_cli(self._argv("recall", query))
        self.assertEqual(0, code)
        self.assertIn("contested alternative", out)
        self.assertIn("Claim B", out)
        self.assertIn("bf_2", out)
        self.assertIn("scope=scope:alpha", out)
        self.assertIn("source: https://docs.example/claims.pdf", out)

    def _argv(self, *parts: str) -> list:
        return ["cortex", "--hermes-home", str(self.home), *parts]

    def test_cortex_config_repr_hides_api_key(self) -> None:
        config = CortexConfig(url="http://127.0.0.1:8787", api_key="cortex_rw_SECRET123")
        rendered = repr(config)
        self.assertNotIn("cortex_rw_SECRET123", rendered)
        self.assertNotIn("SECRET123", rendered)
        self.assertIn("CortexConfig", rendered)

    def test_sanitize_url_strips_credentials_and_secret_query(self) -> None:
        raw = "http://user:pass@127.0.0.1:8787/?token=SECRET"
        sanitized = client_module.sanitize_url(raw)
        self.assertNotIn("user:pass", sanitized)
        self.assertNotIn("pass@", sanitized)
        self.assertNotIn("SECRET", sanitized)
        self.assertIn("127.0.0.1:8787", sanitized)
        self.assertIn("token=[REDACTED]", sanitized)
        self.assertEqual(sanitized, cli._sanitize_url(raw))

    def test_recall_status_and_cli_never_leak_secrets(self) -> None:
        api_key = "cortex_rw_SECRET123"
        port = self.server.server_address[1]
        decorated = f"http://user:pass@127.0.0.1:{port}/?token=TOPSECRET"
        self.state.fail = True
        self.state.error_message = f"rejected api key {api_key}"
        with mock.patch.dict(
            os.environ,
            {"CORTEX_API_KEY": api_key, "CORTEX_URL": decorated},
        ):
            provider = self.provider()
            self.assertEqual("", provider.prefetch("when do releases train leave?"))
            status_text = json.dumps(provider.recall_status())
            for leaked in (api_key, "user:pass", "TOPSECRET", "SECRET"):
                self.assertNotIn(leaked, status_text)

            code, status_out = _run_cli(self._argv("status", "--json"))
            self.assertEqual(0, code)
            status_payload = json.loads(status_out)
            self.assertIn("token=[REDACTED]", status_payload["url"])
            for leaked in (api_key, "user:pass", "TOPSECRET", "SECRET"):
                self.assertNotIn(leaked, status_out)

            verify_code, verify_out = _run_cli(self._argv("verify", "--json"))
            self.assertEqual(1, verify_code)
            verify_payload = json.loads(verify_out)
            self.assertFalse(verify_payload["ok"])
            for leaked in (api_key, "user:pass", "TOPSECRET", "SECRET"):
                self.assertNotIn(leaked, verify_out)

    def test_safe_model_value_drops_keys_and_host_ports(self) -> None:
        safe = client_module._safe_model_value
        for dropped in (
            "cortex_ro_abc",
            "sk-1234",
            "localhost:11434",
            "10.0.0.5:8000",
        ):
            self.assertIsNone(safe(dropped), dropped)
        self.assertEqual(
            "Qwen/Qwen3-VL-Embedding-2B", safe("Qwen/Qwen3-VL-Embedding-2B")
        )
        self.assertEqual("vision:local", safe("vision:local"))

    def test_is_loopback_url_rejects_lookalikes(self) -> None:
        for url in (
            "http://127.0.0.1:8787",
            "http://localhost:8787",
            "http://[::1]:8787",
        ):
            self.assertTrue(client_module.is_loopback_url(url), url)
            self.assertTrue(plugin.is_loopback_url(url), url)
        self.assertFalse(client_module.is_loopback_url("http://127.evil.com:8787"))
        self.assertFalse(plugin.is_loopback_url("http://127.evil.com:8787"))

    def test_available_false_for_invalid_or_remote_url_with_cli_on_path(self) -> None:
        with TemporaryDirectory() as tmp:
            fake = Path(tmp) / "cortex"
            fake.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
            fake.chmod(0o755)
            env = {
                "PATH": str(tmp) + os.pathsep + os.environ.get("PATH", ""),
                "CORTEX_URL": "not a url",
                "CORTEX_CLI": "",
            }
            with mock.patch.dict(os.environ, env):
                os.environ.pop("CORTEX_ALLOW_CLI", None)
                client = CortexClient.from_env(str(self.home))
                self.assertTrue(client.config.cli)
                self.assertFalse(client.available())
                provider = plugin.CortexMemoryProvider()
                provider.initialize("sess-invalid", hermes_home=str(self.home))
                self.assertFalse(provider.is_available())

                # A remote URL with a non-http scheme is unusable and the
                # loopback-only CLI fallback is denied while ALLOW_CLI is unset.
                os.environ["CORTEX_URL"] = "ftp://hub.example.com"
                remote_client = CortexClient.from_env(str(self.home))
                self.assertTrue(remote_client.config.cli)
                self.assertFalse(remote_client.config.cli_fallback_permitted())
                self.assertFalse(remote_client.config.allow_cli_forced)
                self.assertFalse(remote_client.available())
                remote_provider = plugin.CortexMemoryProvider()
                remote_provider.initialize("sess-remote", hermes_home=str(self.home))
                self.assertFalse(remote_provider.is_available())

                # Even an HTTP remote hub never uses the CLI without opt-in.
                os.environ["CORTEX_URL"] = "https://hub.example.com"
                hub_client = CortexClient.from_env(str(self.home))
                self.assertTrue(hub_client.config.cli)
                self.assertFalse(hub_client.config.cli_fallback_permitted())


class TestCliParity(ProviderTestBase):
    """CLI parity: rendering, flags, validation and status fields."""

    def _argv(self, *parts: str) -> list:
        return ["cortex", "--hermes-home", str(self.home), *parts]

    def test_render_item_and_cmd_recall_render_provenance_and_contested(self) -> None:
        item = {
            "type": "belief",
            "id": "bf_10",
            "text": "Claim A",
            "standing": "accepted",
            "scopeId": "scope:alpha",
            "sourceUri": "https://docs.example/handbook.pdf#p3",
            "locator": {
                "kind": "page",
                "sourceUri": "https://docs.example/handbook.pdf",
                "page": 3,
                "section": "Rollout",
            },
            "citations": [
                {"evidenceId": "ev_9", "sourceUri": "https://docs.example/handbook.pdf"}
            ],
            "contestedAlternatives": [
                {"beliefId": "bf_2", "content": "Claim B", "standing": "proposed"}
            ],
        }
        rendered = "\n".join(cli._render_item(dict(item)))
        self.assertIn("scope=scope:alpha", rendered)
        self.assertIn("source: https://docs.example/handbook.pdf#p3", rendered)
        self.assertIn("location: ", rendered)
        self.assertIn("handbook.pdf", rendered)
        self.assertIn("cites: https://docs.example/handbook.pdf (ev_9)", rendered)
        self.assertNotIn("{'evidenceId'", rendered)
        self.assertNotIn("'evidenceId'", rendered)
        self.assertIn("contested alternative", rendered)
        self.assertIn("Claim B", rendered)
        self.assertIn("belief_id=bf_2", rendered)
        self.assertIn("standing=proposed", rendered)

        self.state.recall_response = {
            "status": "ok",
            "items": [item],
            "scopeFacets": [{"scopeId": "scope:alpha", "count": 1}],
            "abstentionReason": "partial_coverage",
        }
        code, out = _run_cli(self._argv("recall", "claim question", "--json"))
        self.assertEqual(0, code)
        payload = json.loads(out)
        self.assertEqual(
            [{"scopeId": "scope:alpha", "count": 1}], payload["scope_facets"]
        )
        self.assertEqual("partial_coverage", payload["abstention_reason"])

        human_code, human_out = _run_cli(self._argv("recall", "claim question"))
        self.assertEqual(0, human_code)
        self.assertIn("scope=scope:alpha", human_out)
        self.assertIn("source: https://docs.example/handbook.pdf#p3", human_out)
        self.assertIn("location: ", human_out)
        self.assertIn("cites: https://docs.example/handbook.pdf (ev_9)", human_out)
        self.assertNotIn("{'evidenceId'", human_out)
        self.assertIn("contested alternative", human_out)
        self.assertIn("Claim B", human_out)

    def test_status_hermes_home_works_before_and_after_subcommand(self) -> None:
        before_code, before_out = _run_cli(
            ["cortex", "--hermes-home", str(self.home), "status", "--json"]
        )
        after_code, after_out = _run_cli(
            ["cortex", "status", "--hermes-home", str(self.home), "--json"]
        )
        for code, out in ((before_code, before_out), (after_code, after_out)):
            self.assertEqual(0, code)
            payload = json.loads(out)
            self.assertEqual("cortex", payload["provider"])
            self.assertEqual(self.url, payload["url"])
            self.assertEqual("private", payload["scope"])

    def test_recall_rejects_empty_scope_item(self) -> None:
        code, out = _run_cli(self._argv("recall", "q", "--scopes", "a,,b", "--json"))
        payload = json.loads(out)
        self.assertEqual(1, code)
        self.assertFalse(payload["success"])
        self.assertEqual("invalid_request", payload["code"])
        self.assertEqual(0, len(self.state.ops("/v1/recall")))

    def test_sync_rejects_note_with_since_seq(self) -> None:
        code, out = _run_cli(
            self._argv("sync", "note", "--since-seq", "5", "--json")
        )
        payload = json.loads(out)
        self.assertEqual(1, code)
        self.assertFalse(payload["success"])
        self.assertEqual("invalid_request", payload["code"])
        self.assertEqual(0, len(self.state.ops("/v1/record")))
        self.assertEqual(0, len(self.state.ops("/v1/watch")))

    def test_sync_write_scope_is_concrete_under_wildcard_env(self) -> None:
        with mock.patch.dict(os.environ, {"CORTEX_SCOPE": "*"}):
            code, out = _run_cli(self._argv("sync", "Deploys are Tuesdays."))
            json_code, json_out = _run_cli(
                self._argv("sync", "Deploys are Tuesdays.", "--json")
            )
        self.assertEqual(0, code)
        self.assertIn("cortex: recorded evidence in scope private", out)
        self.assertNotIn("scope *", out)
        self.assertNotIn("scope=*", out)
        self.assertEqual(0, json_code)
        payload = json.loads(json_out)
        self.assertEqual("private", payload["scope"])
        records = self.state.ops("/v1/record")
        self.assertEqual(["private", "private"], [r["body"]["scope"] for r in records])

    def test_status_json_includes_read_only_and_sync_turns(self) -> None:
        code, out = _run_cli(self._argv("status", "--json"))
        payload = json.loads(out)
        self.assertEqual(0, code)
        self.assertIn("read_only", payload)
        self.assertIn("sync_turns", payload)
        self.assertIs(False, payload["read_only"])
        self.assertIs(True, payload["sync_turns"])

        (self.home / "cortex.json").write_text(
            json.dumps(
                {
                    "url": self.url,
                    "scope": "private",
                    "read_only": True,
                    "sync_turns": False,
                }
            ),
            encoding="utf-8",
        )
        flagged_code, flagged_out = _run_cli(self._argv("status", "--json"))
        flagged = json.loads(flagged_out)
        self.assertEqual(0, flagged_code)
        self.assertIs(True, flagged["read_only"])
        self.assertIs(False, flagged["sync_turns"])


class TestForgetDryRunFailClosed(ProviderTestBase):
    """P1-2: cortex_forget(dry_run=True) fails closed with zero HTTP calls."""

    def test_dry_run_true_refuses_deletion_with_zero_http_calls(self) -> None:
        provider = self.provider()
        before = len(self.state.requests)
        payload = json.loads(
            provider.handle_tool_call(
                "cortex_forget",
                {
                    "evidence_id": "ev_0001",
                    "reason": "user asked to forget",
                    "dry_run": True,
                },
            )
        )
        self.assertFalse(payload["success"])
        self.assertEqual("unsupported_action", payload["code"])
        self.assertIn("dry_run is not supported", payload["error"])
        self.assertIn("refusing destructive deletion", payload["error"])
        self.assertEqual(before, len(self.state.requests))
        self.assertEqual(0, len(self.state.ops("/v1/forget")))
        self.assertFalse(provider._session_had_forget)

    def test_dry_run_false_or_absent_still_executes_forget(self) -> None:
        provider = self.provider()
        payload = json.loads(
            provider.handle_tool_call(
                "cortex_forget",
                {
                    "evidence_id": "ev_0001",
                    "reason": "retracted",
                    "dry_run": False,
                },
            )
        )
        self.assertTrue(payload["success"], payload)
        self.assertEqual("ts_0001", payload["tombstone_id"])
        self.assertEqual(1, len(self.state.ops("/v1/forget")))
        self.assertTrue(provider._session_had_forget)


class TestRetryAfterExposure(ProviderTestBase):
    """P1-3: retry_after_s is exposed in client, tool envelope, status and CLI."""

    @staticmethod
    def _raise_429(method, path, body, timeout):
        raise CortexError(
            "cortex HTTP 429 on POST /v1/recall: slow down",
            status=429,
            code="rate_limited",
            retry_after_s=45.0,
        )

    def test_client_circuit_status_exposes_retry_after_and_clears_on_success(self) -> None:
        client = CortexClient(
            CortexConfig(url=self.url, timeout_s=0.5, allow_cli_fallback=False)
        )
        client._http = self._raise_429  # type: ignore[assignment]
        with self.assertRaises(CortexError) as caught:
            client.recall("release train")
        self.assertEqual(45.0, caught.exception.retry_after_s)
        status = client.circuit_status()
        self.assertEqual(45.0, status["retry_after_s"])

        client._http = lambda method, path, body, timeout: {  # type: ignore
            "status": "ok",
            "items": [],
        }
        client.recall("release train")
        self.assertNotIn("retry_after_s", client.circuit_status())

    def test_tool_error_envelope_and_non_retry_error(self) -> None:
        provider = self.provider()
        client = provider._bind_client()
        client._http = self._raise_429  # type: ignore[assignment]
        payload = json.loads(
            provider.handle_tool_call("cortex_recall", {"query": "anything"})
        )
        self.assertFalse(payload["success"])
        self.assertEqual(429, payload["status"])
        self.assertEqual("rate_limited", payload["code"])
        self.assertEqual(45.0, payload["retry_after_s"])

        def raise_500(method, path, body, timeout):
            raise CortexError("store offline", status=500, code="unavailable")

        client._http = raise_500  # type: ignore[assignment]
        plain = json.loads(
            provider.handle_tool_call("cortex_recall", {"query": "anything"})
        )
        self.assertFalse(plain["success"])
        self.assertNotIn("retry_after_s", plain)

    def test_recall_status_exposes_retry_after_when_present(self) -> None:
        provider = self.provider()
        client = provider._bind_client()
        client._http = self._raise_429  # type: ignore[assignment]
        with self.assertRaises(CortexError):
            provider.recall("release train")
        status = provider.recall_status()
        self.assertEqual(45.0, status["retry_after_s"])

        client._http = lambda method, path, body, timeout: {  # type: ignore
            "status": "ok",
            "items": [],
        }
        provider.recall("release train")
        self.assertNotIn("retry_after_s", provider.recall_status())

    def test_cli_failure_includes_retry_after_when_present(self) -> None:
        exc = CortexError(
            "slow down", status=429, code="rate_limited", retry_after_s=45.0
        )
        payload = cli._failure(exc)
        self.assertEqual(45.0, payload["retry_after_s"])

        zero = cli._failure(
            CortexError(
                "slow down", status=429, code="rate_limited", retry_after_s=0.0
            )
        )
        self.assertEqual(0.0, zero["retry_after_s"])

        plain = cli._failure(
            CortexError("store offline", status=500, code="unavailable")
        )
        self.assertNotIn("retry_after_s", plain)

    def test_cli_circuit_summary_includes_retry_after_when_present(self) -> None:
        class _Stub:
            def __init__(self, with_retry: bool) -> None:
                self._with_retry = with_retry

            def circuit_status(self):
                status = {
                    "transport": "http",
                    "daemon_reachable": True,
                    "circuit_state": "closed",
                    "last_error": "slow down",
                    "last_error_code": "rate_limited",
                }
                if self._with_retry:
                    status["retry_after_s"] = 45.0
                return status

        summary = cli._circuit_summary(_Stub(True))
        self.assertEqual(45.0, summary["retry_after_s"])
        self.assertNotIn("retry_after_s", cli._circuit_summary(_Stub(False)))


class TestRecordReceiptScope(ProviderTestBase):
    """P2-6: cortex_record receipt and scope reflect the effective scope."""

    def test_receipt_uses_server_effective_scope(self) -> None:
        provider = self.provider()
        self.state.record_response = {
            "evidence": {"evidence_id": "ev_srv"},
            "scope": "scope:server-resolved",
        }
        payload = json.loads(
            provider.handle_tool_call(
                "cortex_record", {"content": "note", "scope": "team"}
            )
        )
        self.assertTrue(payload["success"], payload)
        self.assertEqual("scope:server-resolved", payload["scope"])
        self.assertIn(
            "Recorded evidence ev_srv in scope scope:server-resolved.",
            payload["receipt"],
        )

    def test_receipt_falls_back_to_argument_then_configured_scope(self) -> None:
        provider = self.provider()
        self.state.record_response = {"evidence": {"evidence_id": "ev_srv"}}
        with_arg = json.loads(
            provider.handle_tool_call(
                "cortex_record", {"content": "note", "scope": "team"}
            )
        )
        self.assertTrue(with_arg["success"], with_arg)
        self.assertEqual("team", with_arg["scope"])
        self.assertIn("Recorded evidence ev_srv in scope team.", with_arg["receipt"])

        configured = json.loads(
            provider.handle_tool_call("cortex_record", {"content": "note 2"})
        )
        self.assertTrue(configured["success"], configured)
        self.assertEqual("private", configured["scope"])
        self.assertIn(
            "Recorded evidence ev_srv in scope private.", configured["receipt"]
        )


class TestCliFallbackForgetScope(unittest.TestCase):
    """P2-7: unpinned by-id forget never forces CORTEX_SCOPE=private on CLI."""

    class _Done:
        returncode = 0
        stdout = '{"tombstone": {"tombstone_id": "ts_1"}}'
        stderr = ""

    def _client(self, **overrides):
        config_kwargs = {
            "url": "http://127.0.0.1:8787",
            "scope": "private",
            "cli": "/bin/fake-cortex",
            "allow_cli_fallback": True,
        }
        config_kwargs.update(overrides)
        return CortexClient(CortexConfig(**config_kwargs))

    def _capture(self, client, op, body):
        captured = {}

        def fake_run(command, **kwargs):
            captured["command"] = command
            captured["env"] = kwargs.get("env")
            captured["input"] = kwargs.get("input")
            return self._Done()

        with mock.patch.object(client_module.subprocess, "run", side_effect=fake_run):
            client._cli(op, body)
        return captured

    def test_unpinned_by_id_forget_does_not_force_scope_env(self) -> None:
        client = self._client()
        captured_call = {}

        def fake_call(op, method, path, body, **kwargs):
            captured_call.update(
                {"op": op, "method": method, "path": path, "body": body}
            )
            return {}

        client._call = fake_call  # type: ignore[assignment]
        client.forget(evidence_id="ev_1", reason="retracted")
        self.assertEqual("forget", captured_call["op"])
        self.assertNotIn("scope", captured_call["body"])

        captured = self._capture(client, "forget", captured_call["body"])
        self.assertIsNone(captured["env"].get("CORTEX_SCOPE"))
        self.assertNotIn("scope", json.loads(captured["input"]))

    def test_explicit_scope_forget_and_other_writes_keep_scope_env(self) -> None:
        client = self._client()
        captured = self._capture(
            client, "forget", {"reason": "retracted", "scope": "team"}
        )
        self.assertEqual("team", captured["env"].get("CORTEX_SCOPE"))

        # Positive control: a record write still feeds the concrete default.
        record = self._capture(client, "record", {"content": "note"})
        self.assertEqual("private", record["env"].get("CORTEX_SCOPE"))

    def test_pinned_profile_forget_still_honors_pin(self) -> None:
        client = self._client(scope="team", scope_pinned=True)
        captured = self._capture(client, "forget", {"reason": "retracted"})
        self.assertEqual("team", captured["env"].get("CORTEX_SCOPE"))


class TestTimeoutNonFiniteGuard(unittest.TestCase):
    """P2-10: non-finite CORTEX_TIMEOUT_S falls back to default, not explicit."""

    def test_non_finite_timeout_falls_back_to_default(self) -> None:
        for raw in ("nan", "NaN", "inf", "+inf", "-inf", "Infinity", "-Infinity"):
            with self.subTest(raw=raw):
                config = CortexConfig.resolve(
                    env={"CORTEX_TIMEOUT_S": raw}, sidecar={}
                )
                self.assertEqual(client_module.DEFAULT_TIMEOUT_S, config.timeout_s)
                self.assertIs(False, config.timeout_explicit)
                self.assertEqual(20.0, config.timeout_for("recall"))
                self.assertEqual(15.0, config.timeout_for("forget"))

        sidecar_config = CortexConfig.resolve(
            env={}, sidecar={"timeout_s": "nan"}
        )
        self.assertEqual(client_module.DEFAULT_TIMEOUT_S, sidecar_config.timeout_s)
        self.assertIs(False, sidecar_config.timeout_explicit)

    def test_finite_positive_timeout_still_explicit(self) -> None:
        config = CortexConfig.resolve(env={"CORTEX_TIMEOUT_S": "2.5"}, sidecar={})
        self.assertEqual(2.5, config.timeout_s)
        self.assertIs(True, config.timeout_explicit)
        self.assertEqual(2.5, config.timeout_for("recall"))

        for raw in ("0", "-1", "-inf", "abc"):
            with self.subTest(raw=raw):
                bad = CortexConfig.resolve(
                    env={"CORTEX_TIMEOUT_S": raw}, sidecar={}
                )
                self.assertEqual(client_module.DEFAULT_TIMEOUT_S, bad.timeout_s)
                self.assertIs(False, bad.timeout_explicit)


class TestModuleExports(unittest.TestCase):
    """P2-16: CortexRecallStatus is exported in __all__ and resolvable."""

    def test_cortex_recall_status_in_all(self) -> None:
        self.assertIn("CortexRecallStatus", plugin.__all__)
        for name in plugin.__all__:
            self.assertTrue(hasattr(plugin, name), name)
        self.assertTrue(issubclass(plugin.CortexRecallStatus, dict))


if __name__ == "__main__":
    unittest.main(verbosity=2)
