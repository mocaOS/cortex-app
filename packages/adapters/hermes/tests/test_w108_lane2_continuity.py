"""Wave 108 lane 2 — Hermes cwd-free versioned handoff state and zero-write negatives."""

from __future__ import annotations

import copy
import hashlib
import importlib
import json
import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from typing import Any, Dict, List, Mapping, Optional

PLUGIN_DIR = Path(__file__).resolve().parents[1]
_ADAPTERS_DIR = str(PLUGIN_DIR.parent)
if _ADAPTERS_DIR not in sys.path:
    sys.path.insert(0, _ADAPTERS_DIR)

plugin = importlib.import_module(PLUGIN_DIR.name)
continuity = importlib.import_module(f"{PLUGIN_DIR.name}.p58_continuity")

NOW = 1_800_000_000_000
SCOPE = "scope:w108-l2"
TASK = "task:w108-l2"
HERMES = "hermes:l2"
PI = "pi:l2"
HASH = hashlib.sha256(b"w108 lane2 hermes evidence").hexdigest()
REF = {"scopeId": SCOPE, "evidenceId": "ev_w108_l2", "contentHash": HASH}


def _canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def make_grant(*, sender: str = HERMES, recipient: str = PI, revoked_at: Optional[int] = None) -> Dict[str, Any]:
    issued = NOW
    ttl = 60_000
    body = {
        "schema": "cortex/recipient-grant@1",
        "scopeId": SCOPE,
        "senderPrincipalId": sender,
        "recipientPrincipalId": recipient,
        "taskKey": TASK,
        "issuedAt": issued,
        "expiresAt": issued + ttl,
        "ttlMs": ttl,
        "approvalAuthorityTransferred": False,
        "approvalAuthority": "sender_retained",
        "purpose": "handoff_delivery_only",
        "canApprove": False,
    }
    grant = dict(body)
    grant["grantId"] = "rgrant_" + hashlib.sha256(_canonical(body).encode("utf-8")).hexdigest()[:32]
    if revoked_at is not None:
        grant["revokedAt"] = revoked_at
    return grant


