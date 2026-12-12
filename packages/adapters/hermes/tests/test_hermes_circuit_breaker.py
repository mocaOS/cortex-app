"""Circuit breaker, HTTP-only bounded prefetch and transport status (doc 21 §3).

Stdlib ``unittest`` only. A live ``http.server`` (reused from
``test_hermes_provider``) stands in for a reachable daemon; a closed loopback
port stands in for a dead one. An executable fake ``cortex`` binary on PATH
writes a marker file whenever it is spawned, so every test can prove exactly
when the CLI fallback was (or was not) used.
"""

from __future__ import annotations

import importlib
import json
import os
import socket
import time
import unittest
import urllib.error
from pathlib import Path
from tempfile import TemporaryDirectory

try:  # discovery from the tests directory (the frozen gate command)
    from test_hermes_provider import ProviderTestBase, _run_cli  # type: ignore
except ImportError:  # pragma: no cover - package-style import
    from .test_hermes_provider import ProviderTestBase, _run_cli  # type: ignore

client_module = importlib.import_module("hermes.client")
plugin = importlib.import_module("hermes")

CortexClient = client_module.CortexClient
CortexConfig = client_module.CortexConfig
CortexError = client_module.CortexError


def _closed_port() -> int:
    """A loopback port that is closed at call time (connection refused)."""
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])
    finally:
        sock.close()


class _DownDaemonBase(unittest.TestCase):
    """A provider pointed at a closed port, with a fake CLI that leaves a trace."""

    #: ``None`` leaves ``CORTEX_ALLOW_CLI`` unset (loopback fallback permitted);
    #: ``"0"`` disables the CLI entirely.
    allow_cli_env = None

    _ENV_KEYS = (
        "CORTEX_URL",
        "CORTEX_SCOPE",
        "CORTEX_TIMEOUT_S",
        "CORTEX_CLI",
        "CORTEX_ALLOW_CLI",
        "CORTEX_API_KEY",
    )

    def setUp(self) -> None:
        self.tmp = TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name) / "hermes"
        self.home.mkdir(parents=True)
        self.url = f"http://127.0.0.1:{_closed_port()}"
        self.marker = Path(self.tmp.name) / "cli-was-invoked"
        self.cli = self._fake_cli()
        (self.home / "cortex.json").write_text(
            json.dumps({"url": self.url, "scope": "private", "cli": self.cli}),
            encoding="utf-8",
        )
        self._saved = {key: os.environ.get(key) for key in self._ENV_KEYS}
        os.environ.update(
            {
                "CORTEX_URL": self.url,
                "CORTEX_SCOPE": "private",
                "CORTEX_TIMEOUT_S": "0.5",
                "CORTEX_CLI": self.cli,
            }
        )
        os.environ.pop("CORTEX_API_KEY", None)
        if self.allow_cli_env is None:
            os.environ.pop("CORTEX_ALLOW_CLI", None)
        else:
            os.environ["CORTEX_ALLOW_CLI"] = self.allow_cli_env

    def tearDown(self) -> None:
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def _fake_cli(self) -> str:
        script = Path(self.tmp.name) / "fake-cortex"
        script.write_text(
            "#!/bin/sh\n"
            "cat >/dev/null\n"
            f': > "{self.marker}"\n'
            "printf '{}'\n",
            encoding="utf-8",
        )
        script.chmod(0o755)
        return str(script)

    def provider(self):
        instance = plugin.CortexMemoryProvider()
        instance.initialize(
            "sess-1",
            hermes_home=str(self.home),
            agent_context="primary",
        )
        return instance

    @staticmethod
    def _counting_client(provider):
        """Wrap ``_http`` so a test can prove how many sockets were attempted."""
        client = provider._bind_client()
        attempts: list = []
        real_http = client._http

        def counting_http(method, path, body, timeout):
            attempts.append((method, path))
            return real_http(method, path, body, timeout)

        client._http = counting_http  # type: ignore[assignment]
        return client, attempts


