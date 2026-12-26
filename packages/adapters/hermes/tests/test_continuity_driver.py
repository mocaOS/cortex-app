"""Offline lifecycle driver tests for the Hermes memory provider (W54 §6.1).

The driver runs the real :class:`CortexMemoryProvider` and real
:class:`CortexClient` with doubles only at two pure seams:

* ``CortexClient._http`` — a scripted, recording transport (no sockets or
  subprocesses; ambient and explicit calls stay fully offline).
* ``spawn_context_thread`` — a deterministic deferred-thread factory so
  background prefetch and sync work is drained explicitly.

Covered lifecycle surfaces: session switch, ``sync_turn`` capture, bounded
``prefetch``/``queue_prefetch``, the circuit breaker, restart durability and
raw tool-output exclusion.
"""

from __future__ import annotations

import asyncio
import copy
import hashlib
import importlib
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional
from unittest import mock

PLUGIN_DIR = Path(__file__).resolve().parents[1]
_ADAPTERS_DIR = str(PLUGIN_DIR.parent)
if _ADAPTERS_DIR not in sys.path:
    sys.path.insert(0, _ADAPTERS_DIR)
plugin = importlib.import_module(PLUGIN_DIR.name)
client_module = importlib.import_module(f"{PLUGIN_DIR.name}.client")
CortexError = client_module.CortexError


@dataclass(frozen=True)
class HttpCall:
    method: str
    path: str
    route: str
    body: Optional[Dict[str, Any]]
    timeout: float


