"""Hermetic ``unittest`` suite for the local Cortex client lifecycle.

Covers canonical cross-platform path/scope resolution, loopback daemon
discovery, managed mock-daemon startup on an ephemeral ``127.0.0.1`` port,
context-manager + explicit ``.close()`` + ``atexit`` process-group teardown,
bounded startup timeout and missing-binary diagnostics, ``offline=True``
zero-external-network behavior, typed sync/async clients, and ``.doctor()``
verification. Standard library only.
"""

from __future__ import annotations

import ast
import asyncio
import atexit
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional
from unittest import mock

SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from cortex_memory import AsyncCortexClient, CortexClient, CortexError  # noqa: E402
from cortex_memory.local import (  # noqa: E402
    DAEMON_EXECUTABLE_CANDIDATES,
    DEFAULT_LOCAL_BASE_URL,
    DEFAULT_LOCAL_SCOPE,
    LocalCortexError,
    LocalCortexProcess,
    LocalLaunchContext,
    default_local_db_path,
    discover_local_daemon_command,
    find_local_cli_entrypoint,
    is_loopback_url,
    local_db_path,
    open_local_cortex,
    open_local_cortex_async,
    probe_local_daemon,
    reserve_ephemeral_port,
    resolve_local_db_path,
    resolve_local_scope,
)


MOCK_DAEMON_SOURCE = r'''
import argparse
import json
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

parser = argparse.ArgumentParser()
parser.add_argument("--host", default="127.0.0.1")
parser.add_argument("--port", type=int, required=True)
parser.add_argument("--db", required=True)
parser.add_argument("--scope", default="scope:private")
parser.add_argument("--pid-file", default="")
parser.add_argument("--child-pid-file", default="")
parser.add_argument("--spawn-child", action="store_true")
parser.add_argument("--hang", action="store_true")
parser.add_argument("--log-file", default="")
args = parser.parse_args()

if args.pid_file:
    with open(args.pid_file, "w", encoding="utf-8") as fh:
        fh.write(str(__import__("os").getpid()))

if args.hang:
    time.sleep(30)

if args.spawn_child:
    child = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(60)"]
    )
    if args.child_pid_file:
        with open(args.child_pid_file, "w", encoding="utf-8") as fh:
            fh.write(str(child.pid))

def log(entry):
    if args.log_file:
        with open(args.log_file, "a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry) + "\n")

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *items):
        return

    def _send(self, status, payload):
        data = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        route = self.path.split("?")[0]
        log({"method": "GET", "path": self.path, "apiKey": self.headers.get("X-API-Key")})
        if route == "/health":
            self._send(
                200,
                {
                    "status": "ok",
                    "ok": True,
                    "version": "2.3.1",
                    "engine": "sqlite",
                    "scope": args.scope,
                    "scopeId": args.scope,
                    "storePath": args.db,
                    "apiKeyRequired": False,
                    "scopes": 1,
                },
            )
            return
        self._send(404, {"success": False, "code": "not_found", "error": "missing"})

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
        route = self.path.split("?")[0]
        log({"method": "POST", "path": self.path, "body": body})
        if route == "/v1/verify":
            self._send(200, {"success": True, "status": "ok", "entries": 3})
            return
        if route == "/v1/record":
            self._send(
                200,
                {
                    "success": True,
                    "evidenceId": "ev_local_1",
                    "status": "recorded",
                    "scopeId": body.get("scope") or body.get("scopeId") or args.scope,
                },
            )
            return
        if route == "/v1/recall":
            self._send(
                200,
                {
                    "success": True,
                    "status": "ok",
                    "items": [{"id": "ev_local_1", "scopeId": args.scope, "content": "probe"}],
                    "fencedContext": "probe",
                },
            )
            return
        if route == "/v1/forget":
            self._send(
                200,
                {
                    "success": True,
                    "status": "forgotten",
                    "evidenceId": body.get("evidenceId") or body.get("evidence_id") or "ev_local_1",
                },
            )
            return
        self._send(404, {"success": False, "code": "not_found", "error": "missing"})

server = ThreadingHTTPServer((args.host, args.port), Handler)
server.serve_forever()
'''


def _free_ephemeral_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    proc_stat = Path(f"/proc/{pid}/stat")
    try:
        fields = proc_stat.read_text(encoding="utf-8").split()
        if len(fields) > 2 and fields[2] == "Z":
            return False
    except OSError:
        pass
    return True