class TestTightPrefetchTimeoutKeepsTheBreakerClosed(unittest.TestCase):
    """Dogfooding fix (W7C): a slow-but-healthy daemon on a 2 s ambient budget
    must never disable explicit recall for 30 s.

    A genuine read timeout under a *tightened* ceiling (prefetch: 2 s against
    recall's 20 s default) is a scheduler fact, not a dead socket. Only a
    connection failure — or a timeout past the op's own full budget — may open
    the shared breaker.
    """

    def _client(self) -> "CortexClient":
        # No explicit timeout: recall keeps its 20 s op default, so the 2 s
        # prefetch ceiling genuinely tightens it (the live dogfooding shape).
        return CortexClient(
            CortexConfig(url="http://127.0.0.1:8787", allow_cli_fallback=False)
        )

    def _timeout_transport(self, client, *, raw: BaseException) -> list:
        """Replace ``_http`` with one that raises a real transport shape."""
        calls: list = []

        def failing_http(method, path, body, timeout):
            calls.append((method, path, timeout))
            raise raw

        client._http = failing_http  # type: ignore[assignment]
        return calls

    def test_tight_prefetch_timeout_does_not_open_circuit(self) -> None:
        for raw in (
            TimeoutError("timed out"),
            socket.timeout("timed out"),
            urllib.error.URLError(TimeoutError("timed out")),
        ):
            with self.subTest(raw=type(raw).__name__):
                client = self._client()
                calls = self._timeout_transport(client, raw=raw)

                with self.assertRaises(CortexError) as caught:
                    client.recall(
                        "release train", allow_cli=False, timeout_ceiling_s=2.0
                    )
                self.assertEqual("timeout", caught.exception.code)
                self.assertEqual("http", caught.exception.transport)
                self.assertIsNone(caught.exception.status)
                # The ceiling really was applied to the socket.
                self.assertEqual(2.0, calls[-1][2])

                self.assertFalse(
                    client.is_circuit_open(), "a tight-budget timeout tripped the breaker"
                )
                status = client.circuit_status()
                self.assertEqual("closed", status["circuit_state"])
                self.assertEqual(0, status["consecutive_failures"])
                self.assertEqual("timeout", status["last_error_code"])
                self.assertIn("timed out", status["last_error"])

                # An explicit recall (20 s budget) still reaches the transport.
                client._http = lambda method, path, body, timeout: {  # type: ignore
                    "status": "nothing_known",
                    "items": [],
                }
                self.assertEqual(
                    {"status": "nothing_known", "items": []},
                    client.recall("release train"),
                )
                self.assertEqual("closed", client.circuit_status()["circuit_state"])

    def test_prefetch_connection_refused_still_opens_circuit(self) -> None:
        client = self._client()
        self._timeout_transport(
            client, raw=urllib.error.URLError(ConnectionRefusedError(111, "refused"))
        )
        with self.assertRaises(CortexError) as caught:
            client.recall("release train", allow_cli=False, timeout_ceiling_s=2.0)
        self.assertEqual("unreachable", caught.exception.code)
        self.assertTrue(
            client.is_circuit_open(), "a refused connection must still open the breaker"
        )
        status = client.circuit_status()
        self.assertEqual("open", status["circuit_state"])
        self.assertEqual(1, status["consecutive_failures"])
        self.assertEqual("unreachable", status["last_error_code"])

    def test_explicit_full_timeout_still_opens_circuit(self) -> None:
        client = self._client()
        self._timeout_transport(client, raw=TimeoutError("timed out"))
        with self.assertRaises(CortexError) as caught:
            # No ceiling: this is the explicit tool's own 20 s budget expiring.
            client.recall("release train")
        # The legacy transport code is kept; the flag names the narrow case.
        self.assertEqual("unreachable", caught.exception.code)
        self.assertTrue(caught.exception.timeout)
        self.assertTrue(
            client.is_circuit_open(), "a full-budget timeout must open the breaker"
        )
        status = client.circuit_status()
        self.assertEqual("open", status["circuit_state"])
        self.assertEqual(1, status["consecutive_failures"])
        self.assertEqual("unreachable", status["last_error_code"])

    def test_circuit_open_error_includes_last_error_reason(self) -> None:
        client = self._client()
        self._timeout_transport(
            client, raw=urllib.error.URLError(ConnectionRefusedError(111, "refused"))
        )
        with self.assertRaises(CortexError):
            client.recall("release train", allow_cli=False)
        self.assertTrue(client.is_circuit_open())

        with self.assertRaises(CortexError) as caught:
            client.recall("release train again", allow_cli=False)
        error = caught.exception
        self.assertEqual("circuit_open", error.code)
        message = str(error)
        self.assertIn("circuit open", message)
        self.assertIn("last error:", message)
        self.assertIn("unreachable", message)
        # One readable line, not a JSON blob or a newline-spliced trace.
        self.assertNotIn("\n", message)
        self.assertLess(len(message), 260)

    def test_prefetch_survives_a_slow_daemon_and_stays_cacheable(self) -> None:
        """End-to-end: provider prefetch gets "" but keeps the breaker closed.

        The per-query negative cache (``PREFETCH_FAILURE_TTL_S``) still stops a
        genuinely slow daemon from being probed on every pre-turn prefetch.
        """
        provider = plugin.CortexMemoryProvider()
        provider._client = self._client()
        attempts: list = []

        def timed_out_http(method, path, body, timeout):
            attempts.append((method, path, timeout))
            raise urllib.error.URLError(TimeoutError("timed out"))

        provider._client._http = timed_out_http  # type: ignore[assignment]
        self.assertEqual("", provider.prefetch("when do releases train leave?"))
        self.assertEqual(1, len(attempts))
        self.assertEqual(2.0, attempts[0][2])
        status = provider.recall_status()
        self.assertEqual("closed", status["circuit_state"])
        self.assertIn("timed out", status["last_recall_error"])
        self.assertEqual("timeout", status["last_error_code"])
        self.assertEqual("timeout", status["state"])

        # Negative cache: no second socket attempt inside the TTL.
        self.assertEqual("", provider.prefetch("when do releases train leave?"))
        self.assertEqual(1, len(attempts))

        # The explicit tool path is unaffected: full 20 s budget, one socket.
        provider._client._http = lambda method, path, body, timeout: {  # type: ignore
            "status": "nothing_known",
            "items": [],
        }
        self.assertFalse(provider._client.is_circuit_open())