class StubBackend:
    def __init__(self) -> None:
        self.append_requests: List[Dict[str, Any]] = []
        self.resume_requests: List[Dict[str, Any]] = []
        self.checkpoints: List[Dict[str, Any]] = []
        self.head_revision = 0
        self.head_sequence: Dict[tuple, int] = {}

    def capabilities(self) -> Dict[str, Any]:
        return {
            "status": "ok",
            "capabilities": {
                "schema": continuity.CONTINUITY_SCHEMA,
                "events": [
                    "checkpoint.append",
                    "handoff.resume",
                    "acknowledge",
                    "feedback",
                    "deleteCapture",
                    "capabilities",
                ],
                "capture": False,
                "maxRevalidationCheckpoints": 32,
            },
        }

    def resume(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        self.resume_requests.append(copy.deepcopy(dict(request)))
        return {
            "status": "ok",
            "result": {
                "schema": continuity.CONTINUITY_SCHEMA,
                "scopeId": request.get("scopeId"),
                "sessionId": request.get("sessionId"),
                "recipient": request.get("recipient"),
                "headRevision": self.head_revision,
                "acknowledgedRevision": 0,
                "acknowledgedCursor": None,
                "revalidation": {
                    "required": request.get("cursor") is None,
                    "reason": "missing_cursor" if request.get("cursor") is None else None,
                    "bounded": True,
                },
                "truncated": False,
                "checkpoints": [],
                "unresolvedSettings": [],
            },
        }

    def append(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        self.append_requests.append(copy.deepcopy(dict(request)))
        cp = copy.deepcopy(dict(request["checkpoint"]))
        key = (cp["scopeId"], cp["sessionId"])
        expected_prior = self.head_sequence.get(key, 0)
        if cp["priorSequence"] != expected_prior:
            return {
                "status": "rejected",
                "code": "continuity.sequence_conflict",
                "message": "sequence_conflict",
                "retryable": False,
                "details": {"expectedPriorSequence": expected_prior},
            }
        self.head_revision += 1
        cp["_revision"] = self.head_revision
        self.checkpoints.append(cp)
        self.head_sequence[key] = cp["sequence"]
        ack = {
            "schema": continuity.CONTINUITY_SCHEMA,
            "key": hashlib.sha256(
                _canonical(
                    {
                        "scopeId": cp["scopeId"],
                        "sessionId": cp["sessionId"],
                        "turnId": cp["turnId"],
                        "sender": cp["sender"],
                    }
                ).encode("utf-8")
            ).hexdigest(),
            "scopeId": cp["scopeId"],
            "sessionId": cp["sessionId"],
            "turnId": cp["turnId"],
            "sender": cp["sender"],
            "recipient": cp["recipient"],
            "sequence": cp["sequence"],
            "revision": self.head_revision,
            "contentHash": hashlib.sha256(_canonical(cp).encode("utf-8")).hexdigest(),
            "acceptedAt": NOW,
        }
        return {"status": "ok", "result": {"ack": ack, "duplicate": False}}

    def acknowledge(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        revision = int(request.get("revision") or 1)
        return {
            "status": "ok",
            "result": {
                "schema": continuity.CONTINUITY_SCHEMA,
                "scopeId": request.get("scopeId"),
                "sessionId": request.get("sessionId"),
                "recipient": request.get("recipient"),
                "revision": revision,
                "advanced": True,
                "cursor": {"revision": revision, "verifiedAt": NOW},
            },
        }

    def feedback(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return {"status": "ok", "result": {"reviewOpened": False, "standingChanged": False}}

    def deleteCapture(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return {"status": "ok", "result": {"deleted": False}}

    def delete_capture(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self.deleteCapture(request)


def make_config(home: str) -> Any:
    return continuity.HermesContinuityConfig.from_sidecar(
        home,
        sidecar={
            "continuity_enabled": True,
            "scope": SCOPE,
            "continuity_task_key": TASK,
            "continuity_recipient": HERMES,
            "continuity_principal": HERMES,
            "continuity_cursor_path": "state/continuity-cursor.json",
        },
    )


def make_manager(home: str, backend: StubBackend) -> Any:
    config = make_config(home)
    manager = continuity.HermesContinuityManager(config, transport=backend, clock=lambda: NOW)
    started = manager.on_initialize(
        "hermes-session",
        continuity_principal=HERMES,
        continuity_recipient=HERMES,
        continuity_task_key=TASK,
        continuity_scope_id=SCOPE,
    )
    assert isinstance(started, dict) and started.get("status") == "ok", started
    return manager


def read_store(manager: Any) -> Dict[str, Any]:
    try:
        return json.loads(Path(manager.cursor_path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


class HermesLane2Tests(unittest.TestCase):
    def setUp(self) -> None:
        self._saved_cwd = os.getcwd()

    def tearDown(self) -> None:
        os.chdir(self._saved_cwd)

    def test_cwd_switch_empty_cursor_restart_and_compaction_persist_versioned_handoff_state(self) -> None:
        with TemporaryDirectory() as tmp:
            home = Path(tmp) / "hermes-home"
            project_a = Path(tmp) / "project-a"
            project_b = Path(tmp) / "project-b"
            for path in (home, project_a, project_b):
                path.mkdir(parents=True, exist_ok=True)
            os.chdir(project_a)
            config_a = make_config(str(home))
            expected_cursor = str(home / "state" / "continuity-cursor.json")
            self.assertEqual(expected_cursor, config_a.cursor_path)
            self.assertFalse(Path(expected_cursor).exists())
            backend = StubBackend()
            manager = make_manager(str(home), backend)
            grant = make_grant()
            first = manager.on_turn_handoff(
                [REF],
                recipient=PI,
                grant=grant,
                turn_id="turn:w108:hermes:1",
                now=NOW,
                require_checkpoint=True,
            )
            self.assertEqual("ok", first.get("status"))
            self.assertEqual(1, len(backend.checkpoints))
            store = read_store(manager)
            handoff = store.get("handoffState")
            self.assertEqual("cortex/cross-host-handoff-state@1", handoff.get("schema"))
            self.assertEqual(SCOPE, handoff.get("scopeId"))
            self.assertEqual(TASK, handoff.get("taskKey"))
            self.assertEqual("turn:w108:hermes:1", handoff.get("turnId"))
            self.assertEqual(PI, handoff.get("recipient"))
            self.assertEqual(grant["grantId"], handoff.get("grantId"))
            self.assertEqual(1, handoff.get("sequence"))
            self.assertEqual("appended", handoff.get("status"))
            self.assertNotIn(str(project_a), json.dumps(handoff))

            # Restart from another cwd with empty cursor maps but persisted handoff state.
            os.chdir(project_b)
            config_b = make_config(str(home))
            self.assertEqual(expected_cursor, config_b.cursor_path)
            emptied = {
                "schema": continuity.CURSOR_STORE_SCHEMA,
                "cursors": {},
                "headSequences": {},
                "seenWarnings": [],
                "lastHandoffs": {},
                "counters": {"warningsShown": 0, "warningsSuppressed": 0, "handoffsAppended": 0},
                "handoffState": handoff,
            }
            Path(expected_cursor).write_text(json.dumps(emptied), encoding="utf-8")
            restarted = continuity.HermesContinuityManager(
                config_b, transport=backend, clock=lambda: NOW
            )
            started = restarted.on_initialize(
                "hermes-session",
                continuity_principal=HERMES,
                continuity_recipient=HERMES,
                continuity_task_key=TASK,
                continuity_scope_id=SCOPE,
            )
            self.assertEqual("ok", started.get("status"))
            second = restarted.on_pre_compress(
                [{"role": "user", "content": "completed output"}],
                source_refs=[{**REF, "evidenceId": "ev_w108_l2_compact"}],
                recipient=PI,
                grant=grant,
                turn_id="turn:w108:hermes:2",
                now=NOW,
                require_checkpoint=True,
            )
            self.assertEqual("ok", second.get("status"))
            self.assertEqual(2, len(backend.checkpoints))
            self.assertEqual(2, backend.checkpoints[1]["sequence"])
            self.assertEqual(1, backend.checkpoints[1]["priorSequence"])
            # Persisted handoffState.sequence seeds priorSequence locally; the
            # append must not rely on a server sequence_conflict retry.
            self.assertEqual(2, len(backend.append_requests))
            self.assertEqual(1, backend.append_requests[1]["checkpoint"]["priorSequence"])
            after = read_store(restarted)
            self.assertEqual("turn:w108:hermes:2", after["handoffState"]["turnId"])
            self.assertEqual(PI, after["handoffState"]["recipient"])
            self.assertEqual(grant["grantId"], after["handoffState"]["grantId"])
            self.assertEqual(2, after["handoffState"]["sequence"])
            self.assertNotIn(str(project_b), json.dumps(after["handoffState"]))

    def test_missing_revoked_grant_and_canceled_output_create_zero_writes(self) -> None:
        with TemporaryDirectory() as tmp:
            backend = StubBackend()
            manager = make_manager(tmp, backend)
            missing = manager.on_turn_handoff(
                [REF],
                recipient=PI,
                grant=None,
                turn_id="turn:missing",
                now=NOW,
                require_checkpoint=True,
            )
            self.assertNotEqual("ok", missing.get("status"))
            self.assertEqual(0, len(backend.append_requests))
            self.assertEqual(0, len(backend.checkpoints))
            self.assertEqual({}, read_store(manager).get("lastHandoffs"))

            revoked = make_grant(revoked_at=NOW)
            revoked_out = manager.on_pre_compress(
                [{"role": "user", "content": "partial"}],
                source_refs=[REF],
                recipient=PI,
                grant=revoked,
                revoked_grant_ids=[revoked["grantId"]],
                turn_id="turn:revoked",
                now=NOW,
                require_checkpoint=True,
            )
            self.assertNotEqual("ok", revoked_out.get("status"))
            self.assertEqual(0, len(backend.append_requests))
            self.assertEqual(0, len(backend.checkpoints))

            grant = make_grant()
            first = manager.on_turn_handoff(
                [REF],
                recipient=PI,
                grant=grant,
                turn_id="turn:canceled-1",
                cancelled=True,
                aborted=True,
                turn_outcome="cancelled",
                now=NOW,
            )
            self.assertNotEqual("ok", first.get("status"))
            second = manager.on_pre_compress(
                [{"role": "assistant", "content": "partial canceled output"}],
                source_refs=[REF],
                recipient=PI,
                grant=grant,
                turn_id="turn:canceled-2",
                aborted=True,
                cancelled=True,
                outcome="aborted",
                now=NOW,
                require_checkpoint=True,
            )
            self.assertNotEqual("ok", second.get("status"))
            self.assertEqual(0, len(backend.append_requests))
            self.assertEqual(0, len(backend.checkpoints))
            self.assertEqual(0, manager.head_revision)
            store = read_store(manager)
            self.assertEqual({}, store.get("lastHandoffs"))
            self.assertEqual(0, store.get("counters", {}).get("handoffsAppended", 0))

    def test_provider_canceled_precompress_writes_zero_local_and_handoff_writes(self) -> None:
        with TemporaryDirectory() as tmp:
            backend = StubBackend()
            manager = make_manager(tmp, backend)
            provider = plugin.CortexMemoryProvider()
            provider._session_id = "hermes-session"
            provider._hermes_home = tmp
            provider._agent_context = "primary"
            provider._continuity_manager = manager
            provider._continuity_config = manager.config
            provider._continuity_explicit_transport = False
            provider._continuity_handoff_recipient = PI
            provider._continuity_now = lambda: NOW

            calls: List[Any] = []

            class FakeClient:
                def __init__(self) -> None:
                    self.config = SimpleNamespace(
                        url="http://127.0.0.1:9", api_key="", scope=SCOPE
                    )

                def effective_write_scope(self, scope: Optional[str] = None) -> str:
                    return SCOPE

                def record(self, content: str, **kwargs: Any) -> Dict[str, Any]:
                    calls.append((content, kwargs))
                    return {
                        "evidence": {
                            "evidenceId": "ev_provider_l108",
                            "contentHash": HASH,
                        }
                    }

            provider._bind_client = lambda: FakeClient()
            messages = [
                {"role": "user", "content": "PARTIAL_CANCELED_OUTPUT"},
                {"role": "assistant", "content": "partial"},
            ]
            line = provider.on_pre_compress(
                messages, aborted=True, cancelled=True, outcome="aborted"
            )
            self.assertEqual("", line)
            self.assertEqual(0, len(calls))
            self.assertEqual(0, len(backend.append_requests))
            self.assertEqual(0, len(backend.checkpoints))

            recovered = provider.on_pre_compress(
                [
                    {"role": "user", "content": "completed user turn"},
                    {"role": "assistant", "content": "completed assistant turn"},
                ],
                grant=make_grant(),
            )
            self.assertTrue(recovered.startswith("checkpoint: "))
            self.assertEqual(1, len(calls))
            self.assertEqual(1, len(backend.append_requests))
            self.assertEqual(1, len(backend.checkpoints))


if __name__ == "__main__":
    unittest.main()