def _assert_pid_gone(test: unittest.TestCase, pid: int, timeout: float = 3.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if not _pid_alive(pid):
            return
        time.sleep(0.02)
    test.fail(f"process {pid} is still alive after teardown")


class _InProcessHealthServer:
    """Loopback HTTP stub recording /health requests."""

    def __init__(self, *, store_path: str = "", status_payload: Optional[dict] = None) -> None:
        self.state = type("State", (), {})()
        self.state.requests: List[Dict[str, Any]] = []
        self.state.store_path = store_path
        self.state.status_payload = status_payload
        self.state.lock = threading.Lock()
        state = self.state

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: object) -> None:
                return

            def _send(self, status: int, payload: dict) -> None:
                data = json.dumps(payload).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self) -> None:  # noqa: N802
                with state.lock:
                    state.requests.append(
                        {
                            "method": "GET",
                            "path": self.path,
                            "apiKey": self.headers.get("X-API-Key"),
                            "userAgent": self.headers.get("User-Agent"),
                        }
                    )
                if self.path.split("?")[0] != "/health":
                    self._send(404, {"success": False, "code": "not_found"})
                    return
                if state.status_payload is not None:
                    self._send(200, dict(state.status_payload))
                    return
                payload = {
                    "status": "ok",
                    "ok": True,
                    "version": "2.3.1",
                    "engine": "sqlite",
                    "scope": DEFAULT_LOCAL_SCOPE,
                    "scopes": 1,
                    "apiKeyRequired": False,
                }
                if state.store_path:
                    payload["storePath"] = state.store_path
                self._send(200, payload)

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length") or 0)
                if length:
                    self.rfile.read(length)
                with state.lock:
                    state.requests.append({"method": "POST", "path": self.path})
                if self.path.split("?")[0] == "/v1/verify":
                    self._send(200, {"success": True, "status": "ok"})
                    return
                self._send(404, {"success": False, "code": "not_found"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.state = self.state  # type: ignore[attr-defined]
        self.thread = threading.Thread(
            target=self.server.serve_forever,
            kwargs={"poll_interval": 0.02},
            daemon=True,
        )
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=3)


class _MockDaemonHarness:
    """Shared temp mock-daemon script and command factories."""

    script_path: Path

    @classmethod
    def setUpClass(cls) -> None:
        cls._tempdir = tempfile.mkdtemp(prefix="cortex-local-sdk-")
        cls.script_path = Path(cls._tempdir) / "mock_cortex_daemon.py"
        cls.script_path.write_text(MOCK_DAEMON_SOURCE, encoding="utf-8")

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls._tempdir, ignore_errors=True)

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="cortex-local-test-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.calls: List[Dict[str, Any]] = []

    def make_factory(
        self,
        *,
        pid_file: Optional[Path] = None,
        child_pid_file: Optional[Path] = None,
        spawn_child: bool = False,
        extra: Optional[List[str]] = None,
        log_file: Optional[Path] = None,
    ):
        script = str(self.script_path)
        calls = self.calls

        def factory(host, port, db_path, scope, offline):
            calls.append(
                {
                    "host": host,
                    "port": port,
                    "db_path": db_path,
                    "scope": scope,
                    "offline": offline,
                }
            )
            argv = [
                sys.executable,
                script,
                "--host",
                host,
                "--port",
                str(port),
                "--db",
                db_path,
                "--scope",
                scope,
            ]
            if pid_file is not None:
                argv.extend(["--pid-file", str(pid_file)])
            if child_pid_file is not None:
                argv.extend(["--child-pid-file", str(child_pid_file)])
            if spawn_child:
                argv.append("--spawn-child")
            if log_file is not None:
                argv.extend(["--log-file", str(log_file)])
            argv.extend(extra or [])
            return argv

        return factory