class TestAmbientPrefetchIsHttpOnly(_DownDaemonBase):
    """Ambient prefetch never spawns the CLI and opens the breaker on failure."""

    def test_prefetch_fails_without_spawning_cli_and_opens_the_breaker(self) -> None:
        provider = self.provider()
        client, attempts = self._counting_client(provider)

        self.assertEqual("", provider.prefetch("when do releases train leave?"))
        self.assertFalse(
            self.marker.exists(),
            "ambient prefetch must never spawn a cold-start CLI subprocess",
        )
        self.assertEqual(1, len(attempts))
        self.assertEqual(("POST", client.ROUTE_RECALL), attempts[0])
        self.assertTrue(client.is_circuit_open())

        status = provider.recall_status()
        self.assertEqual("open", status["circuit_state"])
        self.assertIs(False, status["daemon_reachable"])
        self.assertEqual("http", status["transport"])
        self.assertEqual("unreachable", status["last_error_code"])
        self.assertTrue(status["last_error"])
        self.assertEqual(1, status["consecutive_failures"])
        self.assertEqual(1, status["prefetch"]["failures"])
        self.assertEqual(0, status["prefetch"]["inflight"])
        self.assertTrue(status["circuit_open_until"].endswith("Z"))
        self.assertGreaterEqual(status["circuit_retry_in_s"], 25)
        self.assertLessEqual(status["circuit_retry_in_s"], 30)

        # Second prefetch: negative cache hit — zero HTTP attempts, < 5 ms.
        before = len(attempts)
        started = time.monotonic()
        self.assertEqual("", provider.prefetch("when do releases train leave?"))
        elapsed = time.monotonic() - started
        self.assertEqual(before, len(attempts), "a dead daemon was probed again")
        self.assertLess(elapsed, 0.005)
        self.assertFalse(self.marker.exists())

    def test_explicit_recall_fails_fast_while_open(self) -> None:
        provider = self.provider()
        client, attempts = self._counting_client(provider)
        provider.prefetch("when do releases train leave?")  # trips the breaker

        before = len(attempts)
        started = time.monotonic()
        with self.assertRaises(CortexError) as caught:
            client.recall("a different explicit question", allow_cli=False)
        elapsed = time.monotonic() - started
        error = caught.exception
        self.assertEqual("circuit_open", error.code)
        self.assertIsNone(error.status)
        self.assertEqual("http", error.transport)
        self.assertLess(elapsed, 0.005)
        self.assertEqual(before, len(attempts), "the dead HTTP socket was hammered")
        self.assertFalse(self.marker.exists())

    def test_explicit_loopback_write_uses_the_serialized_cli_while_open(self) -> None:
        provider = self.provider()
        client, attempts = self._counting_client(provider)
        provider.prefetch("when do releases train leave?")  # trips the breaker
        self.assertEqual("open", client.circuit_status()["circuit_state"])
        before = len(attempts)

        # Explicit writes keep the loopback fallback; the CLI writes the marker.
        response = client.record("an explicit durable note")
        self.assertEqual({}, response)
        self.assertTrue(self.marker.exists(), "the loopback CLI fallback was skipped")
        self.assertEqual("cli", client.last_transport)
        self.assertEqual(before, len(attempts), "the dead HTTP socket was retried")
        status = client.circuit_status()
        self.assertEqual("open", status["circuit_state"])
        self.assertIs(False, status["daemon_reachable"])