class OfflineTransport:
    """Recording stand-in for ``CortexClient._http`` (the transport seam)."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._calls: List[HttpCall] = []
        self._fail_always: Dict[str, BaseException] = {}
        self._fail_next: Dict[str, List[BaseException]] = {}
        self._responses: Dict[str, Any] = {}
        self._record_seq = 0

    @property
    def calls(self) -> List[HttpCall]:
        with self._lock:
            return list(self._calls)

    def ops(self, route: str) -> List[HttpCall]:
        return [call for call in self.calls if call.route == route]

    def fail(self, route: str, error: BaseException) -> None:
        with self._lock:
            self._fail_always[route] = error

    def fail_next(self, route: str, error: BaseException) -> None:
        with self._lock:
            self._fail_next.setdefault(route, []).append(error)

    def recover(self, route: str) -> None:
        with self._lock:
            self._fail_always.pop(route, None)
            self._fail_next.pop(route, None)

    def respond(self, route: str, response: Any) -> None:
        with self._lock:
            self._responses[route] = response

    def __call__(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]],
        timeout: float,
    ) -> Dict[str, Any]:
        route = str(path).split("?", 1)[0]
        call = HttpCall(method, path, route, body, timeout)
        failure: Optional[BaseException] = None
        responder: Any = None
        with self._lock:
            self._calls.append(call)
            failure = self._fail_always.get(route)
            if failure is None:
                pending = self._fail_next.get(route)
                if pending:
                    failure = pending.pop(0)
            if failure is None:
                responder = self._responses.get(route)
        if failure is not None:
            raise failure
        if callable(responder):
            return responder(call)
        if responder is not None:
            return copy.deepcopy(responder)
        if route == "/v1/record":
            with self._lock:
                self._record_seq += 1
                seq = self._record_seq
            return {
                "evidence": {
                    "evidence_id": f"ev_{seq:04d}",
                    "content_hash": "sha256:scripted",
                }
            }
        if route == "/v1/recall":
            query = str((body or {}).get("query", ""))
            return {
                "status": "ok",
                "items": [
                    {
                        "type": "evidence",
                        "id": "ev_fixture",
                        "text": f"Scripted guidance for: {query}",
                        "source_class": "hermes_note",
                        "source_uri": "hermes://fixture/turn/1",
                        "scopeId": "private",
                    }
                ],
            }
        if route == "/health":
            return {"status": "ok", "version": "2.3.1"}
        return {"status": "ok"}


class DeferredThread:
    """Thread handle whose body runs only on ``drain``/``join``."""

    def __init__(self, target: Callable[[], Any], name: str) -> None:
        self.name = name
        self._target = target
        self.started = False
        self.done = False

    def start(self) -> None:
        self.started = True

    def is_alive(self) -> bool:
        return self.started and not self.done

    def run(self) -> None:
        if self.done:
            return
        self.started = True
        self.done = True
        self._target()

    def join(self, timeout: Optional[float] = None) -> None:
        self.run()


class DeferredSpawner:
    """Pure replacement for the Hermes ``spawn_context_thread`` host hook."""

    def __init__(self) -> None:
        self.jobs: List[DeferredThread] = []

    def __call__(self, target: Callable[[], Any], *, name: str = "cortex") -> DeferredThread:
        job = DeferredThread(target, name)
        self.jobs.append(job)
        return job

    def drain(self) -> None:
        while True:
            pending = [job for job in self.jobs if not job.done]
            if not pending:
                return
            pending[0].run()


class LifecycleDriver:
    """Drive one provider at a time through the offline lifecycle surface."""

    def __init__(self, home: Path) -> None:
        self.home = Path(home)
        self.transport = OfflineTransport()
        self.spawner = DeferredSpawner()
        self.provider: Any = None
        self.events: List[tuple] = []
        self._session_id = ""
        self._init_kwargs: Dict[str, Any] = {}

    def _bind_transport(self, provider: Any) -> None:
        client = provider._bind_client()
        client._http = self.transport  # pure transport seam

    def start(self, session_id: str = "sess-1", *, resumed: bool = False, **kwargs: Any):
        if self.provider is not None:
            self.shutdown()
        init_args: Dict[str, Any] = {
            "hermes_home": str(self.home),
            "platform": "cli",
            "agent_identity": "hermes-driver",
            "user_id": "user-driver",
        }
        init_args.update(kwargs)
        init_args["hermes_home"] = str(self.home)
        self._init_kwargs = {
            key: value
            for key, value in init_args.items()
            if key not in {"hermes_home", "resumed"}
        }
        self._session_id = str(session_id)
        provider = plugin.CortexMemoryProvider()
        provider.initialize(str(session_id), resumed=resumed, **init_args)
        self._bind_transport(provider)
        self.provider = provider
        self.events.append(("initialize", str(session_id), bool(resumed)))
        return provider

    def restart(self, session_id: Optional[str] = None, *, resumed: bool = True, **kwargs: Any):
        current = self.provider._session_id if self.provider is not None else self._session_id
        merged = dict(self._init_kwargs)
        merged.update(kwargs)
        self.shutdown()
        return self.start(session_id or current, resumed=resumed, **merged)

    def shutdown(self) -> None:
        if self.provider is not None:
            self.provider.shutdown()
            self.provider = None

    def mark(self) -> int:
        return len(self.transport.calls)

    def calls_since(self, mark: int) -> List[HttpCall]:
        return self.transport.calls[mark:]

    def switch(
        self,
        new_session_id: str,
        *,
        parent_session_id: str = "",
        reset: bool = False,
        rewound: bool = False,
    ) -> Any:
        outcome = self.provider.on_session_switch(
            new_session_id,
            parent_session_id=parent_session_id,
            reset=reset,
            rewound=rewound,
        )
        self.events.append(("switch", new_session_id, bool(reset), bool(rewound)))
        return outcome

    def sync_turn(
        self,
        user_content: Any,
        assistant_content: Any,
        *,
        session_id: str = "",
        messages: Optional[List[dict]] = None,
        turn_author: Optional[dict] = None,
        drain: bool = True,
    ) -> None:
        self.provider.sync_turn(
            user_content,
            assistant_content,
            session_id=session_id,
            messages=messages,
            turn_author=turn_author,
        )
        if drain:
            self.drain()

    def prefetch(self, query: str, *, session_id: str = "") -> str:
        return self.provider.prefetch(query, session_id=session_id)

    def queue_prefetch(self, query: str, *, session_id: str = "") -> None:
        self.provider.queue_prefetch(query, session_id=session_id)

    def drain(self) -> None:
        self.spawner.drain()

    def session_end(self, messages: List[dict]) -> None:
        self.provider.on_session_end(messages)

    def checkpoint(self, messages: List[dict], *, require_checkpoint: bool = False) -> str:
        return self.provider.on_pre_compress(
            messages, require_checkpoint=require_checkpoint
        )


class ProviderDriverTest(unittest.TestCase):
    maxDiff = None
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
        self._tmp = tempfile.TemporaryDirectory()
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
        os.environ["CORTEX_URL"] = "http://127.0.0.1:8787"
        os.environ["CORTEX_SCOPE"] = "private"
        os.environ["CORTEX_ALLOW_CLI"] = "0"
        for key in ("CORTEX_TIMEOUT_S", "CORTEX_CLI", "CORTEX_API_KEY", "HERMES_HOME"):
            os.environ.pop(key, None)

        self.driver = LifecycleDriver(self.home)
        self.addCleanup(self.driver.shutdown)
        self.transport = self.driver.transport
        self._spawn_patch = mock.patch.object(
            plugin, "spawn_context_thread", self.driver.spawner
        )
        self._spawn_patch.start()
        self.addCleanup(self._spawn_patch.stop)

    def _routes(self, calls: List[HttpCall]) -> List[str]:
        return [f"{call.method} {call.route}" for call in calls]


class TestSwitchLifecycle(ProviderDriverTest):
    def test_switch_is_offline_and_clears_session_scoped_prefetch_cache(self) -> None:
        self.transport.respond(
            "/v1/recall",
            {
                "status": "ok",
                "items": [
                    {
                        "type": "evidence",
                        "id": "ev_alpha",
                        "text": "ALPHA_GUIDANCE",
                        "source_uri": "hermes://fixture/alpha",
                    }
                ],
            },
        )
        provider = self.driver.start("sess-a")
        query = "which release guidance applies now?"
        first = self.driver.prefetch(query)
        self.assertIn("ALPHA_GUIDANCE", first)
        self.assertEqual(1, len(self.transport.ops("/v1/recall")))
        self.assertEqual(first, self.driver.prefetch(query))
        self.assertEqual(1, len(self.transport.ops("/v1/recall")))

        mark = self.driver.mark()
        self.driver.switch("sess-b", reset=True)
        self.assertEqual([], self.driver.calls_since(mark))
        self.assertEqual("sess-b", provider._session_id)

        self.transport.respond(
            "/v1/recall",
            {
                "status": "ok",
                "items": [
                    {
                        "type": "evidence",
                        "id": "ev_beta",
                        "text": "BETA_GUIDANCE",
                        "source_uri": "hermes://fixture/beta",
                    }
                ],
            },
        )
        self.driver.switch("sess-a")
        self.assertEqual([], self.driver.calls_since(mark))
        second = self.driver.prefetch(query)
        self.assertIn("BETA_GUIDANCE", second)
        self.assertNotIn("ALPHA_GUIDANCE", second)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        body = calls[0].body or {}
        self.assertEqual(query, body["query"])
        self.assertIs(False, body["use_decomposer"])
        self.assertEqual(2, len(self.transport.ops("/v1/recall")))

    def test_switch_tracks_parent_and_resets_erasure_ledger(self) -> None:
        provider = self.driver.start("sess-a")
        mark = self.driver.mark()
        self.driver.session_end(
            [{"role": "user", "content": "Forget evidence ev_0042 containing ORION-7"}]
        )
        self.assertEqual([], self.driver.calls_since(mark))
        self.assertTrue(provider._session_had_forget)
        self.assertIn("ev_0042", provider._forgotten_tokens)

        mark = self.driver.mark()
        self.driver.switch("sess-b", parent_session_id="sess-a", reset=True)
        self.assertEqual([], self.driver.calls_since(mark))

        mark = self.driver.mark()
        line = self.driver.checkpoint(
            [
                {"role": "user", "content": "Restored reference ev_0042 is current."},
                {"role": "assistant", "content": "Acknowledged ev_0042."},
            ],
            require_checkpoint=True,
        )
        self.assertIn("ckpt_", line)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/record"], self._routes(calls))
        body = calls[0].body or {}
        self.assertIn("ev_0042", body["content"])
        self.assertEqual("sess-b", body["metadata"]["session_id"])
        self.assertEqual("sess-a", body["metadata"]["parent_session_id"])


class TestSyncTurnLifecycle(ProviderDriverTest):
    def test_sync_turn_is_deferred_deduplicated_and_bounded(self) -> None:
        provider = self.driver.start(
            "sess-1", agent_identity="hermes-provider", user_id="user-1"
        )
        mark = self.driver.mark()
        provider.sync_turn(
            "USER_TURN_MARKER",
            "ASSISTANT_TURN_MARKER",
            turn_author={"id": "actor-1"},
        )
        provider.sync_turn(
            "USER_TURN_MARKER",
            "ASSISTANT_TURN_MARKER",
            turn_author={"id": "actor-1"},
        )
        self.assertEqual([], self.driver.calls_since(mark))
        self.assertEqual(1, len(self.driver.spawner.jobs))

        self.driver.drain()
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/record"], self._routes(calls))
        body = calls[0].body or {}
        self.assertEqual("hermes_turn", body["source_class"])
        self.assertEqual("agent_derived", body["integrity"])
        self.assertEqual("private", body["scope"])
        self.assertEqual("hermes-provider", body["recorded_by"])
        self.assertEqual(64, len(body["idempotency_key"]))
        self.assertEqual("hermes_turn", body["metadata"]["kind"])
        self.assertEqual("sess-1", body["metadata"]["session_id"])
        self.assertEqual("actor-1", body["metadata"]["turn_author"])
        self.assertIs(False, body["metadata"]["resumed"])
        self.assertIn("user: USER_TURN_MARKER", body["content"])
        self.assertIn("assistant: ASSISTANT_TURN_MARKER", body["content"])

        mark = self.driver.mark()
        jobs = len(self.driver.spawner.jobs)
        provider.sync_turn(
            "USER_TURN_MARKER",
            "ASSISTANT_TURN_MARKER",
            turn_author={"id": "actor-1"},
        )
        self.driver.drain()
        self.assertEqual([], self.driver.calls_since(mark))
        self.assertEqual(jobs, len(self.driver.spawner.jobs))

        provider.sync_turn(
            "USER_TURN_MARKER",
            "ASSISTANT_TURN_MARKER",
            session_id="sess-2",
        )
        self.driver.drain()
        second = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/record"], self._routes(second))
        second_body = second[0].body or {}
        self.assertEqual("sess-2", second_body["metadata"]["session_id"])
        self.assertNotEqual(body["idempotency_key"], second_body["idempotency_key"])

    def test_sync_turn_retries_same_idempotency_key_after_failure_and_restart(
        self,
    ) -> None:
        self.transport.fail_next(
            "/v1/record",
            CortexError("store offline", status=503, code="unavailable"),
        )
        provider = self.driver.start("sess-1")
        self.driver.sync_turn("USER_LOST_ACK", "ASSISTANT_LOST_ACK")
        first = self.transport.ops("/v1/record")
        self.assertEqual(1, len(first))
        first_body = first[0].body or {}
        status = provider.recall_status()
        self.assertIn("store offline", status["last_write_error"])
        self.assertEqual("unavailable", status["last_write_error_code"])

        mark = self.driver.mark()
        self.driver.restart("sess-1", resumed=True)
        self.assertEqual([], self.driver.calls_since(mark))
        provider = self.driver.provider
        self.assertEqual("sess-1", provider._session_id)
        self.driver.sync_turn("USER_LOST_ACK", "ASSISTANT_LOST_ACK")
        records = self.transport.ops("/v1/record")
        self.assertEqual(2, len(records))
        second_body = records[1].body or {}
        self.assertEqual(first_body["idempotency_key"], second_body["idempotency_key"])
        self.assertEqual(first_body["content"], second_body["content"])
        self.assertIs(False, first_body["metadata"]["resumed"])
        self.assertIs(True, second_body["metadata"]["resumed"])

    def test_raw_tool_output_is_never_captured(self) -> None:
        provider = self.driver.start("sess-1")
        messages = [
            {"role": "system", "content": "SYSTEM_ONLY_MARKER"},
            {"role": "user", "content": "USER_DECISION_MARKER"},
            {
                "role": "assistant",
                "content": [
                    {"type": "text", "text": "ASSISTANT_DECISION_MARKER"},
                    {
                        "type": "tool_use",
                        "id": "call_1",
                        "name": "shell",
                        "input": {"command": "RAW_TOOL_MARKER command"},
                    },
                ],
            },
            {"role": "tool", "content": "RAW_TOOL_MARKER tool result"},
            {
                "role": "tool",
                "content": [
                    {
                        "type": "tool_result",
                        "tool_use_id": "call_1",
                        "content": "RAW_TOOL_MARKER block",
                    }
                ],
            },
        ]

        mark = self.driver.mark()
        self.driver.session_end(messages)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/record"], self._routes(calls))
        body = calls[0].body or {}
        self.assertEqual("hermes_transcript", body["source_class"])
        self.assertEqual(2, body["metadata"]["message_count"])
        self.assertIn("USER_DECISION_MARKER", body["content"])
        self.assertIn("ASSISTANT_DECISION_MARKER", body["content"])
        self.assertNotIn("RAW_TOOL_MARKER", json.dumps(body))
        self.assertNotIn("SYSTEM_ONLY_MARKER", json.dumps(body))

        mark = self.driver.mark()
        line = self.driver.checkpoint(messages, require_checkpoint=True)
        self.assertIn("ckpt_", line)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/record"], self._routes(calls))
        body = calls[0].body or {}
        self.assertEqual("hermes_checkpoint", body["source_class"])
        self.assertEqual(2, body["metadata"]["message_count"])
        self.assertIn("USER_DECISION_MARKER", body["content"])
        self.assertIn("ASSISTANT_DECISION_MARKER", body["content"])
        self.assertNotIn("RAW_TOOL_MARKER", json.dumps(body))
        self.assertNotIn("SYSTEM_ONLY_MARKER", json.dumps(body))

        mark = self.driver.mark()
        provider.sync_turn(
            [
                {"type": "text", "text": "USER_SYNC_MARKER"},
                {
                    "type": "tool_result",
                    "content": "RAW_TOOL_MARKER sync user",
                },
            ],
            [
                {"type": "text", "text": "ASSISTANT_SYNC_MARKER"},
                {
                    "type": "tool_use",
                    "name": "shell",
                    "input": {"command": "RAW_TOOL_MARKER sync tool"},
                },
            ],
        )
        self.driver.drain()
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/record"], self._routes(calls))
        body = calls[0].body or {}
        self.assertIn("USER_SYNC_MARKER", body["content"])
        self.assertIn("ASSISTANT_SYNC_MARKER", body["content"])
        self.assertNotIn("RAW_TOOL_MARKER", json.dumps(body))

    def test_tool_only_transcript_makes_zero_calls(self) -> None:
        provider = self.driver.start("sess-1")
        messages = [
            {"role": "system", "content": "SYSTEM_ONLY"},
            {"role": "tool", "content": "RAW_TOOL_ONLY"},
            {
                "role": "tool",
                "content": [{"type": "tool_result", "content": "RAW_TOOL_ONLY_2"}],
            },
        ]
        mark = self.driver.mark()
        self.driver.session_end(messages)
        line = self.driver.checkpoint(messages, require_checkpoint=True)
        provider.sync_turn("", "")
        self.driver.drain()
        self.assertIn("no evidence rows", line)
        self.assertEqual([], self.driver.calls_since(mark))
        self.assertFalse((self.home / "cortex" / "checkpoints.json").exists())

    def test_non_primary_context_makes_zero_automatic_calls(self) -> None:
        provider = self.driver.start("sess-sub", agent_context="subagent")
        mark = self.driver.mark()
        self.assertEqual("", self.driver.prefetch("a long enough prefetch query"))
        self.driver.queue_prefetch("another long enough query")
        self.driver.sync_turn("user text", "assistant text")
        self.driver.session_end([{"role": "user", "content": "user text"}])
        self.driver.drain()
        self.assertEqual([], self.driver.calls_since(mark))
        self.assertEqual([], self.driver.spawner.jobs)
        self.assertEqual("subagent", provider.recall_status()["agent_context"])


class TestPrefetchLifecycle(ProviderDriverTest):
    def test_prefetch_cache_short_query_and_fast_budget_are_bounded(self) -> None:
        provider = self.driver.start("sess-1")
        query = "when does the release train leave?"
        mark = self.driver.mark()
        out = self.driver.prefetch(query)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        body = calls[0].body or {}
        self.assertEqual(query, body["query"])
        self.assertEqual(5, body["k"])
        self.assertEqual(1200, body["max_tokens"])
        self.assertIs(False, body["use_decomposer"])
        self.assertEqual(plugin.PREFETCH_TIMEOUT_S, calls[0].timeout)
        self.assertTrue(out.startswith(plugin.FENCE_OPEN))
        self.assertIn(plugin.FENCE_CLOSE, out)
        self.assertIn(query, out)
        self.assertEqual(out, self.driver.prefetch(query))
        self.assertEqual(1, len(self.transport.ops("/v1/recall")))

        mark = self.driver.mark()
        self.assertEqual("", self.driver.prefetch("short"))
        self.assertEqual([], self.driver.calls_since(mark))

        mark = self.driver.mark()
        second_query = "which maintenance window is open?"
        second = self.driver.prefetch(second_query)
        self.assertIn(second_query, second)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        self.assertEqual(2, len(self.transport.ops("/v1/recall")))
        self.assertEqual(2, provider.recall_status()["prefetch"]["cache_size"])

    def test_prefetch_negative_cache_bounds_repeated_failures(self) -> None:
        provider = self.driver.start("sess-1")
        self.transport.fail_next(
            "/v1/recall",
            CortexError("store offline", status=503, code="unavailable"),
        )
        query = "first prefetch question"
        mark = self.driver.mark()
        self.assertEqual("", self.driver.prefetch(query))
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        status = provider.recall_status()
        self.assertEqual(1, status["prefetch"]["failures"])
        self.assertEqual("server_error", status["state"])
        self.assertEqual("closed", status["circuit_state"])

        mark = self.driver.mark()
        self.assertEqual("", self.driver.prefetch(query))
        self.assertEqual([], self.driver.calls_since(mark))

        mark = self.driver.mark()
        other = "second prefetch question"
        self.assertIn(other, self.driver.prefetch(other))
        self.assertEqual(["POST /v1/recall"], self._routes(self.driver.calls_since(mark)))
        self.assertEqual(2, len(self.transport.ops("/v1/recall")))

    def test_queue_prefetch_is_single_flight_and_stops_on_open_circuit(self) -> None:
        provider = self.driver.start("sess-1")
        mark = self.driver.mark()
        self.driver.queue_prefetch("first queued prefetch question")
        self.driver.queue_prefetch("second queued prefetch question")
        self.assertEqual(1, len(self.driver.spawner.jobs))
        self.assertEqual([], self.driver.calls_since(mark))
        self.driver.drain()
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        self.assertEqual("first queued prefetch question", (calls[0].body or {})["query"])
        self.assertEqual(0, provider.recall_status()["prefetch"]["inflight"])

        jobs = len(self.driver.spawner.jobs)
        mark = self.driver.mark()
        self.driver.queue_prefetch("first queued prefetch question")
        self.driver.drain()
        self.assertEqual(jobs, len(self.driver.spawner.jobs))
        self.assertEqual([], self.driver.calls_since(mark))

        self.transport.fail(
            "/v1/recall",
            urllib.error.URLError(ConnectionRefusedError(111, "refused")),
        )
        mark = self.driver.mark()
        self.driver.queue_prefetch("third queued prefetch question")
        self.driver.drain()
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        self.assertTrue(provider._bind_client().is_circuit_open())

        jobs = len(self.driver.spawner.jobs)
        mark = self.driver.mark()
        self.driver.queue_prefetch("fourth queued prefetch question")
        self.driver.drain()
        self.assertEqual(jobs, len(self.driver.spawner.jobs))
        self.assertEqual([], self.driver.calls_since(mark))


class TestCircuitBreakerLifecycle(ProviderDriverTest):
    def test_tight_prefetch_timeout_keeps_breaker_closed(self) -> None:
        provider = self.driver.start("sess-1")
        self.transport.fail_next(
            "/v1/recall",
            urllib.error.URLError(TimeoutError("timed out")),
        )
        query = "when do releases train leave?"
        mark = self.driver.mark()
        self.assertEqual("", self.driver.prefetch(query))
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        self.assertEqual(plugin.PREFETCH_TIMEOUT_S, calls[0].timeout)
        client = provider._bind_client()
        self.assertFalse(client.is_circuit_open())
        status = client.circuit_status()
        self.assertEqual("closed", status["circuit_state"])
        self.assertEqual(0, status["consecutive_failures"])
        self.assertEqual("timeout", status["last_error_code"])
        recalled = provider.recall_status()
        self.assertEqual("timeout", recalled["last_error_code"])
        self.assertEqual("closed", recalled["circuit_state"])

        mark = self.driver.mark()
        self.assertEqual("", self.driver.prefetch(query))
        self.assertEqual([], self.driver.calls_since(mark))

        self.transport.respond(
            "/v1/recall",
            {
                "status": "ok",
                "items": [{"id": "ev_1", "text": "Tuesday release"}],
            },
        )
        mark = self.driver.mark()
        result = provider.recall("explicit full budget question")
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        self.assertEqual(20.0, calls[0].timeout)
        self.assertEqual("Tuesday release", result["items"][0]["text"])
        self.assertFalse(client.is_circuit_open())
        self.assertEqual("closed", client.circuit_status()["circuit_state"])

    def test_connection_refused_opens_breaker_and_suppresses_calls(self) -> None:
        provider = self.driver.start("sess-1")
        self.transport.fail(
            "/v1/recall",
            urllib.error.URLError(ConnectionRefusedError(111, "refused")),
        )
        query = "when do releases train leave?"
        mark = self.driver.mark()
        self.assertEqual("", self.driver.prefetch(query))
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        client = provider._bind_client()
        self.assertTrue(client.is_circuit_open())
        status = client.circuit_status()
        self.assertEqual("open", status["circuit_state"])
        self.assertEqual(1, status["consecutive_failures"])
        self.assertEqual("unreachable", status["last_error_code"])
        self.assertIs(False, status["daemon_reachable"])
        self.assertTrue(status["circuit_open_until"].endswith("Z"))
        self.assertGreaterEqual(status["circuit_retry_in_s"], 25)
        self.assertLessEqual(status["circuit_retry_in_s"], 30)
        recalled = provider.recall_status()
        self.assertEqual("open", recalled["circuit_state"])
        self.assertEqual("unreachable", recalled["state"])
        self.assertEqual(1, recalled["prefetch"]["failures"])

        mark = self.driver.mark()
        jobs = len(self.driver.spawner.jobs)
        self.assertEqual("", self.driver.prefetch(query))
        self.assertEqual("", self.driver.prefetch("another distinct question"))
        self.driver.queue_prefetch("third distinct question while open")
        self.driver.drain()
        self.assertEqual([], self.driver.calls_since(mark))
        self.assertEqual(jobs, len(self.driver.spawner.jobs))

        with self.assertRaises(CortexError) as caught:
            provider.recall("explicit while open")
        self.assertEqual("circuit_open", caught.exception.code)
        self.assertIn("last error:", str(caught.exception))
        payload = json.loads(
            provider.handle_tool_call("cortex_recall", {"query": "tool while open"})
        )
        self.assertIs(False, payload["success"])
        self.assertEqual("circuit_open", payload["code"])
        self.assertEqual([], self.driver.calls_since(mark))

    def test_half_open_probe_is_single_bounded_and_backoff_progresses(self) -> None:
        provider = self.driver.start("sess-1")
        client = provider._bind_client()
        self.transport.fail(
            "/v1/recall",
            urllib.error.URLError(ConnectionRefusedError(111, "refused")),
        )
        self.assertEqual("", self.driver.prefetch("open the breaker now?"))
        self.assertTrue(client.is_circuit_open())

        client._circuit_open_until = 0.0
        self.assertEqual("half_open", client.circuit_status()["circuit_state"])
        self.transport.recover("/v1/recall")
        self.transport.respond("/health", {"status": "ok"})
        self.transport.respond(
            "/v1/recall",
            {
                "status": "ok",
                "items": [{"id": "ev_recovered", "text": "Recovered guidance"}],
            },
        )
        mark = self.driver.mark()
        result = provider.recall("recovered query")
        calls = self.driver.calls_since(mark)
        self.assertEqual(["GET /health", "POST /v1/recall"], self._routes(calls))
        self.assertEqual(client_module.CIRCUIT_PROBE_TIMEOUT_S, calls[0].timeout)
        self.assertEqual(20.0, calls[1].timeout)
        self.assertEqual("Recovered guidance", result["items"][0]["text"])
        status = client.circuit_status()
        self.assertEqual("closed", status["circuit_state"])
        self.assertEqual(0, status["consecutive_failures"])
        self.assertIs(True, status["daemon_reachable"])

        # Fail the next half-open probe: it re-opens at 60 s and never reaches
        # the queued POST recall (one transport call, bounded).
        self.transport.fail_next(
            "/v1/recall",
            urllib.error.URLError(ConnectionRefusedError(111, "refused")),
        )
        with self.assertRaises(CortexError) as reopened:
            provider.recall("open again")
        self.assertEqual("unreachable", reopened.exception.code)
        self.assertTrue(client.is_circuit_open())
        client._circuit_open_until = 0.0
        self.transport.fail_next(
            "/health",
            urllib.error.URLError(ConnectionRefusedError(111, "refused")),
        )
        mark = self.driver.mark()
        with self.assertRaises(CortexError) as probe_failed:
            provider.recall("probe fails")
        self.assertEqual("circuit_open", probe_failed.exception.code)
        self.assertEqual(["GET /health"], self._routes(self.driver.calls_since(mark)))
        status = client.circuit_status()
        self.assertEqual("open", status["circuit_state"])
        self.assertEqual(2, status["consecutive_failures"])
        self.assertGreaterEqual(status["circuit_retry_in_s"], 55)
        self.assertLessEqual(status["circuit_retry_in_s"], 60)

        client._circuit_open_until = 0.0
        mark = self.driver.mark()
        result = provider.recall("final recovery")
        self.assertEqual(
            ["GET /health", "POST /v1/recall"], self._routes(self.driver.calls_since(mark))
        )
        self.assertEqual("Recovered guidance", result["items"][0]["text"])
        status = client.circuit_status()
        self.assertEqual("closed", status["circuit_state"])
        self.assertEqual(0, status["consecutive_failures"])

    def test_http_status_failure_stays_closed_and_latches_read_only(self) -> None:
        self.transport.fail_next(
            "/v1/record",
            CortexError("role cannot write", status=403, code="insufficient_role"),
        )
        provider = self.driver.start("sess-1")
        self.driver.sync_turn("first turn", "recorded first")
        self.assertEqual(1, len(self.transport.ops("/v1/record")))
        client = provider._bind_client()
        status = client.circuit_status()
        self.assertEqual("closed", status["circuit_state"])
        self.assertEqual(0, status["consecutive_failures"])
        self.assertIs(True, status["daemon_reachable"])

        mark = self.driver.mark()
        jobs = len(self.driver.spawner.jobs)
        self.driver.sync_turn("second turn", "recorded second")
        self.assertEqual([], self.driver.calls_since(mark))
        self.assertEqual(jobs, len(self.driver.spawner.jobs))
        recalled = provider.recall_status()
        self.assertTrue(recalled["read_only"])
        self.assertIs(False, recalled["sync_turns"])
        self.assertEqual(1, len(self.transport.ops("/v1/record")))


class TestRestartLifecycle(ProviderDriverTest):
    def test_checkpoint_ledger_survives_restart_without_duplicate_write(self) -> None:
        provider = self.driver.start("sess-1", parent_session_id="parent-0")
        messages = [
            {"role": "system", "content": "SYSTEM_ONLY_MARKER"},
            {
                "role": "user",
                "content": "We chose TUESDAY_RELEASE for the train.",
            },
            {
                "role": "assistant",
                "content": [{"type": "text", "text": "Confirmed TUESDAY_RELEASE."}],
            },
            {"role": "tool", "content": "RAW_TOOL_MARKER checkpoint tool"},
        ]
        mark = self.driver.mark()
        line1 = self.driver.checkpoint(messages, require_checkpoint=True)
        self.assertIn("ckpt_", line1)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/record"], self._routes(calls))
        body = calls[0].body or {}
        self.assertEqual("hermes_checkpoint", body["source_class"])
        self.assertEqual("sess-1", body["metadata"]["session_id"])
        self.assertEqual("parent-0", body["metadata"]["parent_session_id"])
        self.assertEqual(2, body["metadata"]["message_count"])
        self.assertIn("TUESDAY_RELEASE", body["content"])
        self.assertNotIn("RAW_TOOL_MARKER", json.dumps(body))
        self.assertNotIn("SYSTEM_ONLY_MARKER", json.dumps(body))
        ledger_path = self.home / "cortex" / "checkpoints.json"
        ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        self.assertEqual(1, len(ledger["entries"]))

        mark = self.driver.mark()
        line2 = self.driver.checkpoint(messages, require_checkpoint=True)
        self.assertEqual(line1, line2)
        self.assertEqual([], self.driver.calls_since(mark))

        mark = self.driver.mark()
        self.driver.restart("sess-1", resumed=True)
        self.assertEqual([], self.driver.calls_since(mark))
        provider = self.driver.provider
        mark = self.driver.mark()
        line3 = self.driver.checkpoint(messages, require_checkpoint=True)
        self.assertEqual(line1, line3)
        self.assertEqual([], self.driver.calls_since(mark))

        new_messages = [
            {"role": "user", "content": "A later fact: WEDNESDAY_REVIEW."},
            {"role": "assistant", "content": "Recorded WEDNESDAY_REVIEW."},
        ]
        mark = self.driver.mark()
        line4 = self.driver.checkpoint(new_messages, require_checkpoint=True)
        self.assertIn("ckpt_", line4)
        self.assertNotEqual(line1, line4)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/record"], self._routes(calls))
        self.assertEqual("sess-1", (calls[0].body or {})["metadata"]["session_id"])
        ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
        self.assertEqual(2, len(ledger["entries"]))
        self.assertEqual("sess-1", provider._session_id)

    def test_restart_clears_ephemeral_prefetch_cache_and_breaker_state(self) -> None:
        provider = self.driver.start("sess-1")
        query = "what happens after a provider restart?"
        mark = self.driver.mark()
        first = self.driver.prefetch(query)
        self.assertIn(query, first)
        self.assertEqual(["POST /v1/recall"], self._routes(self.driver.calls_since(mark)))
        mark = self.driver.mark()
        self.assertEqual(first, self.driver.prefetch(query))
        self.assertEqual([], self.driver.calls_since(mark))

        self.transport.fail(
            "/v1/recall",
            urllib.error.URLError(ConnectionRefusedError(111, "refused")),
        )
        mark = self.driver.mark()
        self.assertEqual("", self.driver.prefetch("open breaker before restart"))
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        old_client = provider._bind_client()
        self.assertTrue(old_client.is_circuit_open())

        mark = self.driver.mark()
        self.driver.restart("sess-1", resumed=True)
        self.assertEqual([], self.driver.calls_since(mark))
        provider = self.driver.provider
        new_client = provider._bind_client()
        self.assertIsNot(old_client, new_client)
        self.assertTrue(old_client.is_circuit_open())
        self.assertFalse(new_client.is_circuit_open())
        status = new_client.circuit_status()
        self.assertEqual("closed", status["circuit_state"])
        self.assertEqual(0, status["consecutive_failures"])
        self.assertEqual(0, len(provider._prefetch_cache))

        self.transport.recover("/v1/recall")
        mark = self.driver.mark()
        second = self.driver.prefetch(query)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        self.assertIn(query, second)
        self.assertFalse(new_client.is_circuit_open())
        self.assertEqual("closed", new_client.circuit_status()["circuit_state"])


# ---------------------------------------------------------------------------
# Wave 54 §6.1 — shared camelCase continuity contract over the Hermes provider
# ---------------------------------------------------------------------------

A23_SCHEMA = plugin.CONTINUITY_SCHEMA
A23_NOW = 1_800_000_000_000
A23_SCOPE = "scope-workshop"
A23_SESSION = "sess_p54_v1_workshop"
A23_HANDBOOK_HASH = (
    "b7a1c2d3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1"
)
A23_GRANT_HASH = (
    "c8d9e0f1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9"
)
A23_BASE_SOURCE_REFS = [
    {
        "scopeId": A23_SCOPE,
        "evidenceId": "ev_handbook_workshop_hours",
        "contentHash": A23_HANDBOOK_HASH,
        "beliefId": "bel_workshop_default_hours",
    },
    {
        "scopeId": A23_SCOPE,
        "evidenceId": "ev_grant_project_a_four_hours",
        "contentHash": A23_GRANT_HASH,
        "beliefId": "bel_project_a_grant",
    },
]
A23_BASE_CHECKPOINT = {
    "schema": A23_SCHEMA,
    "checkpointId": "chk_p54_0001",
    "scopeId": A23_SCOPE,
    "sessionId": A23_SESSION,
    "turnId": "turn_p54_0001",
    "sender": "alice",
    "recipient": "bob",
    "sequence": 1,
    "priorSequence": 0,
    "sourceRefs": A23_BASE_SOURCE_REFS,
    "unresolvedSettings": ["workshop.project_b_allocation"],
    "lastAcknowledgedRevision": None,
    "actor": "alice",
    "createdAt": A23_NOW - 10_000,
    "captureCommitment": None,
    "signature": (
        "d72c9d51894ca52429dd619fad63d2ef0dd0a9659924c815b78a692bc0fc1839"
        "11b0d02236871dcf58ab1535e1d09a3bfa61e0dc254d6ef402c67f8a21c3820b"
    ),
}
A23_FOLLOWUP_CHECKPOINT = {
    "schema": A23_SCHEMA,
    "checkpointId": "chk_p54_0002",
    "scopeId": A23_SCOPE,
    "sessionId": A23_SESSION,
    "turnId": "turn_p54_0002",
    "sender": "alice",
    "recipient": "bob",
    "sequence": 2,
    "priorSequence": 1,
    "sourceRefs": [copy.deepcopy(A23_BASE_SOURCE_REFS[1])],
    "unresolvedSettings": ["workshop.project_a_allowance"],
    "lastAcknowledgedRevision": 1,
    "actor": "alice",
    "createdAt": A23_NOW - 1_000,
    "captureCommitment": None,
    "signature": (
        "10e41b1efbbfb12e4ae507e0a53ef2e78925e90c399401aea1216185815236a2"
        "7be825b4b3f74828464c79c23bb6be391e6e2737933e2725a8cf3cd38db16404"
    ),
}
A23_BASE_ACK = {
    "schema": A23_SCHEMA,
    "key": "c313b547b771fe756f3fa05d25e1411107184b2c105432983f7aceae7edd79fa",
    "scopeId": A23_SCOPE,
    "sessionId": A23_SESSION,
    "turnId": "turn_p54_0001",
    "sender": "alice",
    "recipient": "bob",
    "sequence": 1,
    "revision": 1,
    "contentHash": (
        "e5134d5e4c5ea9b5be8dee1e30f37ad511ea9af0220b0b78c753e74edbfebbc6"
    ),
    "acceptedAt": A23_NOW,
}
A23_CAPABILITIES_V1 = {
    "schema": A23_SCHEMA,
    "events": list(plugin.CONTINUITY_EVENT_TYPES),
    "capture": True,
    "maxRevalidationCheckpoints": 32,
}


def _a23_canonical(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _a23_sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def a23_dedupe_key(checkpoint: Dict[str, Any]) -> str:
    return _a23_sha(
        _a23_canonical(
            {
                "issuer": checkpoint["sender"],
                "scopeId": checkpoint["scopeId"],
                "sessionId": checkpoint["sessionId"],
                "turnId": checkpoint["turnId"],
            }
        )
    )


def a23_content_hash(checkpoint: Dict[str, Any]) -> str:
    body = {key: value for key, value in checkpoint.items() if key != "signature"}
    return _a23_sha(_a23_canonical(body))


def a23_append_request(checkpoint: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    return {
        "schema": A23_SCHEMA,
        "checkpoint": copy.deepcopy(checkpoint or A23_BASE_CHECKPOINT),
    }


def a23_capture_checkpoint() -> Dict[str, Any]:
    return {
        "schema": A23_SCHEMA,
        "checkpointId": "chk_p54_capture",
        "scopeId": A23_SCOPE,
        "sessionId": "sess_p54_capture",
        "turnId": "turn_p54_capture",
        "sender": "alice",
        "recipient": "bob",
        "sequence": 1,
        "priorSequence": 0,
        "sourceRefs": [copy.deepcopy(A23_BASE_SOURCE_REFS[0])],
        "unresolvedSettings": [],
        "lastAcknowledgedRevision": None,
        "actor": "alice",
        "createdAt": A23_NOW - 5_000,
        "captureCommitment": (
            "9539a2209c528cdffa59248fe3251edb3c7e0a108b0b37015cba11092e3ab2ef"
        ),
        "capture": {
            "kind": "tool-output",
            "text": "reserve workshop four hours for project-a",
            "consent": True,
            "expiresAt": A23_NOW + 50_000,
        },
        "signature": "c" * 128,
    }


def a23_resume_request(
    *,
    session_id: str = A23_SESSION,
    cursor: Optional[Dict[str, Any]] = None,
    now: int = A23_NOW,
) -> Dict[str, Any]:
    return {
        "schema": A23_SCHEMA,
        "scopeId": A23_SCOPE,
        "sessionId": session_id,
        "principal": "bob",
        "recipient": "bob",
        "cursor": copy.deepcopy(cursor),
        "now": now,
    }


def a23_ack_request(
    *,
    revision: int = 1,
    delivered: bool = True,
    now: int = A23_NOW,
) -> Dict[str, Any]:
    return {
        "schema": A23_SCHEMA,
        "scopeId": A23_SCOPE,
        "sessionId": A23_SESSION,
        "principal": "bob",
        "recipient": "bob",
        "revision": revision,
        "delivered": delivered,
        "now": now,
    }


def a23_feedback_request() -> Dict[str, Any]:
    return {
        "schema": A23_SCHEMA,
        "principal": "bob",
        "event": {
            "schema": A23_SCHEMA,
            "scopeId": A23_SCOPE,
            "sessionId": A23_SESSION,
            "turnId": "turn_p54_0002",
            "issuer": "bob",
            "kind": "outdated",
            "target": copy.deepcopy(A23_BASE_SOURCE_REFS[1]),
            "createdAt": A23_NOW - 500,
        },
    }


def _a23_rejected(code: str, message: str, retryable: bool = False, **details: Any) -> Dict[str, Any]:
    outcome: Dict[str, Any] = {
        "status": "rejected",
        "code": code,
        "message": message,
        "retryable": retryable,
    }
    if details:
        outcome["details"] = details
    return outcome


def _a23_unsupported(reason: str, received_schema: Optional[str] = None) -> Dict[str, Any]:
    outcome: Dict[str, Any] = {
        "status": "unsupported",
        "reason": reason,
        "supportedSchema": A23_SCHEMA,
    }
    if received_schema is not None:
        outcome["receivedSchema"] = received_schema
    return outcome


def assert_camel_case_wire(test: unittest.TestCase, value: Any, path: str = "$") -> None:
    if isinstance(value, dict):
        for key, child in value.items():
            test.assertRegex(
                key,
                r"^[A-Za-z][A-Za-z0-9]*$",
                f"non-camelCase wire key at {path}: {key!r}",
            )
            assert_camel_case_wire(test, child, f"{path}.{key}")
    elif isinstance(value, list):
        for index, child in enumerate(value):
            assert_camel_case_wire(test, child, f"{path}[{index}]")


class ContractContinuityBackend:
    """Pure in-memory contract double for the six camelCase transport methods."""

    def __init__(
        self,
        *,
        now: Any = A23_NOW,
        grants: Optional[Dict[str, List[str]]] = None,
    ) -> None:
        self._now = now
        self.grants: Dict[str, set] = {
            scope: set(principals) for scope, principals in (grants or {}).items()
        }
        self.calls: List[tuple] = []
        self.streams: Dict[tuple, Dict[str, Any]] = {}
        self.acks: Dict[str, Dict[str, Any]] = {}
        self.cursors: Dict[tuple, Dict[str, Any]] = {}
        self.feedbacks: Dict[str, Dict[str, Any]] = {}
        self.capabilities_outcome: Optional[Dict[str, Any]] = None
        self.interrupt_after_commit = False

    def _clock(self) -> int:
        return int(self._now()) if callable(self._now) else int(self._now)

    def mark(self) -> int:
        return len(self.calls)

    def calls_since(self, mark: int) -> List[tuple]:
        return self.calls[mark:]

    def stored_checkpoints(self) -> List[Dict[str, Any]]:
        return [
            entry
            for stream in self.streams.values()
            for entry in stream["entries"]
        ]

    def grant(self, scope: str, principal: str) -> None:
        self.grants.setdefault(scope, set()).add(principal)

    def revoke(self, scope: str, principal: str) -> None:
        self.grants.setdefault(scope, set()).discard(principal)

    def _record(self, method: str, payload: Any) -> None:
        self.calls.append((method, copy.deepcopy(payload)))

    def capabilities(self) -> Dict[str, Any]:
        self._record("capabilities", None)
        if self.capabilities_outcome is not None:
            return copy.deepcopy(self.capabilities_outcome)
        return {"status": "ok", "capabilities": copy.deepcopy(A23_CAPABILITIES_V1)}

    def append(self, request: Dict[str, Any]) -> Dict[str, Any]:
        self._record("append", request)
        checkpoint = copy.deepcopy(request["checkpoint"])
        scope = checkpoint["scopeId"]
        reactor = self.grants.get(scope, set())
        if checkpoint["sender"] not in reactor:
            return _a23_rejected(
                "continuity.unauthorized",
                "sender lacks a current grant in this scope",
            )
        if checkpoint["recipient"] not in reactor:
            return _a23_rejected(
                "continuity.wrong_recipient",
                "recipient lacks a current grant in this scope",
            )
        accepted_at = self._clock()
        capture = checkpoint.get("capture")
        if isinstance(capture, dict) and capture["expiresAt"] <= accepted_at:
            return _a23_rejected(
                "continuity.capture_expired",
                "optional capture has already expired",
            )
        key = a23_dedupe_key(checkpoint)
        content_hash = a23_content_hash(checkpoint)
        existing = self.acks.get(key)
        if existing is not None:
            if existing["contentHash"] == content_hash:
                return {
                    "status": "ok",
                    "result": {
                        "ack": copy.deepcopy(existing["ack"]),
                        "duplicate": True,
                    },
                }
            return _a23_rejected(
                "continuity.payload_conflict",
                "same append key was already accepted with a different payload",
                key=key,
            )
        stream_key = (scope, checkpoint["sessionId"])
        stream = self.streams.setdefault(
            stream_key, {"headRevision": 0, "headSequence": 0, "entries": []}
        )
        if checkpoint["priorSequence"] != stream["headSequence"]:
            return _a23_rejected(
                "continuity.sequence_conflict",
                "checkpoint priorSequence does not match the stream head",
                expectedPriorSequence=stream["headSequence"],
                priorSequence=checkpoint["priorSequence"],
            )
        revision = stream["headRevision"] + 1
        ack = {
            "schema": A23_SCHEMA,
            "key": key,
            "scopeId": scope,
            "sessionId": checkpoint["sessionId"],
            "turnId": checkpoint["turnId"],
            "sender": checkpoint["sender"],
            "recipient": checkpoint["recipient"],
            "sequence": checkpoint["sequence"],
            "revision": revision,
            "contentHash": content_hash,
            "acceptedAt": accepted_at,
        }
        stream["entries"].append(
            {
                "revision": revision,
                "key": key,
                "contentHash": content_hash,
                "checkpoint": checkpoint,
            }
        )
        stream["headRevision"] = revision
        stream["headSequence"] = checkpoint["sequence"]
        self.acks[key] = {
            "contentHash": content_hash,
            "ack": copy.deepcopy(ack),
        }
        if self.interrupt_after_commit:
            self.interrupt_after_commit = False
            return _a23_rejected(
                "continuity.interrupted",
                "acknowledgment lost after commit; retry the same key safely",
                True,
                key=key,
                committedRevision=revision,
            )
        return {
            "status": "ok",
            "result": {"ack": copy.deepcopy(ack), "duplicate": False},
        }

    def resume(self, request: Dict[str, Any]) -> Dict[str, Any]:
        self._record("resume", request)
        scope = request["scopeId"]
        session_id = request["sessionId"]
        recipient = request["recipient"]
        if (
            request["principal"] != recipient
            or request["principal"] not in self.grants.get(scope, set())
        ):
            return _a23_rejected(
                "continuity.wrong_recipient",
                "caller is not the authorized recipient in this scope",
            )
        stream = self.streams.get((scope, session_id))
        head_revision = stream["headRevision"] if stream else 0
        stored_cursor = self.cursors.get((scope, session_id, recipient))
        request_cursor = request.get("cursor")
        reason: Optional[str] = None
        if not request_cursor:
            reason = "missing_cursor"
        elif request_cursor["revision"] > head_revision:
            reason = "cursor_ahead"
        elif (
            request["now"] < request_cursor["verifiedAt"]
            or request["now"] - request_cursor["verifiedAt"] > 300_000
        ):
            reason = "stale_cursor"
        start_revision = (
            request_cursor["revision"]
            if reason not in {"missing_cursor", "cursor_ahead"}
            else 0
        )
        visible = (
            [
                entry
                for entry in stream["entries"]
                if entry["checkpoint"]["recipient"] == recipient
                and entry["revision"] > start_revision
            ]
            if stream
            else []
        )
        max_revalidation = 32
        truncated = len(visible) > max_revalidation
        checkpoints: List[Dict[str, Any]] = []
        for entry in visible[:max_revalidation]:
            checkpoint = copy.deepcopy(entry["checkpoint"])
            capture = checkpoint.get("capture")
            if isinstance(capture, dict) and capture["expiresAt"] <= request["now"]:
                checkpoint.pop("capture", None)
            checkpoints.append(checkpoint)
        unresolved: List[str] = []
        for checkpoint in checkpoints:
            for setting in checkpoint.get("unresolvedSettings", []):
                if setting not in unresolved:
                    unresolved.append(setting)
        revalidation = (
            {"required": True, "reason": reason, "bounded": True}
            if reason is not None
            else {"required": False, "bounded": False}
        )
        return {
            "status": "ok",
            "result": {
                "schema": A23_SCHEMA,
                "scopeId": scope,
                "sessionId": session_id,
                "recipient": recipient,
                "headRevision": head_revision,
                "acknowledgedRevision": (
                    stored_cursor["revision"] if stored_cursor else 0
                ),
                "acknowledgedCursor": (
                    copy.deepcopy(stored_cursor) if stored_cursor else None
                ),
                "revalidation": revalidation,
                "truncated": truncated,
                "checkpoints": checkpoints,
                "unresolvedSettings": unresolved,
            },
        }

    def acknowledge(self, request: Dict[str, Any]) -> Dict[str, Any]:
        self._record("acknowledge", request)
        scope = request["scopeId"]
        session_id = request["sessionId"]
        recipient = request["recipient"]
        if (
            request["principal"] != recipient
            or request["principal"] not in self.grants.get(scope, set())
        ):
            return _a23_rejected(
                "continuity.wrong_recipient",
                "caller is not the authorized recipient in this scope",
            )
        if request["delivered"] is not True:
            return _a23_rejected(
                "continuity.not_delivered",
                "a cursor advances only after delivery",
                True,
            )
        stream = self.streams.get((scope, session_id))
        head_revision = stream["headRevision"] if stream else 0
        if request["revision"] > head_revision:
            return _a23_rejected(
                "continuity.unknown_revision",
                "acknowledged revision is ahead of the stream head",
                headRevision=head_revision,
            )
        key = (scope, session_id, recipient)
        current = self.cursors.get(key)
        if current is not None and request["revision"] <= current["revision"]:
            return {
                "status": "ok",
                "result": {
                    "schema": A23_SCHEMA,
                    "scopeId": scope,
                    "sessionId": session_id,
                    "recipient": recipient,
                    "revision": current["revision"],
                    "advanced": False,
                    "cursor": copy.deepcopy(current),
                },
            }
        cursor = {"revision": request["revision"], "verifiedAt": request["now"]}
        self.cursors[key] = copy.deepcopy(cursor)
        return {
            "status": "ok",
            "result": {
                "schema": A23_SCHEMA,
                "scopeId": scope,
                "sessionId": session_id,
                "recipient": recipient,
                "revision": cursor["revision"],
                "advanced": True,
                "cursor": cursor,
            },
        }

    def feedback(self, request: Dict[str, Any]) -> Dict[str, Any]:
        self._record("feedback", request)
        event = request["event"]
        if request["principal"] != event["issuer"]:
            return _a23_rejected(
                "continuity.unauthorized",
                "feedback principal must equal issuer",
            )
        if event["issuer"] not in self.grants.get(event["scopeId"], set()):
            return _a23_rejected(
                "continuity.unauthorized",
                "feedback issuer lacks a current grant in this scope",
            )
        key = _a23_sha(
            _a23_canonical(
                {
                    "issuer": event["issuer"],
                    "kind": event["kind"],
                    "scopeId": event["scopeId"],
                    "sessionId": event["sessionId"],
                    "turnId": event["turnId"],
                }
            )
        )
        content_hash = a23_content_hash(event)
        existing = self.feedbacks.get(key)
        if existing is not None:
            if existing["contentHash"] != content_hash:
                return _a23_rejected(
                    "continuity.payload_conflict",
                    "same feedback key was already accepted with a different payload",
                    key=key,
                )
            review_id = existing.get("reviewId")
            result: Dict[str, Any] = {
                "schema": A23_SCHEMA,
                "key": key,
                "duplicate": True,
                "kind": event["kind"],
                "reviewOpened": review_id is not None,
                "standingChanged": False,
            }
            if review_id is not None:
                result["reviewId"] = review_id
            return {"status": "ok", "result": result}
        review_id = (
            f"review_{content_hash[:16]}" if event["kind"] == "outdated" else None
        )
        self.feedbacks[key] = {
            "contentHash": content_hash,
            "reviewId": review_id,
        }
        result = {
            "schema": A23_SCHEMA,
            "key": key,
            "duplicate": False,
            "kind": event["kind"],
            "reviewOpened": review_id is not None,
            "standingChanged": False,
        }
        if review_id is not None:
            result["reviewId"] = review_id
        return {"status": "ok", "result": result}

    def deleteCapture(self, request: Dict[str, Any]) -> Dict[str, Any]:
        self._record("deleteCapture", request)
        scope = request["scopeId"]
        sender = request["sender"]
        if (
            request["sender"] != request["principal"]
            or sender not in self.grants.get(scope, set())
        ):
            return _a23_rejected(
                "continuity.unauthorized",
                "capture deletion requires the sender principal with a grant",
            )
        stream = self.streams.get((scope, request["sessionId"]))
        entry = None
        if stream:
            for candidate in stream["entries"]:
                checkpoint = candidate["checkpoint"]
                if (
                    checkpoint["turnId"] == request["turnId"]
                    and checkpoint["sender"] == sender
                ):
                    entry = candidate
                    break
        if entry is None:
            return _a23_rejected(
                "continuity.unknown_checkpoint",
                "checkpoint was not found in this stream",
            )
        checkpoint = entry["checkpoint"]
        deleted = isinstance(checkpoint.get("capture"), dict)
        checkpoint.pop("capture", None)
        return {
            "status": "ok",
            "result": {
                "schema": A23_SCHEMA,
                "scopeId": scope,
                "sessionId": request["sessionId"],
                "turnId": request["turnId"],
                "sender": sender,
                "deleted": deleted,
            },
        }


class AsyncContinuityBackend:
    """Async wrapper over the contract double (proves awaitable injection)."""

    def __init__(self, inner: ContractContinuityBackend) -> None:
        self.inner = inner

    async def capabilities(self) -> Dict[str, Any]:
        return self.inner.capabilities()

    async def append(self, request: Dict[str, Any]) -> Dict[str, Any]:
        return self.inner.append(request)

    async def resume(self, request: Dict[str, Any]) -> Dict[str, Any]:
        return self.inner.resume(request)

    async def acknowledge(self, request: Dict[str, Any]) -> Dict[str, Any]:
        return self.inner.acknowledge(request)

    async def feedback(self, request: Dict[str, Any]) -> Dict[str, Any]:
        return self.inner.feedback(request)

    async def deleteCapture(self, request: Dict[str, Any]) -> Dict[str, Any]:
        return self.inner.deleteCapture(request)


class ContinuityProviderDriverTest(ProviderDriverTest):
    def start_continuity(
        self,
        transport: Any,
        *,
        session_id: str = A23_SESSION,
        auto_resume: bool = True,
        now_box: Optional[Dict[str, int]] = None,
        **kwargs: Any,
    ) -> Any:
        if now_box is None:
            now_box = {"now": A23_NOW}
        init = {
            "agent_identity": "bob",
            "user_id": "bob",
            "continuity_scope_id": A23_SCOPE,
            "continuity_principal": "bob",
            "continuity_recipient": "bob",
            "continuity_now": lambda: now_box["now"],
            "continuity_auto_resume": auto_resume,
            "continuity_transport": transport,
        }
        init.update(kwargs)
        return self.driver.start(session_id, **init)


class TestContinuityWireProtocol(ContinuityProviderDriverTest):
    def test_sync_injected_transport_matches_exact_camel_case_wire_contract(self) -> None:
        backend = ContractContinuityBackend(
            grants={A23_SCOPE: ["alice", "bob"]}
        )
        provider = self.start_continuity(backend, auto_resume=False)
        self.assertEqual([], backend.calls)
        self.assertEqual([], self.transport.calls)

        append_req = a23_append_request()
        first = provider.continuity_append(append_req)
        self.assertEqual(
            {
                "status": "ok",
                "result": {"ack": A23_BASE_ACK, "duplicate": False},
            },
            first,
        )
        self.assertEqual([("append", append_req)], backend.calls)
        self.assertEqual(append_req, backend.calls[0][1])
        assert_camel_case_wire(self, append_req)
        assert_camel_case_wire(self, first)

        replay = provider.continuity_append(copy.deepcopy(append_req))
        self.assertEqual(
            {
                "status": "ok",
                "result": {"ack": A23_BASE_ACK, "duplicate": True},
            },
            replay,
        )
        self.assertEqual(1, len(backend.stored_checkpoints()))

        changed = copy.deepcopy(A23_BASE_CHECKPOINT)
        changed["unresolvedSettings"] = [
            "workshop.project_b_allocation",
            "workshop.review_after_correction",
        ]
        changed["signature"] = "b" * 128
        conflict = provider.continuity_append(
            {"schema": A23_SCHEMA, "checkpoint": changed}
        )
        self.assertEqual("rejected", conflict["status"])
        self.assertEqual("continuity.payload_conflict", conflict["code"])
        self.assertIs(False, conflict["retryable"])
        self.assertEqual(A23_BASE_ACK["key"], conflict["details"]["key"])
        self.assertEqual(1, len(backend.stored_checkpoints()))

        follow_req = a23_append_request(A23_FOLLOWUP_CHECKPOINT)
        follow = provider.continuity_append(follow_req)
        self.assertEqual("ok", follow["status"])
        self.assertIs(False, follow["result"]["duplicate"])
        self.assertEqual(2, follow["result"]["ack"]["revision"])
        self.assertEqual(A23_FOLLOWUP_CHECKPOINT["turnId"], follow["result"]["ack"]["turnId"])

        capabilities = provider.continuity_capabilities()
        self.assertEqual(
            {"status": "ok", "capabilities": A23_CAPABILITIES_V1},
            capabilities,
        )
        self.assertEqual("capabilities", backend.calls[-1][0])
        self.assertIsNone(backend.calls[-1][1])

        resume_req = a23_resume_request(
            cursor={"revision": 1, "verifiedAt": A23_NOW - 1_000}
        )
        resumed = provider.continuity_resume(resume_req)
        self.assertEqual("ok", resumed["status"])
        self.assertEqual(A23_FOLLOWUP_CHECKPOINT, resumed["result"]["checkpoints"][0])
        self.assertEqual(1, len(resumed["result"]["checkpoints"]))
        self.assertEqual(
            {"required": False, "bounded": False},
            resumed["result"]["revalidation"],
        )
        self.assertEqual(["workshop.project_a_allowance"], resumed["result"]["unresolvedSettings"])
        self.assertEqual(("resume", resume_req), backend.calls[-1])

        not_delivered = provider.continuity_acknowledge(
            a23_ack_request(revision=1, delivered=False)
        )
        self.assertEqual("continuity.not_delivered", not_delivered["code"])
        self.assertIs(True, not_delivered["retryable"])
        self.assertEqual({}, backend.cursors)
        acked = provider.continuity_acknowledge(a23_ack_request(revision=1))
        self.assertEqual(
            {
                "status": "ok",
                "result": {
                    "schema": A23_SCHEMA,
                    "scopeId": A23_SCOPE,
                    "sessionId": A23_SESSION,
                    "recipient": "bob",
                    "revision": 1,
                    "advanced": True,
                    "cursor": {"revision": 1, "verifiedAt": A23_NOW},
                },
            },
            acked,
        )

        feedback_req = a23_feedback_request()
        feedback = provider.continuity_feedback(feedback_req)
        self.assertEqual("ok", feedback["status"])
        self.assertIs(True, feedback["result"]["reviewOpened"])
        self.assertIs(False, feedback["result"]["standingChanged"])
        self.assertEqual("outdated", feedback["result"]["kind"])
        self.assertTrue(feedback["result"]["reviewId"].startswith("review_"))
        feedback_replay = provider.continuity_feedback(copy.deepcopy(feedback_req))
        self.assertIs(True, feedback_replay["result"]["duplicate"])
        self.assertEqual(feedback["result"]["reviewId"], feedback_replay["result"]["reviewId"])

        provider.continuity_append(
            {"schema": A23_SCHEMA, "checkpoint": a23_capture_checkpoint()}
        )
        delete_req = {
            "schema": A23_SCHEMA,
            "scopeId": A23_SCOPE,
            "sessionId": "sess_p54_capture",
            "turnId": "turn_p54_capture",
            "sender": "alice",
            "principal": "alice",
            "now": A23_NOW,
        }
        deleted = provider.continuity_delete_capture(delete_req)
        self.assertEqual("ok", deleted["status"])
        self.assertIs(True, deleted["result"]["deleted"])
        self.assertEqual(("deleteCapture", delete_req), backend.calls[-1])
        deleted_again = provider.continuity_deleteCapture(delete_req)
        self.assertIs(False, deleted_again["result"]["deleted"])

        for method, payload in backend.calls:
            self.assertIn(
                method,
                {
                    "capabilities",
                    "append",
                    "resume",
                    "acknowledge",
                    "feedback",
                    "deleteCapture",
                },
            )
            if payload is not None:
                assert_camel_case_wire(self, payload)
        for outcome in (first, conflict, follow, resumed, acked, feedback, deleted):
            assert_camel_case_wire(self, outcome)
        self.assertEqual([], self.transport.calls)

    def test_async_injected_transport_resolves_outside_and_inside_loop(self) -> None:
        inner = ContractContinuityBackend(grants={A23_SCOPE: ["alice", "bob"]})
        backend = AsyncContinuityBackend(inner)
        provider = self.start_continuity(backend, auto_resume=False)
        self.assertEqual([], self.transport.calls)

        caps = provider.continuity_capabilities()
        self.assertEqual(
            {"status": "ok", "capabilities": A23_CAPABILITIES_V1},
            caps,
        )
        first = provider.continuity_append(a23_append_request())
        self.assertEqual("ok", first["status"])
        self.assertIs(False, first["result"]["duplicate"])
        self.assertEqual(1, len(inner.stored_checkpoints()))

        async def drive_inside_loop() -> tuple:
            return (
                provider.continuity_capabilities(),
                provider.continuity_append(a23_append_request()),
            )

        caps_again, replayed = asyncio.run(drive_inside_loop())
        self.assertEqual(caps, caps_again)
        self.assertEqual("ok", replayed["status"])
        self.assertIs(True, replayed["result"]["duplicate"])
        self.assertEqual(A23_BASE_ACK, replayed["result"]["ack"])
        self.assertEqual(1, len(inner.stored_checkpoints()))
        self.assertEqual(2, sum(1 for method, _ in inner.calls if method == "append"))
        self.assertEqual(1, sum(1 for method, _ in inner.calls if method == "capabilities"))
        self.assertEqual([], self.transport.calls)

    def test_callable_dispatch_backend_is_injectable(self) -> None:
        calls: List[tuple] = []

        def dispatch(method: str, payload: Any) -> Dict[str, Any]:
            calls.append((method, copy.deepcopy(payload)))
            if method == "capabilities":
                return {
                    "status": "unsupported",
                    "reason": "older_daemon",
                    "supportedSchema": A23_SCHEMA,
                }
            return {
                "status": "unsupported",
                "reason": "older_daemon",
                "supportedSchema": A23_SCHEMA,
            }

        provider = self.start_continuity(dispatch, auto_resume=False)
        self.assertEqual(
            {
                "status": "unsupported",
                "reason": "older_daemon",
                "supportedSchema": A23_SCHEMA,
            },
            provider.continuity_capabilities(),
        )
        self.assertEqual([("capabilities", None)], calls)
        self.assertEqual("unsupported", provider.continuity_append(a23_append_request())["status"])
        self.assertEqual([("capabilities", None)], calls)
        self.assertEqual([], self.transport.calls)


class TestContinuityUnsupported(ContinuityProviderDriverTest):
    def test_absent_transport_is_typed_unsupported_with_zero_extra_calls(self) -> None:
        provider = self.driver.start(
            "sess-a",
            agent_identity="bob",
            user_id="bob",
            continuity_scope_id=A23_SCOPE,
            continuity_principal="bob",
            continuity_recipient="bob",
            continuity_now=lambda: A23_NOW,
        )
        expected = {
            "status": "unsupported",
            "reason": "missing_capability",
            "supportedSchema": A23_SCHEMA,
        }
        mark = self.driver.mark()
        self.assertEqual(expected, provider.continuity_capabilities())
        self.assertEqual(expected, provider.continuity_append(a23_append_request()))
        self.assertEqual(expected, provider.continuity_resume(a23_resume_request()))
        self.assertEqual(expected, provider.continuity_acknowledge(a23_ack_request()))
        self.assertEqual(expected, provider.continuity_feedback(a23_feedback_request()))
        self.assertEqual(
            expected,
            provider.continuity_delete_capture(
                {
                    "schema": A23_SCHEMA,
                    "scopeId": A23_SCOPE,
                    "sessionId": "sess_p54_capture",
                    "turnId": "turn_p54_capture",
                    "sender": "alice",
                    "principal": "alice",
                    "now": A23_NOW,
                }
            ),
        )
        self.assertEqual([], self.driver.calls_since(mark))
        self.assertIsNone(self.driver.switch("sess-b"))
        self.assertEqual([], self.driver.calls_since(mark))
        query = "which release guidance applies now?"
        self.assertIn(query, self.driver.prefetch(query))
        self.assertEqual(["POST /v1/recall"], self._routes(self.driver.calls_since(mark)))
        self.assertEqual(1, len(self.transport.ops("/v1/recall")))
        self.assertEqual(0, len(self.transport.ops("/v1/continuity/capabilities")))

    def test_old_daemon_unsupported_short_circuits_without_new_calls(self) -> None:
        old = {
            "status": "unsupported",
            "reason": "older_daemon",
            "supportedSchema": A23_SCHEMA,
        }
        backend = ContractContinuityBackend(grants={A23_SCOPE: ["alice", "bob"]})
        backend.capabilities_outcome = copy.deepcopy(old)
        provider = self.start_continuity(backend, auto_resume=True)
        self.assertEqual(old, provider.continuity_capabilities())
        self.assertEqual([("capabilities", None)], backend.calls)

        mark = self.driver.mark()
        self.assertEqual(old, provider.continuity_append(a23_append_request()))
        self.assertEqual(old, provider.continuity_resume(a23_resume_request()))
        self.assertEqual(old, provider.continuity_acknowledge(a23_ack_request()))
        self.assertEqual(old, provider.continuity_feedback(a23_feedback_request()))
        self.assertEqual(old, provider.continuity_delete_capture({"schema": A23_SCHEMA}))
        self.assertEqual(old, self.driver.switch("sess-b"))
        self.assertEqual(old, provider.last_continuity_resume)
        self.assertEqual([("capabilities", None)], backend.calls)
        self.assertEqual([], self.driver.calls_since(mark))
        self.assertEqual([], backend.stored_checkpoints())

    def test_request_schema_mismatch_and_unknown_fields_precheck_without_poisoning(self) -> None:
        backend = ContractContinuityBackend(grants={A23_SCOPE: ["alice", "bob"]})
        provider = self.start_continuity(backend, auto_resume=False)

        mismatched = a23_append_request()
        mismatched["schema"] = "cortex/continuity@0"
        outcome = provider.continuity_append(mismatched)
        self.assertEqual(
            {
                "status": "unsupported",
                "reason": "schema_mismatch",
                "supportedSchema": A23_SCHEMA,
                "receivedSchema": "cortex/continuity@0",
            },
            outcome,
        )
        self.assertEqual([], backend.calls)

        unknown = a23_append_request()
        unknown["rawToolOutput"] = "uncaptured-by-default"
        rejected = provider.continuity_append(unknown)
        self.assertEqual("continuity.invalid_request", rejected["code"])
        self.assertEqual("rawToolOutput", rejected["details"]["field"])
        self.assertIs(False, rejected["retryable"])
        self.assertEqual([], backend.calls)

        self.assertEqual(
            "continuity.invalid_request",
            provider.continuity_resume(["not-an-object"])["code"],
        )
        self.assertEqual([], backend.calls)

        valid = provider.continuity_append(a23_append_request())
        self.assertEqual("ok", valid["status"])
        self.assertIs(False, valid["result"]["duplicate"])
        self.assertEqual(1, len(backend.calls))
        self.assertEqual(1, len(backend.stored_checkpoints()))

    def test_capability_negotiation_mirrors_frozen_contract(self) -> None:
        negotiate = plugin.negotiate_continuity_capabilities
        self.assertEqual(
            A23_CAPABILITIES_V1, plugin.continuity_capabilities_v1()
        )
        for payload in (
            None,
            {},
            {"service": "cortex", "version": "2.3.1", "tools": ["recall", "record"]},
        ):
            self.assertEqual(
                {
                    "status": "unsupported",
                    "reason": "older_daemon",
                    "supportedSchema": A23_SCHEMA,
                },
                negotiate(payload),
            )
        self.assertEqual(
            {
                "status": "unsupported",
                "reason": "schema_mismatch",
                "supportedSchema": A23_SCHEMA,
                "receivedSchema": "cortex/continuity@0",
            },
            negotiate(
                {
                    "schema": "cortex/continuity@0",
                    "events": list(A23_CAPABILITIES_V1["events"]),
                    "capture": False,
                    "maxRevalidationCheckpoints": 32,
                }
            ),
        )
        for broken in (
            {"schema": A23_SCHEMA, "events": ["checkpoint.append"], "capture": True, "maxRevalidationCheckpoints": 32},
            {"schema": A23_SCHEMA, "events": [1, "checkpoint.append", "handoff.resume", "ack.advance", "feedback.record"], "capture": True, "maxRevalidationCheckpoints": 32},
            {"schema": A23_SCHEMA, "events": list(A23_CAPABILITIES_V1["events"]), "capture": "yes", "maxRevalidationCheckpoints": 32},
            {"schema": A23_SCHEMA, "events": list(A23_CAPABILITIES_V1["events"]), "capture": True, "maxRevalidationCheckpoints": 0},
            {"schema": A23_SCHEMA, "events": list(A23_CAPABILITIES_V1["events"]), "capture": True, "maxRevalidationCheckpoints": 65},
            {"schema": A23_SCHEMA, "events": list(A23_CAPABILITIES_V1["events"]), "capture": True, "maxRevalidationCheckpoints": True},
        ):
            self.assertEqual(
                {
                    "status": "unsupported",
                    "reason": "missing_capability",
                    "supportedSchema": A23_SCHEMA,
                    "receivedSchema": A23_SCHEMA,
                },
                negotiate(broken),
            )
        valid = negotiate(
            {
                "schema": A23_SCHEMA,
                "events": list(reversed(A23_CAPABILITIES_V1["events"])),
                "capture": False,
                "maxRevalidationCheckpoints": 64,
            }
        )
        self.assertEqual(
            {
                "status": "ok",
                "capabilities": {
                    "schema": A23_SCHEMA,
                    "events": list(plugin.CONTINUITY_EVENT_TYPES),
                    "capture": False,
                    "maxRevalidationCheckpoints": 64,
                },
            },
            valid,
        )


class TestContinuityClientBackend(ContinuityProviderDriverTest):
    def test_client_backend_old_daemon_is_typed_unsupported_without_extra_calls(self) -> None:
        self.transport.respond(
            "/v1/continuity/capabilities",
            {"service": "cortex", "version": "2.3.1", "tools": ["recall", "record"]},
        )
        provider = self.driver.start(
            A23_SESSION,
            agent_identity="bob",
            user_id="bob",
            continuity_scope_id=A23_SCOPE,
            continuity_principal="bob",
            continuity_recipient="bob",
            continuity_now=lambda: A23_NOW,
            continuity_transport="client",
        )
        mark = self.driver.mark()
        self.assertEqual([], self.driver.calls_since(mark))
        expected = {
            "status": "unsupported",
            "reason": "older_daemon",
            "supportedSchema": A23_SCHEMA,
        }
        self.assertEqual(expected, provider.continuity_capabilities())
        calls = self.driver.calls_since(mark)
        self.assertEqual(["GET /v1/continuity/capabilities"], self._routes(calls))
        self.assertIsNone(calls[0].body)
        self.assertEqual(1, len(calls))

        mark_after = self.driver.mark()
        self.assertEqual(expected, provider.continuity_append(a23_append_request()))
        self.assertEqual(expected, self.driver.switch("sess-b"))
        self.assertEqual(expected, provider.last_continuity_resume)
        self.assertEqual([], self.driver.calls_since(mark_after))
        self.assertEqual(["GET /v1/continuity/capabilities"], self._routes(self.transport.calls))

    def test_client_backend_uses_exact_camel_case_bodies_and_routes(self) -> None:
        provider = self.driver.start(
            A23_SESSION,
            agent_identity="bob",
            user_id="bob",
            continuity_scope_id=A23_SCOPE,
            continuity_principal="bob",
            continuity_recipient="bob",
            continuity_now=lambda: A23_NOW,
            continuity_auto_resume=False,
            continuity_transport="client",
        )
        self.transport.respond(
            "/v1/continuity/append",
            {"status": "ok", "result": {"ack": A23_BASE_ACK, "duplicate": False}},
        )
        request = a23_append_request()
        mark = self.driver.mark()
        outcome = provider.continuity_append(request)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/continuity/append"], self._routes(calls))
        self.assertEqual(request, calls[0].body)
        assert_camel_case_wire(self, calls[0].body)
        self.assertEqual(
            {"status": "ok", "result": {"ack": A23_BASE_ACK, "duplicate": False}},
            outcome,
        )

        self.transport.respond(
            "/v1/continuity/capabilities",
            {
                "schema": "cortex/continuity@0",
                "events": list(A23_CAPABILITIES_V1["events"]),
                "capture": False,
                "maxRevalidationCheckpoints": 32,
            },
        )
        mark = self.driver.mark()
        mismatched = provider.continuity_capabilities()
        calls = self.driver.calls_since(mark)
        self.assertEqual(["GET /v1/continuity/capabilities"], self._routes(calls))
        self.assertEqual(
            {
                "status": "unsupported",
                "reason": "schema_mismatch",
                "supportedSchema": A23_SCHEMA,
                "receivedSchema": "cortex/continuity@0",
            },
            mismatched,
        )

    def test_client_backend_maps_errors_and_lost_ack_retry_keeps_body(self) -> None:
        provider = self.driver.start(
            A23_SESSION,
            agent_identity="bob",
            user_id="bob",
            continuity_scope_id=A23_SCOPE,
            continuity_principal="bob",
            continuity_recipient="bob",
            continuity_now=lambda: A23_NOW,
            continuity_auto_resume=False,
            continuity_transport="client",
        )
        request = a23_append_request()
        self.transport.fail_next(
            "/v1/continuity/append",
            CortexError("ack lost after commit", status=500, code="continuity.interrupted"),
        )
        mark = self.driver.mark()
        lost = provider.continuity_append(copy.deepcopy(request))
        self.assertEqual("rejected", lost["status"])
        self.assertEqual("continuity.interrupted", lost["code"])
        self.assertIs(True, lost["retryable"])

        self.transport.respond(
            "/v1/continuity/append",
            {"status": "ok", "result": {"ack": A23_BASE_ACK, "duplicate": True}},
        )
        replayed = provider.continuity_append(copy.deepcopy(request))
        self.assertEqual("ok", replayed["status"])
        self.assertIs(True, replayed["result"]["duplicate"])
        self.assertEqual(A23_BASE_ACK, replayed["result"]["ack"])
        calls = self.driver.calls_since(mark)
        self.assertEqual(
            ["POST /v1/continuity/append", "POST /v1/continuity/append"],
            self._routes(calls),
        )
        self.assertEqual(request, calls[0].body)
        self.assertEqual(request, calls[1].body)
        self.assertEqual(2, len(self.transport.ops("/v1/continuity/append")))
        self.assertEqual("http", provider._bind_client().last_transport)

        self.transport.fail_next(
            "/v1/continuity/capabilities",
            CortexError("not found", status=404, code="http_error"),
        )
        self.assertEqual(
            {
                "status": "unsupported",
                "reason": "older_daemon",
                "supportedSchema": A23_SCHEMA,
            },
            provider.continuity_capabilities(),
        )


class TestContinuityLifecycle(ContinuityProviderDriverTest):
    def test_switch_resume_ack_redelivery_and_bounded_revalidation(self) -> None:
        now_box = {"now": A23_NOW}
        backend = ContractContinuityBackend(
            now=lambda: now_box["now"],
            grants={A23_SCOPE: ["alice", "bob"]},
        )
        provider = self.start_continuity(
            backend,
            session_id="sess-a",
            auto_resume=True,
            now_box=now_box,
        )
        self.assertEqual([], backend.calls)
        self.assertEqual([], self.transport.calls)
        provider.continuity_append(a23_append_request())
        provider.continuity_append(a23_append_request(A23_FOLLOWUP_CHECKPOINT))

        backend_mark = backend.mark()
        resumed = self.driver.switch(A23_SESSION)
        self.assertEqual("ok", resumed["status"])
        result = resumed["result"]
        self.assertEqual(2, result["headRevision"])
        self.assertEqual(0, result["acknowledgedRevision"])
        self.assertIsNone(result["acknowledgedCursor"])
        self.assertEqual(
            {"required": True, "reason": "missing_cursor", "bounded": True},
            result["revalidation"],
        )
        self.assertIs(False, result["truncated"])
        self.assertEqual(
            [A23_BASE_CHECKPOINT, A23_FOLLOWUP_CHECKPOINT],
            result["checkpoints"],
        )
        self.assertEqual(
            ["workshop.project_b_allocation", "workshop.project_a_allowance"],
            result["unresolvedSettings"],
        )
        switch_calls = backend.calls_since(backend_mark)
        self.assertEqual(1, len(switch_calls))
        self.assertEqual(
            (
                "resume",
                {
                    "schema": A23_SCHEMA,
                    "scopeId": A23_SCOPE,
                    "sessionId": A23_SESSION,
                    "principal": "bob",
                    "recipient": "bob",
                    "cursor": None,
                    "now": A23_NOW,
                },
            ),
            switch_calls[0],
        )
        self.assertIs(resumed, provider.last_continuity_resume)
        self.assertEqual([], self.transport.calls)

        empty = self.driver.switch("sess-b")
        self.assertEqual("ok", empty["status"])
        self.assertEqual([], empty["result"]["checkpoints"])
        self.assertEqual(
            {"required": True, "reason": "missing_cursor", "bounded": True},
            empty["result"]["revalidation"],
        )

        redelivered = self.driver.switch(A23_SESSION)
        self.assertEqual(
            [A23_BASE_CHECKPOINT, A23_FOLLOWUP_CHECKPOINT],
            redelivered["result"]["checkpoints"],
        )

        rejected_ack = provider.continuity_acknowledge(
            a23_ack_request(revision=1, delivered=False)
        )
        self.assertEqual("continuity.not_delivered", rejected_ack["code"])
        self.assertIs(True, rejected_ack["retryable"])
        self.assertEqual({}, backend.cursors)

        acknowledged = provider.continuity_acknowledge(a23_ack_request(revision=1))
        self.assertEqual("ok", acknowledged["status"])
        self.assertIs(True, acknowledged["result"]["advanced"])
        self.assertEqual(
            {"revision": 1, "verifiedAt": A23_NOW},
            acknowledged["result"]["cursor"],
        )
        repeated_ack = provider.continuity_acknowledge(a23_ack_request(revision=1))
        self.assertIs(False, repeated_ack["result"]["advanced"])
        self.assertEqual(
            {"revision": 1, "verifiedAt": A23_NOW},
            repeated_ack["result"]["cursor"],
        )

        self.driver.switch("sess-b")
        backend_mark = backend.mark()
        fresh = self.driver.switch(A23_SESSION)
        self.assertEqual(
            {"required": False, "bounded": False},
            fresh["result"]["revalidation"],
        )
        self.assertEqual([A23_FOLLOWUP_CHECKPOINT], fresh["result"]["checkpoints"])
        self.assertEqual(
            ["workshop.project_a_allowance"],
            fresh["result"]["unresolvedSettings"],
        )
        self.assertEqual(
            {
                "schema": A23_SCHEMA,
                "scopeId": A23_SCOPE,
                "sessionId": A23_SESSION,
                "principal": "bob",
                "recipient": "bob",
                "cursor": {"revision": 1, "verifiedAt": A23_NOW},
                "now": A23_NOW,
            },
            backend.calls_since(backend_mark)[0][1],
        )

        now_box["now"] = A23_NOW + 5 * 60_000 + 1
        self.driver.switch("sess-b")
        stale = self.driver.switch(A23_SESSION)
        self.assertEqual(
            {"required": True, "reason": "stale_cursor", "bounded": True},
            stale["result"]["revalidation"],
        )
        self.assertEqual([A23_FOLLOWUP_CHECKPOINT], stale["result"]["checkpoints"])
        self.assertEqual([], self.transport.calls)

    def test_missing_cursor_revalidation_truncates_at_32_checkpoints(self) -> None:
        backend = ContractContinuityBackend(grants={A23_SCOPE: ["alice", "bob"]})
        provider = self.start_continuity(backend, auto_resume=True)
        for index in range(1, 35):
            checkpoint = copy.deepcopy(A23_BASE_CHECKPOINT)
            checkpoint["checkpointId"] = f"chk_p54_{index:04d}"
            checkpoint["turnId"] = f"turn_p54_{index:04d}"
            checkpoint["sequence"] = index
            checkpoint["priorSequence"] = index - 1
            checkpoint["lastAcknowledgedRevision"] = None if index == 1 else index - 1
            checkpoint["createdAt"] = A23_NOW - 10_000 + index
            checkpoint["signature"] = f"{index:03d}" + ("d" * 125)
            outcome = provider.continuity_append(
                a23_append_request(checkpoint)
            )
            self.assertEqual("ok", outcome["status"], outcome)
        self.assertEqual(34, len(backend.stored_checkpoints()))
        resumed = self.driver.switch(A23_SESSION)
        self.assertEqual("ok", resumed["status"])
        result = resumed["result"]
        self.assertEqual(34, result["headRevision"])
        self.assertEqual(32, len(result["checkpoints"]))
        self.assertIs(True, result["truncated"])
        self.assertEqual(
            {"required": True, "reason": "missing_cursor", "bounded": True},
            result["revalidation"],
        )
        self.assertEqual("chk_p54_0001", result["checkpoints"][0]["checkpointId"])
        self.assertEqual("chk_p54_0032", result["checkpoints"][-1]["checkpointId"])

    def test_revoked_recipient_rejects_resume_without_leaking_checkpoints(self) -> None:
        backend = ContractContinuityBackend(grants={A23_SCOPE: ["alice", "bob"]})
        provider = self.start_continuity(backend, auto_resume=True)
        provider.continuity_append(a23_append_request())
        backend.revoke(A23_SCOPE, "bob")
        revoked = self.driver.switch(A23_SESSION)
        self.assertEqual("rejected", revoked["status"])
        self.assertEqual("continuity.wrong_recipient", revoked["code"])
        self.assertIs(False, revoked["retryable"])
        self.assertNotIn("result", revoked)
        self.assertIs(revoked, provider.last_continuity_resume)
        self.assertEqual([], self.transport.calls)

    def test_lost_ack_replay_and_restart_preserve_one_effect(self) -> None:
        now_box = {"now": A23_NOW}
        backend = ContractContinuityBackend(
            now=lambda: now_box["now"],
            grants={A23_SCOPE: ["alice", "bob"]},
        )
        provider = self.start_continuity(
            backend,
            session_id=A23_SESSION,
            auto_resume=False,
            now_box=now_box,
        )
        first = provider.continuity_append(a23_append_request())
        self.assertEqual("ok", first["status"])
        self.assertEqual(1, len(backend.stored_checkpoints()))

        follow_req = a23_append_request(A23_FOLLOWUP_CHECKPOINT)
        backend.interrupt_after_commit = True
        lost = provider.continuity_append(copy.deepcopy(follow_req))
        self.assertEqual("rejected", lost["status"])
        self.assertEqual("continuity.interrupted", lost["code"])
        self.assertIs(True, lost["retryable"])
        self.assertEqual(2, lost["details"]["committedRevision"])
        self.assertEqual(a23_dedupe_key(A23_FOLLOWUP_CHECKPOINT), lost["details"]["key"])
        self.assertEqual(2, len(backend.stored_checkpoints()))
        self.assertIs(lost, provider.last_continuity_append)

        replayed = provider.continuity_append(copy.deepcopy(follow_req))
        expected_ack = {
            "schema": A23_SCHEMA,
            "key": a23_dedupe_key(A23_FOLLOWUP_CHECKPOINT),
            "scopeId": A23_SCOPE,
            "sessionId": A23_SESSION,
            "turnId": "turn_p54_0002",
            "sender": "alice",
            "recipient": "bob",
            "sequence": 2,
            "revision": 2,
            "contentHash": a23_content_hash(A23_FOLLOWUP_CHECKPOINT),
            "acceptedAt": A23_NOW,
        }
        self.assertEqual(
            {
                "status": "ok",
                "result": {"ack": expected_ack, "duplicate": True},
            },
            replayed,
        )
        self.assertEqual(2, len(backend.stored_checkpoints()))
        append_payloads = [
            payload
            for method, payload in backend.calls
            if method == "append"
        ]
        self.assertEqual(follow_req, append_payloads[-1])
        self.assertEqual(follow_req, append_payloads[-2])

        self.driver.restart(
            A23_SESSION,
            resumed=True,
            continuity_auto_resume=False,
        )
        provider = self.driver.provider
        mark = self.driver.mark()
        backend_mark = backend.mark()
        self.assertEqual([], self.driver.calls_since(mark))
        self.assertEqual([], backend.calls_since(backend_mark))

        after_restart = provider.continuity_append(copy.deepcopy(follow_req))
        self.assertEqual(
            {
                "status": "ok",
                "result": {"ack": expected_ack, "duplicate": True},
            },
            after_restart,
        )
        calls = backend.calls_since(backend_mark)
        self.assertEqual([("append", follow_req)], calls)
        self.assertEqual(2, len(backend.stored_checkpoints()))

        changed = copy.deepcopy(A23_FOLLOWUP_CHECKPOINT)
        changed["unresolvedSettings"] = [
            "workshop.project_a_allowance",
            "workshop.review_after_correction",
        ]
        changed["signature"] = "e" * 128
        conflict = provider.continuity_append(
            {"schema": A23_SCHEMA, "checkpoint": changed}
        )
        self.assertEqual("continuity.payload_conflict", conflict["code"])
        self.assertEqual(expected_ack["key"], conflict["details"]["key"])
        self.assertEqual(2, len(backend.stored_checkpoints()))
        self.assertEqual([], self.driver.calls_since(mark))

    def test_client_seam_switch_prefetch_and_lost_ack_stay_bounded(self) -> None:
        provider = self.driver.start(
            A23_SESSION,
            agent_identity="bob",
            user_id="bob",
            continuity_scope_id=A23_SCOPE,
            continuity_principal="bob",
            continuity_recipient="bob",
            continuity_now=lambda: A23_NOW,
            continuity_transport="client",
        )
        resume_payloads: List[Dict[str, Any]] = []

        def resume_responder(call: HttpCall) -> Dict[str, Any]:
            resume_payloads.append(copy.deepcopy(call.body or {}))
            return {
                "status": "ok",
                "result": {
                    "schema": A23_SCHEMA,
                    "scopeId": A23_SCOPE,
                    "sessionId": "sess-client",
                    "recipient": "bob",
                    "headRevision": 1,
                    "acknowledgedRevision": 0,
                    "acknowledgedCursor": None,
                    "revalidation": {
                        "required": True,
                        "reason": "missing_cursor",
                        "bounded": True,
                    },
                    "truncated": False,
                    "checkpoints": [A23_BASE_CHECKPOINT],
                    "unresolvedSettings": ["workshop.project_b_allocation"],
                },
            }

        self.transport.respond("/v1/continuity/resume", resume_responder)
        mark = self.driver.mark()
        switched = self.driver.switch("sess-client")
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/continuity/resume"], self._routes(calls))
        self.assertEqual(
            {
                "schema": A23_SCHEMA,
                "scopeId": A23_SCOPE,
                "sessionId": "sess-client",
                "principal": "bob",
                "recipient": "bob",
                "cursor": None,
                "now": A23_NOW,
            },
            calls[0].body,
        )
        assert_camel_case_wire(self, calls[0].body)
        self.assertEqual("ok", switched["status"])
        self.assertEqual([A23_BASE_CHECKPOINT], switched["result"]["checkpoints"])
        self.assertEqual(resume_payloads, [calls[0].body])

        query = "which release guidance applies now?"
        mark = self.driver.mark()
        prefetched = self.driver.prefetch(query)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        body = calls[0].body or {}
        self.assertEqual(query, body["query"])
        self.assertEqual(5, body["k"])
        self.assertEqual(1200, body["max_tokens"])
        self.assertIs(False, body["use_decomposer"])
        self.assertEqual(plugin.PREFETCH_TIMEOUT_S, calls[0].timeout)
        self.assertIn(query, prefetched)
        self.assertEqual(prefetched, self.driver.prefetch(query))
        self.assertEqual(["POST /v1/recall"], self._routes(self.driver.calls_since(mark)))

        append_payloads: List[Dict[str, Any]] = []

        def append_responder(call: HttpCall) -> Dict[str, Any]:
            append_payloads.append(copy.deepcopy(call.body or {}))
            if len(append_payloads) == 1:
                return {
                    "status": "rejected",
                    "code": "continuity.interrupted",
                    "message": "acknowledgment lost after commit",
                    "retryable": True,
                    "details": {"committedRevision": 1},
                }
            return {
                "status": "ok",
                "result": {"ack": A23_BASE_ACK, "duplicate": True},
            }

        self.transport.respond("/v1/continuity/append", append_responder)
        append_req = a23_append_request()
        mark = self.driver.mark()
        lost = provider.continuity_append(copy.deepcopy(append_req))
        replayed = provider.continuity_append(copy.deepcopy(append_req))
        self.assertEqual("continuity.interrupted", lost["code"])
        self.assertIs(True, lost["retryable"])
        self.assertEqual(
            {
                "status": "ok",
                "result": {"ack": A23_BASE_ACK, "duplicate": True},
            },
            replayed,
        )
        calls = self.driver.calls_since(mark)
        self.assertEqual(
            ["POST /v1/continuity/append", "POST /v1/continuity/append"],
            self._routes(calls),
        )
        self.assertEqual(append_req, calls[0].body)
        self.assertEqual(append_req, calls[1].body)
        self.assertEqual(append_payloads, [append_req, append_req])

        capability_calls = self.transport.ops("/v1/continuity/capabilities")
        self.assertEqual([], capability_calls)

    def test_injected_transport_preserves_p54_hermes_driver_bounds(self) -> None:
        backend = ContractContinuityBackend(
            grants={A23_SCOPE: ["alice", "bob"]}
        )
        provider = self.start_continuity(
            backend,
            session_id="sess-1",
            auto_resume=False,
        )
        self.assertEqual([], backend.calls)
        self.assertEqual([], self.transport.calls)

        query = "when does the release train leave?"
        mark = self.driver.mark()
        rendered = self.driver.prefetch(query)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/recall"], self._routes(calls))
        body = calls[0].body or {}
        self.assertEqual(query, body["query"])
        self.assertEqual(5, body["k"])
        self.assertEqual(1200, body["max_tokens"])
        self.assertIs(False, body["use_decomposer"])
        self.assertEqual(plugin.PREFETCH_TIMEOUT_S, calls[0].timeout)
        self.assertEqual(rendered, self.driver.prefetch(query))
        self.assertEqual(["POST /v1/recall"], self._routes(self.driver.calls_since(mark)))

        mark = self.driver.mark()
        switched = self.driver.switch(
            "sess-2", parent_session_id="sess-1", reset=True
        )
        self.assertIsNone(switched)
        self.assertEqual([], self.driver.calls_since(mark))
        self.assertEqual([], backend.calls)

        mark = self.driver.mark()
        line = self.driver.checkpoint(
            [
                {"role": "user", "content": "Restored reference ev_0042 is current."},
                {"role": "assistant", "content": "Acknowledged ev_0042."},
            ],
            require_checkpoint=True,
        )
        self.assertIn("ckpt_", line)
        calls = self.driver.calls_since(mark)
        self.assertEqual(["POST /v1/record"], self._routes(calls))
        record_body = calls[0].body or {}
        self.assertEqual("sess-2", record_body["metadata"]["session_id"])
        self.assertEqual("sess-1", record_body["metadata"]["parent_session_id"])
        self.assertEqual([], backend.calls)
        self.assertIsNotNone(provider)


if __name__ == "__main__":  # pragma: no cover - manual invocation
    unittest.main()