class LocalPathResolutionTests(unittest.TestCase):
    def test_linux_and_macos_use_home_dot_cortex(self) -> None:
        home = str(self.tmp_home())
        self.assertEqual(
            resolve_local_db_path(home=home, platform="linux", env={}),
            Path(home) / ".cortex" / "cortex.db",
        )
        self.assertEqual(
            resolve_local_db_path(home=home, platform="darwin", env={}),
            Path(home) / ".cortex" / "cortex.db",
        )
        self.assertEqual(local_db_path(home=home, platform="linux", env={}),
                         Path(home) / ".cortex" / "cortex.db")
        self.assertEqual(default_local_db_path(home=home, platform="linux", env={}),
                         Path(home) / ".cortex" / "cortex.db")

    def test_windows_prefers_localappdata(self) -> None:
        home = str(self.tmp_home())
        local = str(self.tmp_home("localappdata-"))
        self.assertEqual(
            resolve_local_db_path(
                platform="win32",
                home=home,
                env={"LOCALAPPDATA": local},
            ),
            Path(local) / "cortex" / "cortex.db",
        )

    def test_windows_falls_back_to_home(self) -> None:
        home = str(self.tmp_home())
        self.assertEqual(
            resolve_local_db_path(platform="win32", home=home, env={}),
            Path(home) / ".cortex" / "cortex.db",
        )
        self.assertEqual(
            resolve_local_db_path(
                platform="win32", home=home, env={"LOCALAPPDATA": "  "}
            ),
            Path(home) / ".cortex" / "cortex.db",
        )

    def test_env_home_used_when_home_not_given(self) -> None:
        home = str(self.tmp_home())
        self.assertEqual(
            resolve_local_db_path(platform="linux", env={"HOME": home}),
            Path(home) / ".cortex" / "cortex.db",
        )
        win_home = str(self.tmp_home("winhome-"))
        self.assertEqual(
            resolve_local_db_path(
                platform="win32",
                env={"USERPROFILE": win_home},
            ),
            Path(win_home) / ".cortex" / "cortex.db",
        )

    def test_explicit_db_wins_and_expands_tilde_with_home(self) -> None:
        home = str(self.tmp_home())
        explicit = str(self.tmp_home("db-")) + "/custom.db"
        self.assertEqual(
            resolve_local_db_path(explicit, platform="win32", env={"LOCALAPPDATA": "/x"}),
            Path(explicit),
        )
        self.assertEqual(
            resolve_local_db_path("~/nested/cortex.db", home=home, platform="linux", env={}),
            Path(home) / "nested" / "cortex.db",
        )

    def test_scope_resolution_defaults_and_canonicalizes(self) -> None:
        self.assertEqual(resolve_local_scope(), "scope:private")
        self.assertEqual(resolve_local_scope(None), "scope:private")
        self.assertEqual(resolve_local_scope("private"), "scope:private")
        self.assertEqual(resolve_local_scope("scope:private"), "scope:private")
        self.assertEqual(resolve_local_scope("team-platform"), "scope:team-platform")
        self.assertEqual(resolve_local_scope("scope:team-platform"), "scope:team-platform")
        self.assertEqual(resolve_local_scope(scope_id="private"), "scope:private")
        with self.assertRaises(LocalCortexError) as ctx:
            resolve_local_scope("scope:team", scope_id="scope:other")
        self.assertEqual(ctx.exception.code, "invalid_options")
        with self.assertRaises(LocalCortexError) as ctx:
            resolve_local_scope("scope:")
        self.assertEqual(ctx.exception.code, "invalid_options")

    def test_loopback_url_detection(self) -> None:
        for url in (
            "http://127.0.0.1:8787",
            "http://localhost:8787/",
            "http://[::1]:8787",
        ):
            with self.subTest(url=url):
                self.assertTrue(is_loopback_url(url))
        for url in (
            "http://192.0.2.10:8787",
            "http://example.com:8787",
            "not-a-url",
            "",
        ):
            with self.subTest(url=url):
                self.assertFalse(is_loopback_url(url))

    def test_default_constants(self) -> None:
        self.assertEqual(DEFAULT_LOCAL_SCOPE, "scope:private")
        self.assertEqual(DEFAULT_LOCAL_BASE_URL, "http://127.0.0.1:8787")
        self.assertEqual(DAEMON_EXECUTABLE_CANDIDATES, ("cortexd", "cortex", "bun", "node"))

    def test_local_module_imports_stdlib_only(self) -> None:
        source = (SDK_ROOT / "cortex_memory" / "local.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        stdlib = set(sys.stdlib_module_names)
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    root_name = alias.name.split(".")[0]
                    self.assertIn(root_name, stdlib, f"non-stdlib import {alias.name}")
            elif isinstance(node, ast.ImportFrom):
                if node.level:
                    continue
                root_name = (node.module or "").split(".")[0]
                self.assertIn(root_name, stdlib, f"non-stdlib import {node.module}")

    def test_no_new_cortex_env_var_names(self) -> None:
        source = (SDK_ROOT / "cortex_memory" / "local.py").read_text(encoding="utf-8")
        env_names = set(
            __import__("re").findall(r'["\\\'](CORTEX_[A-Z0-9_]+)["\\\']', source)
        )
        # Existing names only (none are introduced by local.py today).
        self.assertEqual(env_names, set())

    def tmp_home(self, prefix: str = "home-") -> Path:
        path = Path(tempfile.mkdtemp(prefix=prefix))
        self.addCleanup(shutil.rmtree, path, True)
        return path


class LocalDiscoveryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="cortex-local-discovery-"))
        self.addCleanup(shutil.rmtree, self.tmp, True)

    def test_discovers_running_loopback_daemon_and_does_not_launch(self) -> None:
        db_path = self.tmp / "cortex.db"
        server = _InProcessHealthServer(store_path=str(db_path))
        self.addCleanup(server.close)
        launch_calls: List[Any] = []

        def factory(**kwargs: Any) -> List[str]:
            launch_calls.append(kwargs)
            return [sys.executable, "-c", "raise SystemExit(99)"]

        client = open_local_cortex(
            db_path=db_path,
            base_url=server.url,
            scope="private",
            api_key="test-local-key",
            command_factory=factory,
            timeout_s=2.0,
            startup_timeout=2.0,
            poll_interval=0.02,
        )
        try:
            self.assertIsInstance(client, CortexClient)
            self.assertIsInstance(client, LocalCortexProcess)
            self.assertFalse(client.managed)
            self.assertEqual(client.source, "discovered")
            self.assertIsNone(client.pid)
            self.assertIsNone(client.command)
            self.assertEqual(client.base_url, server.url)
            self.assertEqual(client.scope, "scope:private")
            self.assertEqual(client.scope_id, "scope:private")
            self.assertEqual(client.db_path, db_path)
            self.assertEqual(launch_calls, [])
            self.assertTrue(server.state.requests)
            self.assertEqual(server.state.requests[0]["path"], "/health")
            self.assertEqual(server.state.requests[0]["apiKey"], "test-local-key")
            self.assertIn("cortex-python/", server.state.requests[0]["userAgent"])

            healthy = client.health()
            self.assertEqual(healthy["status"], "ok")
            report = client.doctor()
            self.assertTrue(report["ok"])
            self.assertTrue(report["healthy"])
            self.assertEqual(report["status"], "ok")
            self.assertEqual(report["source"], "discovered")
            self.assertFalse(report["managed"])
            self.assertTrue(report["checks"]["health"]["ok"])
            self.assertTrue(report["checks"]["store_path"]["ok"])
            self.assertEqual(report["errors"], [])
            self.assertEqual(report["scope"], "scope:private")
            self.assertEqual(report["dbPath"], str(db_path))
            self.assertEqual(report["daemonUrl"], server.url)
        finally:
            client.close()

        # Closing a discovered daemon never kills the external server.
        self.assertEqual(probe_local_daemon(server.url)["status"], "ok")
        self.assertTrue(client.closed)
        self.assertFalse(client.running)
        # Idempotent close and POST-free doctor can still inspect external daemon.
        client.close()

    def test_discovered_close_keeps_server_alive_and_resolves_canonical_defaults(self) -> None:
        server = _InProcessHealthServer(store_path="")
        self.addCleanup(server.close)
        with open_local_cortex(base_url=server.url, timeout_s=2.0) as client:
            self.assertIsInstance(client, CortexClient)
            self.assertEqual(client.scope, "scope:private")
            self.assertFalse(client.managed)
            self.assertEqual(client.doctor()["source"], "discovered")
        self.assertEqual(probe_local_daemon(server.url)["status"], "ok")

    def test_unhealthy_health_payload_is_not_discovered(self) -> None:
        server = _InProcessHealthServer(status_payload={"status": "starting", "ok": False})
        self.addCleanup(server.close)
        self.assertIsNone(probe_local_daemon(server.url))

    def test_offline_loopback_probe_still_works(self) -> None:
        server = _InProcessHealthServer()
        self.addCleanup(server.close)
        with open_local_cortex(base_url=server.url, offline=True, timeout_s=2.0) as client:
            self.assertTrue(client.offline)
            self.assertFalse(client.managed)
            self.assertEqual(client.source, "discovered")
            report = client.doctor()
            self.assertTrue(report["ok"])
            self.assertTrue(report["offline"])
            self.assertTrue(report["checks"]["offline"]["offline"])

    def test_offline_skips_non_loopback_probe(self) -> None:
        self.assertIsNone(probe_local_daemon("http://192.0.2.10:8787", offline=True))

    def test_probe_returns_none_for_unreachable_and_alias(self) -> None:
        port = _free_ephemeral_port()
        self.assertIsNone(probe_local_daemon(f"http://127.0.0.1:{port}"))
        from cortex_memory.local import discover_local_daemon

        self.assertIsNone(discover_local_daemon(f"http://127.0.0.1:{port}"))

    def test_auto_start_false_reports_daemon_unavailable(self) -> None:
        port = _free_ephemeral_port()
        with self.assertRaises(LocalCortexError) as ctx:
            open_local_cortex(
                base_url=f"http://127.0.0.1:{port}",
                db_path=self.tmp / "cortex.db",
                auto_start=False,
                timeout_s=1.0,
                health_timeout=0.2,
            )
        self.assertEqual(ctx.exception.code, "daemon_unavailable")
        self.assertIsInstance(ctx.exception, CortexError)
        self.assertIn("daemon_unavailable", str(ctx.exception))