class TestCheckpointGateFailsClosed(_DownDaemonBase):
    """The breaker never weakens the fail-closed checkpoint gate."""

    allow_cli_env = "0"

    def test_require_checkpoint_fails_closed_when_daemon_down_and_cli_disabled(self) -> None:
        provider = self.provider()
        messages = [{"role": "user", "content": "we must keep this transcript"}]
        with self.assertRaises(RuntimeError) as caught:
            provider.on_pre_compress(messages, require_checkpoint=True)
        self.assertIn("BLOCKED_MISSING_PREREQUISITE", str(caught.exception))
        self.assertFalse(self.marker.exists())
        self.assertEqual("open", provider.recall_status()["circuit_state"])

        # A second attempt hits the open breaker and still fails closed.
        with self.assertRaises(RuntimeError) as caught:
            provider.on_pre_compress(
                [{"role": "user", "content": "a changed transcript"}],
                require_checkpoint=True,
            )
        self.assertIn("BLOCKED_MISSING_PREREQUISITE", str(caught.exception))
        self.assertFalse(self.marker.exists())

    def test_explicit_call_raises_circuit_open_without_cli(self) -> None:
        provider = self.provider()
        client = provider._bind_client()
        with self.assertRaises(CortexError) as first:
            client.recall("release train")
        self.assertEqual("unreachable", first.exception.code)
        with self.assertRaises(CortexError) as second:
            client.recall("release train")
        self.assertEqual("circuit_open", second.exception.code)
        self.assertFalse(self.marker.exists())


class TestRecallAndWriteErrorsStaySeparated(_DownDaemonBase):
    def test_recall_error_survives_a_background_write_error(self) -> None:
        provider = self.provider()
        self.assertEqual("", provider.prefetch("when do releases train leave?"))
        status = provider.recall_status()
        recall_error = status["last_recall_error"]
        self.assertTrue(recall_error)
        self.assertEqual("", status["last_write_error"])

        provider._record_write_error(
            CortexError("background write failed", code="unreachable")
        )
        status = provider.recall_status()
        self.assertEqual("background write failed", status["last_write_error"])
        self.assertEqual(recall_error, status["last_recall_error"])
        self.assertEqual(recall_error, status["last_error"])
        self.assertEqual("unreachable", status["last_error_code"])

    def test_background_write_error_latches_its_own_error_code(self) -> None:
        provider = self.provider()
        provider._record_write_error(
            CortexError("background write failed", code="unreachable")
        )
        status = provider.recall_status()
        self.assertEqual("", status["last_recall_error"])
        self.assertEqual("background write failed", status["last_write_error"])
        self.assertEqual("unreachable", status["last_write_error_code"])
        self.assertEqual("background write failed", status["last_error"])
        self.assertEqual("unreachable", status["last_error_code"])


class TestHttpErrorsDoNotTripTheBreaker(ProviderTestBase):
    def test_http_500_is_reachable_and_keeps_the_breaker_closed(self) -> None:
        self.state.fail = True
        client = CortexClient(
            CortexConfig(url=self.url, timeout_s=0.5, allow_cli_fallback=False)
        )
        with self.assertRaises(CortexError) as caught:
            client.recall("release train")
        self.assertEqual(500, caught.exception.status)
        status = client.circuit_status()
        self.assertEqual("closed", status["circuit_state"])
        self.assertIs(True, status["daemon_reachable"])
        self.assertEqual(0, status["consecutive_failures"])
        self.assertEqual("http", status["transport"])


class TestStatusReachabilityClarity(ProviderTestBase):
    """`hermes cortex status` says *not probed*, never ``none``/``unknown``.

    A config-only status opens no socket, so it cannot honestly claim the
    daemon is unreachable or that no transport is configured. The live daemon
    here is exactly the operator situation that used to read as broken.
    """

    def _argv(self, *parts: str) -> list:
        return ["cortex", "--hermes-home", str(self.home), *parts]

    def test_config_only_human_status_reports_not_probed(self) -> None:
        before = len(self.state.requests)
        code, out = _run_cli(self._argv("status"))
        self.assertEqual(0, code)
        self.assertEqual(
            before, len(self.state.requests), "plain status must stay offline"
        )
        self.assertEqual(0, len(self.state.ops("/health")))
        self.assertIn("transport: http (not probed; config-only)", out)
        self.assertIn(
            "daemon_reachable=not probed (run 'hermes cortex verify' to probe)",
            out,
        )
        self.assertNotIn("daemon_reachable=unknown", out)
        self.assertNotIn("transport: none", out)
        self.assertNotIn("transport=none", out)

    def test_json_keeps_stable_machine_fields(self) -> None:
        code, out = _run_cli(self._argv("status", "--json"))
        payload = json.loads(out)
        self.assertEqual(0, code)
        self.assertEqual("none", payload["transport"])
        self.assertIsNone(payload["daemon_reachable"])
        self.assertEqual("http", payload["configured_transport"])
        self.assertIs(False, payload["reachability_probed"])

    def test_human_status_reports_real_values_after_a_probe(self) -> None:
        code, out = _run_cli(self._argv("status", "--advice"))
        self.assertEqual(0, code)
        self.assertIn("transport: http\n", out)
        self.assertIn("daemon_reachable=yes", out)
        self.assertNotIn("not probed", out)
        self.assertEqual(1, len(self.state.ops("/health")))

        code, out = _run_cli(self._argv("status", "--advice", "--json"))
        payload = json.loads(out)
        self.assertEqual(0, code)
        self.assertEqual("http", payload["transport"])
        self.assertIs(True, payload["daemon_reachable"])
        self.assertIs(True, payload["reachability_probed"])


class TestStatusReachabilityClarityDaemonDown(_DownDaemonBase):
    """The same clarity holds when the daemon is down: *not probed* is not *no*."""

    def test_config_only_human_status_stays_not_probed(self) -> None:
        code, out = _run_cli(
            ["cortex", "--hermes-home", str(self.home), "status"]
        )
        self.assertEqual(0, code)
        self.assertFalse(self.marker.exists(), "plain status spawned the CLI")
        self.assertIn("(not probed; config-only)", out)
        self.assertIn(
            "daemon_reachable=not probed (run 'hermes cortex verify' to probe)",
            out,
        )
        self.assertNotIn("daemon_reachable=unknown", out)
        self.assertNotRegex(out, r"daemon_reachable=(yes|no)\b")