class _ManagedBaseTest(_MockDaemonHarness, unittest.TestCase):
    pass


class ManagedDaemonTests(_ManagedBaseTest):
    def test_managed_startup_record_doctor_and_explicit_close(self) -> None:
        pid_file = self.tmp / "daemon.pid"
        client = open_local_cortex(
            db_path=self.tmp / "cortex.db",
            command_factory=self.make_factory(pid_file=pid_file),
            discover_existing=False,
            startup_timeout=5.0,
            poll_interval=0.02,
            health_timeout=0.2,
            timeout_s=3.0,
        )
        self.addCleanup(client.close)
        self.assertIsInstance(client, CortexClient)
        self.assertIsInstance(client, LocalCortexProcess)
        self.assertTrue(client.managed)
        self.assertEqual(client.source, "managed")
        self.assertTrue(client.ready)
        self.assertTrue(client.running)
        self.assertEqual(client.scope, "scope:private")
        self.assertEqual(client.scope_id, "scope:private")
        self.assertEqual(client.db_path, self.tmp / "cortex.db")
        self.assertEqual(len(self.calls), 1)
        call = self.calls[0]
        self.assertEqual(call["host"], "127.0.0.1")
        self.assertIsInstance(call["port"], int)
        self.assertGreater(call["port"], 0)
        self.assertEqual(call["scope"], "scope:private")
        self.assertEqual(call["db_path"], str(self.tmp / "cortex.db"))
        self.assertFalse(call["offline"])
        self.assertEqual(client.base_url, f"http://127.0.0.1:{call['port']}")
        self.assertIsInstance(client.pid, int)
        self.assertEqual(str(client.pid), pid_file.read_text(encoding="utf-8").strip())
        self.assertIsNotNone(client.command)
        self.assertIn(str(self._script_or_path()), " ".join(client.command or ()))
        self.assertEqual(client.launch_context.port, call["port"])
        self.assertEqual(client.launch_context.db_path, self.tmp / "cortex.db")

        recorded = client.record("local managed memory")
        self.assertTrue(recorded["success"])
        self.assertEqual(recorded["evidenceId"], "ev_local_1")
        report = client.doctor()
        self.assertTrue(report["ok"])
        self.assertEqual(report["source"], "managed")
        self.assertTrue(report["managed"])
        self.assertEqual(report["pid"], client.pid)
        self.assertEqual(report["version"], "2.3.1")
        self.assertEqual(report["health"]["status"], "ok")
        self.assertTrue(report["checks"]["process"]["ok"])
        self.assertTrue(report["checks"]["store_path"]["ok"])
        verified = client.doctor(verify=True)
        self.assertTrue(verified["ok"])
        self.assertTrue(verified["checks"]["verify"]["ok"])
        disposable = client.doctor(disposable=True)
        self.assertTrue(disposable["ok"])
        self.assertTrue(disposable["checks"]["disposable"]["ok"])

        pid = client.pid
        assert pid is not None
        client.close()
        self.assertTrue(client.closed)
        self.assertFalse(client.running)
        _assert_pid_gone(self, pid)
        # Explicit close is idempotent.
        client.close()

    def _script_or_path(self) -> str:
        return self.script_path.name

    def test_context_manager_teardown_and_exception_cleanup(self) -> None:
        pid_file = self.tmp / "ctx.pid"
        with open_local_cortex(
            db_path=self.tmp / "ctx.db",
            command_factory=self.make_factory(pid_file=pid_file),
            discover_existing=False,
            startup_timeout=5.0,
            poll_interval=0.02,
            health_timeout=0.2,
            timeout_s=3.0,
        ) as client:
            self.assertIsInstance(client, CortexClient)
            self.assertIsInstance(client, LocalCortexProcess)
            pid = client.pid
            assert pid is not None
            self.assertEqual(str(pid), pid_file.read_text(encoding="utf-8").strip())
            self.assertTrue(_pid_alive(pid))
        self.assertTrue(client.closed)
        self.assertFalse(client.running)
        _assert_pid_gone(self, pid)

        exc_pid_file = self.tmp / "exc.pid"
        captured: Dict[str, int] = {}
        with self.assertRaises(RuntimeError):
            with open_local_cortex(
                db_path=self.tmp / "exc.db",
                command_factory=self.make_factory(pid_file=exc_pid_file),
                discover_existing=False,
                startup_timeout=5.0,
                poll_interval=0.02,
                health_timeout=0.2,
                timeout_s=3.0,
            ) as client:
                assert client.pid is not None
                captured["pid"] = client.pid
                self.assertTrue(_pid_alive(captured["pid"]))
                raise RuntimeError("boom")
        _assert_pid_gone(self, captured["pid"])
        self.assertTrue(client.closed)

    def test_atexit_callback_tears_down_managed_group(self) -> None:
        pid_file = self.tmp / "atexit.pid"
        registered: List[Any] = []
        original_register = atexit.register

        def capture(fn: Any, *args: Any, **kwargs: Any) -> Any:
            registered.append(fn)
            return original_register(fn, *args, **kwargs)

        proc = LocalCortexProcess(
            db_path=self.tmp / "atexit.db",
            command_factory=self.make_factory(pid_file=pid_file),
            discover_existing=False,
            startup_timeout=5.0,
            poll_interval=0.02,
            health_timeout=0.2,
            timeout_s=3.0,
        )
        with mock.patch.object(atexit, "register", side_effect=capture):
            proc.start()
        try:
            pid = proc.pid
            assert pid is not None
            self.assertTrue(_pid_alive(pid))
            self.assertTrue(registered)
            callback = registered[-1]
            callback()
            _assert_pid_gone(self, pid)
            self.assertTrue(proc.closed)
        finally:
            proc.close()

    def test_process_group_teardown_reaps_spawned_child(self) -> None:
        pid_file = self.tmp / "group.pid"
        child_file = self.tmp / "group.child.pid"
        with open_local_cortex(
            db_path=self.tmp / "group.db",
            command_factory=self.make_factory(
                pid_file=pid_file,
                child_pid_file=child_file,
                spawn_child=True,
            ),
            discover_existing=False,
            startup_timeout=5.0,
            poll_interval=0.02,
            health_timeout=0.2,
            timeout_s=3.0,
        ) as client:
            parent_pid = client.pid
            assert parent_pid is not None
            # The mock writes child pid before serving; wait for it.
            deadline = time.monotonic() + 2.0
            while not child_file.exists() and time.monotonic() < deadline:
                time.sleep(0.02)
            child_pid = int(child_file.read_text(encoding="utf-8").strip())
            self.assertTrue(_pid_alive(parent_pid))
            self.assertTrue(_pid_alive(child_pid))
        _assert_pid_gone(self, parent_pid)
        _assert_pid_gone(self, child_pid)

    def test_direct_process_context_manager_and_lazy_client(self) -> None:
        pid_file = self.tmp / "direct.pid"
        proc = LocalCortexProcess(
            db_path=self.tmp / "direct.db",
            command_factory=self.make_factory(pid_file=pid_file),
            discover_existing=False,
            startup_timeout=5.0,
            poll_interval=0.02,
            health_timeout=0.2,
            timeout_s=3.0,
        )
        self.assertEqual(proc.source, "pending")
        self.assertFalse(proc.ready)
        with proc as client:
            self.assertIsInstance(client, CortexClient)
            self.assertTrue(proc.ready)
            self.assertTrue(proc.managed)
            self.assertEqual(proc.doctor()["ok"], True)
            self.assertEqual(client.base_url, proc.base_url)
            pid = proc.pid
            assert pid is not None
            self.assertTrue(_pid_alive(pid))
        _assert_pid_gone(self, pid)
        self.assertTrue(proc.closed)

        second_pid_file = self.tmp / "lazy.pid"
        lazy = LocalCortexProcess(
            db_path=self.tmp / "lazy.db",
            command_factory=self.make_factory(pid_file=second_pid_file),
            discover_existing=False,
            startup_timeout=5.0,
            poll_interval=0.02,
            health_timeout=0.2,
            timeout_s=3.0,
        )
        try:
            lazy_client = lazy.client
            self.assertIsInstance(lazy_client, CortexClient)
            self.assertTrue(lazy.ready)
            self.assertEqual(lazy_client.health()["status"], "ok")
            pid = lazy.pid
            assert pid is not None
            lazy_client.close()
            _assert_pid_gone(self, pid)
            self.assertTrue(lazy.closed)
        finally:
            lazy.close()

    def test_discovery_miss_launches_managed_ephemeral_daemon(self) -> None:
        configured_port = _free_ephemeral_port()
        configured_url = f"http://127.0.0.1:{configured_port}"
        client = open_local_cortex(
            db_path=self.tmp / "miss.db",
            base_url=configured_url,
            command_factory=self.make_factory(),
            startup_timeout=5.0,
            poll_interval=0.02,
            health_timeout=0.2,
            timeout_s=3.0,
        )
        try:
            self.assertTrue(client.managed)
            self.assertEqual(client.source, "managed")
            self.assertNotEqual(client.base_url, configured_url)
            self.assertNotEqual(self.calls[-1]["port"], configured_port)
            self.assertTrue(client.base_url.startswith("http://127.0.0.1:"))
            self.assertTrue(client.doctor()["ok"])
        finally:
            client.close()

    def test_offline_non_loopback_skips_probe_and_launches_managed(self) -> None:
        recorded_urls: List[str] = []
        import cortex_memory.local as local_mod

        original = local_mod._health_request

        def recording(base_url: str, **kwargs: Any) -> Any:
            recorded_urls.append(base_url)
            return original(base_url, **kwargs)

        with mock.patch.object(local_mod, "_health_request", side_effect=recording):
            client = open_local_cortex(
                db_path=self.tmp / "offline.db",
                base_url="http://192.0.2.10:8787",
                offline=True,
                command_factory=self.make_factory(),
                startup_timeout=5.0,
                poll_interval=0.02,
                health_timeout=0.2,
                timeout_s=3.0,
            )
            try:
                self.assertTrue(client.offline)
                self.assertTrue(client.managed)
                self.assertTrue(client.base_url.startswith("http://127.0.0.1:"))
                report = client.doctor()
                self.assertTrue(report["ok"])
                self.assertTrue(report["offline"])
                self.assertEqual(self.calls[-1]["offline"], True)
                self.assertNotIn("http://192.0.2.10:8787", recorded_urls)
                self.assertTrue(recorded_urls)
                for url in recorded_urls:
                    self.assertTrue(is_loopback_url(url), url)
            finally:
                client.close()

    def test_command_factory_receives_launch_context_object(self) -> None:
        captured: List[LocalLaunchContext] = []

        def factory(ctx: LocalLaunchContext, port: int):
            captured.append(ctx)
            return [
                sys.executable,
                str(self.script_path),
                "--host",
                ctx.host,
                "--port",
                str(port),
                "--db",
                str(ctx.db_path),
                "--scope",
                ctx.scope,
                "--pid-file",
                str(self.tmp / "ctxobj.pid"),
            ]

        client = open_local_cortex(
            db_path=self.tmp / "ctxobj.db",
            scope="team",
            offline=True,
            command_factory=factory,
            discover_existing=False,
            startup_timeout=5.0,
            poll_interval=0.02,
            health_timeout=0.2,
            timeout_s=3.0,
        )
        try:
            self.assertEqual(len(captured), 1)
            ctx = captured[0]
            self.assertEqual(ctx.host, "127.0.0.1")
            self.assertEqual(ctx.scope, "scope:team")
            self.assertEqual(ctx.dbPath, str(self.tmp / "ctxobj.db"))
            self.assertEqual(ctx.scopeId, "scope:team")
            self.assertEqual(ctx.baseUrl, client.base_url)
            self.assertTrue(ctx.offline)
            self.assertTrue(ctx["offline"])
            self.assertEqual(ctx["port"], client.launch_context.port)
            self.assertEqual(client.scope, "scope:team")
        finally:
            client.close()

    def test_startup_timeout_kills_managed_process_and_diagnoses(self) -> None:
        pid_file = self.tmp / "timeout.pid"
        script = (
            "import os, time; "
            f"open({str(pid_file)!r}, 'w').write(str(os.getpid())); "
            "time.sleep(30)"
        )

        def factory(**kwargs: Any):
            return [sys.executable, "-c", script]

        proc = LocalCortexProcess(
            db_path=self.tmp / "timeout.db",
            command_factory=factory,
            discover_existing=False,
            startup_timeout=0.25,
            poll_interval=0.02,
            health_timeout=0.1,
            terminate_grace=0.3,
        )
        started = time.monotonic()
        with self.assertRaises(LocalCortexError) as ctx:
            proc.start()
        elapsed = time.monotonic() - started
        self.assertLess(elapsed, 5.0)
        self.assertEqual(ctx.exception.code, "startup_timeout")
        self.assertIsInstance(ctx.exception, CortexError)
        self.assertIn("startup_timeout", str(ctx.exception))
        self.assertIn("timeout", str(ctx.exception).lower())
        self.assertIn("127.0.0.1", str(ctx.exception))
        self.assertEqual(ctx.exception.details["timeout_s"], 0.25)
        self.assertTrue(ctx.exception.details["command"])
        self.assertFalse(proc.ready)
        self.assertFalse(proc.running)
        self.assertTrue(pid_file.exists())
        _assert_pid_gone(self, int(pid_file.read_text(encoding="utf-8").strip()))
        proc.close()

    def test_early_exit_reports_exit_code_and_captured_stderr(self) -> None:
        script = (
            "import sys; "
            "sys.stderr.write('boom-stderr'); "
            "sys.stderr.flush(); "
            "sys.stdout.write('out-line'); "
            "sys.stdout.flush(); "
            "sys.exit(7)"
        )

        def factory(**kwargs: Any):
            return [sys.executable, "-c", script]

        with self.assertRaises(LocalCortexError) as ctx:
            open_local_cortex(
                db_path=self.tmp / "early.db",
                command_factory=factory,
                discover_existing=False,
                startup_timeout=5.0,
                poll_interval=0.02,
                health_timeout=0.2,
            )
        exc = ctx.exception
        self.assertEqual(exc.code, "startup_failed")
        self.assertEqual(exc.details["exit_code"], 7)
        self.assertIn("exit code 7", str(exc))
        self.assertIn("boom-stderr", str(exc))
        self.assertIn("out-line", exc.details["stdout"])
        self.assertIn("boom-stderr", exc.details["stderr"])
        self.assertEqual(exc.details["command"][0], sys.executable)

    def test_missing_binary_and_missing_entrypoint_diagnostics(self) -> None:
        with self.assertRaises(LocalCortexError) as ctx:
            open_local_cortex(
                db_path=self.tmp / "missing.db",
                executable="definitely-missing-cortex-binary",
                discover_existing=False,
                startup_timeout=1.0,
            )
        self.assertEqual(ctx.exception.code, "missing_binary")
        self.assertIn("definitely-missing-cortex-binary", str(ctx.exception))
        self.assertIn("missing_binary", str(ctx.exception))
        self.assertEqual(ctx.exception.details["searched"], ["definitely-missing-cortex-binary"])

        with self.assertRaises(LocalCortexError) as ctx:
            open_local_cortex(
                db_path=self.tmp / "missing.db",
                which=lambda name, path=None: None,
                discover_existing=False,
                startup_timeout=1.0,
            )
        self.assertEqual(ctx.exception.code, "missing_binary")
        message = str(ctx.exception)
        for candidate in ("cortexd", "cortex", "bun", "node"):
            self.assertIn(candidate, message)
        self.assertEqual(ctx.exception.details["searched"], list(DAEMON_EXECUTABLE_CANDIDATES))
        self.assertTrue(ctx.exception.details["attempts"])
        self.assertTrue(all(not item["found"] for item in ctx.exception.details["attempts"]))

        with mock.patch("cortex_memory.local.find_local_cli_entrypoint", return_value=None):
            with self.assertRaises(LocalCortexError) as ctx:
                open_local_cortex(
                    db_path=self.tmp / "missing-entry.db",
                    which=lambda name, path=None: "/fake/bun" if name == "bun" else None,
                    discover_existing=False,
                    startup_timeout=1.0,
                )
        self.assertEqual(ctx.exception.code, "missing_entrypoint")
        self.assertIn("entrypoint", str(ctx.exception).lower())
        self.assertIn("bun", str(ctx.exception))

    def test_popen_file_not_found_is_wrapped_as_missing_binary(self) -> None:
        def factory(**kwargs: Any):
            return ["/definitely/not/a/real/executable"]

        with self.assertRaises(LocalCortexError) as ctx:
            open_local_cortex(
                db_path=self.tmp / "popen-missing.db",
                command_factory=factory,
                discover_existing=False,
                startup_timeout=1.0,
            )
        self.assertEqual(ctx.exception.code, "missing_binary")
        self.assertIn("missing_binary", str(ctx.exception))

    def test_command_factory_invalid_return_is_invalid_options(self) -> None:
        with self.assertRaises(LocalCortexError) as ctx:
            open_local_cortex(
                db_path=self.tmp / "invalid.db",
                command_factory=lambda **kwargs: 123,  # type: ignore[return-value]
                discover_existing=False,
                startup_timeout=1.0,
            )
        self.assertEqual(ctx.exception.code, "invalid_options")

    def test_explicit_command_sequence_is_used(self) -> None:
        pid_file = self.tmp / "explicit.pid"
        port = _free_ephemeral_port()
        command = [
            sys.executable,
            str(self.script_path),
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--db",
            str(self.tmp / "explicit.db"),
            "--scope",
            "scope:private",
            "--pid-file",
            str(pid_file),
        ]
        client = open_local_cortex(
            db_path=self.tmp / "explicit.db",
            command=command,
            port=port,
            discover_existing=False,
            startup_timeout=5.0,
            poll_interval=0.02,
            health_timeout=0.2,
            timeout_s=3.0,
        )
        try:
            self.assertEqual(client.command, tuple(command))
            self.assertTrue(client.managed)
            self.assertEqual(client.launch_context.kind, "custom")
            self.assertTrue(client.doctor()["ok"])
        finally:
            client.close()

    def test_discover_command_prefers_cortexd_then_cortex_then_bun_then_node(self) -> None:
        db_path = self.tmp / "discovery.db"
        fake_paths = {
            "cortexd": "/usr/local/bin/cortexd",
            "cortex": "/usr/local/bin/cortex",
            "bun": "/usr/local/bin/bun",
            "node": "/usr/bin/node",
        }
        for preferred in DAEMON_EXECUTABLE_CANDIDATES:
            available = DAEMON_EXECUTABLE_CANDIDATES[
                DAEMON_EXECUTABLE_CANDIDATES.index(preferred) :
            ]
            mapping = {name: fake_paths[name] for name in available}
            with self.subTest(preferred=preferred):
                argv, context = discover_local_daemon_command(
                    db_path=db_path,
                    port=12345,
                    scope="scope:private",
                    which=lambda name, path=None, mapping=mapping: mapping.get(name),
                    cli_entry=str(self._cli_entry()),
                )
                self.assertEqual(argv[0], fake_paths[preferred])
                self.assertEqual(context.kind, preferred)
                self.assertEqual(context.port, 12345)
                self.assertEqual(context.scope, "scope:private")
                self.assertEqual(context.db_path, db_path)
                if preferred == "cortexd":
                    self.assertEqual(argv[1:3], ["--db", str(db_path)])
                    self.assertIn("--http", argv)
                    self.assertIn("127.0.0.1:12345", argv)
                else:
                    self.assertIn("serve", argv)
                    self.assertIn("--port", argv)
                    self.assertIn("12345", argv)
                    self.assertIn("--db", argv)
                    self.assertIn(str(db_path), argv)
                    self.assertIn("--scope", argv)
                    self.assertIn("scope:private", argv)

    def _cli_entry(self) -> Path:
        entry = self.tmp / "bin.ts"
        entry.write_text("// cli entry\n", encoding="utf-8")
        return entry

    def test_find_cli_entrypoint_discovers_repo_and_explicit(self) -> None:
        explicit = self._cli_entry()
        self.assertEqual(
            find_local_cli_entrypoint(cli_entry=explicit),
            explicit,
        )
        discovered = find_local_cli_entrypoint(repo_root=SDK_ROOT.parents[1])
        self.assertIsNotNone(discovered)
        assert discovered is not None
        self.assertTrue(discovered.is_file())
        self.assertTrue(str(discovered).endswith("bin.ts"))

    def test_cli_entrypoint_missing_returns_none_and_bad_explicit(self) -> None:
        self.assertIsNone(find_local_cli_entrypoint(cli_entry=self.tmp / "nope.ts"))

    def test_reserve_ephemeral_port_is_free_loopback(self) -> None:
        port = reserve_ephemeral_port("127.0.0.1")
        self.assertGreater(port, 0)
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
            sock.bind(("127.0.0.1", port))

    def test_validation_errors(self) -> None:
        with self.assertRaises(LocalCortexError) as ctx:
            open_local_cortex(base_url="ftp://127.0.0.1:8787", discover_existing=False)
        self.assertEqual(ctx.exception.code, "invalid_options")
        with self.assertRaises(LocalCortexError) as ctx:
            open_local_cortex(db_path=self.tmp / "a.db", db=self.tmp / "b.db")
        self.assertEqual(ctx.exception.code, "invalid_options")
        with self.assertRaises(LocalCortexError) as ctx:
            LocalCortexProcess(startup_timeout=-1)
        self.assertEqual(ctx.exception.code, "invalid_options")
        with self.assertRaises(LocalCortexError) as ctx:
            LocalCortexProcess(poll_interval=0)
        self.assertEqual(ctx.exception.code, "invalid_options")
        with self.assertRaises(LocalCortexError) as ctx:
            LocalCortexProcess(port=99999)
        self.assertEqual(ctx.exception.code, "invalid_options")