class TestBackoffAndHalfOpenProbe(ProviderTestBase):
    def _client(self):
        return CortexClient(
            CortexConfig(url=self.url, timeout_s=0.5, allow_cli_fallback=False)
        )

    def test_backoff_progression_and_single_health_probe_recovery(self) -> None:
        client = self._client()
        client._record_transport_failure(
            CortexError("boomboom", code="unreachable")
        )
        status = client.circuit_status()
        self.assertEqual("open", status["circuit_state"])
        self.assertIs(False, status["daemon_reachable"])
        self.assertTrue(status["circuit_open_until"].endswith("Z"))
        self.assertGreaterEqual(status["circuit_retry_in_s"], 25)
        self.assertLessEqual(status["circuit_retry_in_s"], 30)

        # Deadline passes: exactly ONE /health probe; a healthy daemon closes
        # the breaker and the real write proceeds.
        client._circuit_open_until = 0.0
        client.record("recovered write")
        self.assertEqual(1, len(self.state.ops("/health")))
        self.assertEqual(1, len(self.state.ops("/v1/record")))
        status = client.circuit_status()
        self.assertEqual("closed", status["circuit_state"])
        self.assertIs(True, status["daemon_reachable"])
        self.assertEqual(0, status["consecutive_failures"])
        self.assertEqual("", status["circuit_open_until"])
        self.assertEqual(0, status["circuit_retry_in_s"])

        # Daemon down again at the *transport* level: the probe re-opens at
        # 60 s, then 120 s, then caps at 120 s. (An HTTP status answer would
        # instead close the breaker — covered by its own test below.)
        client._record_transport_failure(
            CortexError("down again", code="unreachable")
        )
        real_http = client._http
        probes: list = []

        def probe_transport_down(method, path, body, timeout):
            if method == "GET" and path == client.ROUTE_HEALTH:
                probes.append(path)
                raise CortexError("probe refused", code="unreachable")
            return real_http(method, path, body, timeout)

        client._http = probe_transport_down  # type: ignore[assignment]
        expected_windows = ((59, 60), (119, 120), (119, 120))
        for low, high in expected_windows:
            before = len(probes)
            client._circuit_open_until = 0.0
            with self.assertRaises(CortexError) as caught:
                client.record("write while down")
            self.assertEqual("circuit_open", caught.exception.code)
            self.assertEqual(before + 1, len(probes), "expected one probe")
            status = client.circuit_status()
            self.assertEqual("open", status["circuit_state"])
            self.assertIs(False, status["daemon_reachable"])
            self.assertGreaterEqual(status["circuit_retry_in_s"], low)
            self.assertLessEqual(status["circuit_retry_in_s"], high)

        # Recovery: one healthy probe closes the breaker again.
        client._http = real_http  # type: ignore[assignment]
        self.state.fail = False
        client._circuit_open_until = 0.0
        client.record("final recovered write")
        self.assertEqual("closed", client.circuit_status()["circuit_state"])

    def test_http_status_answer_during_half_open_probe_closes_the_breaker(self) -> None:
        for status_code, code in ((401, "unauthorized"), (500, "unavailable")):
            with self.subTest(status=status_code):
                self.state.requests.clear()
                self.state.fail = True
                self.state.error_status = status_code
                self.state.error_code = code
                self.state.error_message = "probe answered with an HTTP error"
                client = self._client()
                client._record_transport_failure(
                    CortexError("down", code="unreachable")
                )
                self.assertEqual("open", client.circuit_status()["circuit_state"])

                client._circuit_open_until = 0.0
                with self.assertRaises(CortexError) as caught:
                    client.record("write during probe")
                # The probe's HTTP answer proves reachability: the breaker
                # closes, and the real call surfaces the server's own answer.
                self.assertEqual(status_code, caught.exception.status)
                self.assertEqual(1, len(self.state.ops("/health")))
                status = client.circuit_status()
                self.assertEqual("closed", status["circuit_state"])
                self.assertIs(True, status["daemon_reachable"])
                self.assertEqual(0, status["consecutive_failures"])
                self.assertFalse(client.is_circuit_open())
        self.state.fail = False

    def test_base_exception_during_probe_releases_the_half_open_latch(self) -> None:
        client = self._client()
        client._record_transport_failure(CortexError("down", code="unreachable"))
        client._circuit_open_until = 0.0
        real_http = client._http

        def exploding_http(method, path, body, timeout):
            raise KeyboardInterrupt("probe interrupted")

        client._http = exploding_http  # type: ignore[assignment]
        with self.assertRaises(KeyboardInterrupt):
            client.record("write while interrupted")
        self.assertFalse(client._circuit_probe_inflight)
        self.assertEqual("open", client._circuit_state)

        # Restore the real transport: the breaker probes again instead of
        # wedging forever in half_open.
        client._http = real_http  # type: ignore[assignment]
        client._circuit_open_until = 0.0
        client.record("recovered after interrupt")
        self.assertEqual("closed", client.circuit_status()["circuit_state"])
        self.assertFalse(client._circuit_probe_inflight)
        self.assertEqual(1, len(self.state.ops("/health")))
        self.assertEqual(1, len(self.state.ops("/v1/record")))

    def test_open_breaker_reports_half_open_once_the_deadline_passes(self) -> None:
        client = self._client()
        client._record_transport_failure(CortexError("down", code="unreachable"))
        self.assertTrue(client.is_circuit_open())
        client._circuit_open_until = 0.0
        self.assertFalse(client.is_circuit_open())
        status = client.circuit_status()
        self.assertEqual("half_open", status["circuit_state"])
        self.assertEqual("", status["circuit_open_until"])
        self.assertEqual(0, status["circuit_retry_in_s"])


class TestSingleFlightQueuePrefetch(ProviderTestBase):
    def _fake_spawn(self):
        targets: list = []

        class _Handle:
            def start(self) -> None:
                return None

            def is_alive(self) -> bool:
                return False

            def join(self, timeout=None) -> None:
                return None

        def spawn(target, *, name=None):
            targets.append((name, target))
            return _Handle()

        return spawn, targets

    def _patch_spawn(self, spawn) -> None:
        original = plugin.spawn_context_thread
        plugin.spawn_context_thread = spawn
        self.addCleanup(setattr, plugin, "spawn_context_thread", original)

    def test_single_flight_and_guaranteed_release(self) -> None:
        provider = self.provider()
        spawn, targets = self._fake_spawn()
        self._patch_spawn(spawn)

        for index in range(5):
            provider.queue_prefetch(f"release train question number {index}")

        self.assertEqual(1, len(targets), "ambient recalls stacked past the limit")
        self.assertEqual("cortex-prefetch", targets[0][0])
        with provider._lock:
            self.assertEqual(1, len(provider._prefetch_inflight))

        # The in-flight warm fails: the key is released and negatively cached.
        self.state.fail = True
        _name, target = targets[0]
        target()
        key = provider._cache_key("release train question number 0", "")
        with provider._lock:
            self.assertEqual(set(), provider._prefetch_inflight)
            self.assertIn(key, provider._prefetch_fail_until)
        self.assertEqual(1, provider.recall_status()["prefetch"]["failures"])

    def test_open_circuit_spawns_zero_threads(self) -> None:
        provider = self.provider()
        client = provider._bind_client()
        client._circuit_state = "open"
        client._circuit_open_until = time.monotonic() + 30.0

        spawn, targets = self._fake_spawn()
        self._patch_spawn(spawn)
        provider.queue_prefetch("when do releases train leave?")
        self.assertEqual(0, len(targets), "a doomed prefetch thread was spawned")
        with provider._lock:
            self.assertEqual(set(), provider._prefetch_inflight)


if __name__ == "__main__":  # pragma: no cover - manual invocation
    unittest.main()