class AsyncLocalClientTests(_ManagedBaseTest):
    def test_async_context_manager_managed_lifecycle_and_doctor(self) -> None:
        pid_file = self.tmp / "async.pid"

        async def run() -> None:
            factory = self.make_factory(pid_file=pid_file)
            async with open_local_cortex_async(
                db_path=self.tmp / "async.db",
                command_factory=factory,
                discover_existing=False,
                startup_timeout=5.0,
                poll_interval=0.02,
                health_timeout=0.2,
                timeout_s=3.0,
            ) as client:
                self.assertIsInstance(client, AsyncCortexClient)
                self.assertIsInstance(client, LocalCortexProcess)
                self.assertTrue(client.managed)
                self.assertEqual(client.source, "managed")
                pid = client.pid
                assert pid is not None
                self.assertTrue(_pid_alive(pid))
                healthy = await client.ahealth()
                self.assertEqual(healthy["status"], "ok")
                report = await client.doctor()
                self.assertTrue(report["ok"])
                self.assertTrue(report["managed"])
                self.assertEqual(report["source"], "managed")
                adoctor = await client.adoctor()
                self.assertTrue(adoctor["ok"])
                recorded = await client.arecord("async local memory")
                self.assertTrue(recorded.evidence_id)
            _assert_pid_gone(self, pid)
            self.assertTrue(client.closed)
            self.assertFalse(client.running)

        asyncio.run(run())

    def test_async_await_open_and_aclose(self) -> None:
        pid_file = self.tmp / "await.pid"

        async def run() -> None:
            client = await open_local_cortex_async(
                db_path=self.tmp / "await.db",
                command_factory=self.make_factory(pid_file=pid_file),
                discover_existing=False,
                startup_timeout=5.0,
                poll_interval=0.02,
                health_timeout=0.2,
                timeout_s=3.0,
            )
            self.assertIsInstance(client, AsyncCortexClient)
            self.assertIsInstance(client, LocalCortexProcess)
            pid = client.pid
            assert pid is not None
            self.assertTrue(_pid_alive(pid))
            self.assertEqual((await client.ahealth())["status"], "ok")
            await client.aclose()
            _assert_pid_gone(self, pid)
            self.assertTrue(client.closed)
            client.close()

        asyncio.run(run())

    def test_async_discovered_daemon(self) -> None:
        server = _InProcessHealthServer()
        self.addCleanup(server.close)

        async def run() -> None:
            async with open_local_cortex_async(
                base_url=server.url,
                offline=True,
                timeout_s=2.0,
            ) as client:
                self.assertIsInstance(client, AsyncCortexClient)
                self.assertFalse(client.managed)
                self.assertEqual(client.source, "discovered")
                report = await client.doctor()
                self.assertTrue(report["ok"])
                self.assertEqual(report["source"], "discovered")
                self.assertTrue(report["offline"])
            # Discovered server survives async close.
            self.assertEqual(probe_local_daemon(server.url)["status"], "ok")

        asyncio.run(run())

    def test_async_managed_timeout_and_missing_binary(self) -> None:
        pid_file = self.tmp / "async-timeout.pid"
        script = (
            "import os, time; "
            f"open({str(pid_file)!r}, 'w').write(str(os.getpid())); "
            "time.sleep(30)"
        )

        async def run() -> None:
            with self.assertRaises(LocalCortexError) as ctx:
                await open_local_cortex_async(
                    db_path=self.tmp / "async-timeout.db",
                    command_factory=lambda **kwargs: [sys.executable, "-c", script],
                    discover_existing=False,
                    startup_timeout=0.25,
                    poll_interval=0.02,
                    health_timeout=0.1,
                    terminate_grace=0.3,
                )
            self.assertEqual(ctx.exception.code, "startup_timeout")
            _assert_pid_gone(self, int(pid_file.read_text(encoding="utf-8").strip()))

        asyncio.run(run())

        with self.assertRaises(LocalCortexError) as ctx:
            open_local_cortex_async(
                executable="definitely-missing-async-binary",
                discover_existing=False,
            )
        self.assertEqual(ctx.exception.code, "missing_binary")

    def test_classmethod_local_hooks_return_typed_clients(self) -> None:
        server = _InProcessHealthServer()
        self.addCleanup(server.close)
        self.assertTrue(hasattr(CortexClient, "local"))
        self.assertTrue(hasattr(AsyncCortexClient, "local"))
        sync_client = CortexClient.local(base_url=server.url, timeout_s=2.0)
        try:
            self.assertIsInstance(sync_client, CortexClient)
            self.assertIsInstance(sync_client, LocalCortexProcess)
            self.assertFalse(sync_client.managed)
        finally:
            sync_client.close()

        async def run() -> None:
            async_client = AsyncCortexClient.local(base_url=server.url, timeout_s=2.0)
            try:
                self.assertIsInstance(async_client, AsyncCortexClient)
                self.assertIsInstance(async_client, LocalCortexProcess)
                healthy = await async_client.ahealth()
                self.assertEqual(healthy["status"], "ok")
            finally:
                async_client.close()

        asyncio.run(run())


if __name__ == "__main__":
    unittest.main()
