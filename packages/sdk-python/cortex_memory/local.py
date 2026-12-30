"""Local, zero-ceremony Cortex client lifecycle — standard library only.

``open_local_cortex()`` and ``open_local_cortex_async()`` make a Python caller
usable against a local Cortex store without any manual daemon or Node setup:

* Resolve the canonical local SQLite path (``~/.cortex/cortex.db`` on
  Linux/macOS, ``%LOCALAPPDATA%/cortex/cortex.db`` on Windows with a
  ``~/.cortex/cortex.db`` fallback) and the canonical ``scope:private`` scope.
* Probe a configured loopback daemon URL (default ``http://127.0.0.1:8787``)
  through ``GET /health`` and reuse it when it answers.
* Otherwise launch a managed daemon on a fresh ephemeral ``127.0.0.1`` port
  using discovered ``cortexd`` / ``cortex`` / ``bun`` / ``node`` executables,
  poll readiness with a bounded timeout, publish an ``atexit`` safety net and
  tear the whole process group down on context exit or ``.close()``.
* ``offline=True`` performs zero non-loopback network calls (loopback probes
  use a proxy-free opener).
* Return a typed :class:`~cortex_memory.client.CortexClient` or
  :class:`~cortex_memory.async_client.AsyncCortexClient` carrying a
  ``.doctor()`` verification helper and an idempotent ``.close()``.

Zero third-party dependencies; Python 3.10+ standard library only.  No new
Cortex environment variables are introduced — configuration is explicit
arguments plus the standard ``PATH`` / ``HOME`` / ``LOCALAPPDATA`` variables.

Example::

    from cortex_memory.local import open_local_cortex

    with open_local_cortex() as client:
        report = client.doctor()
        assert report["ok"], report["errors"]
        client.record("Deploys run on Fridays.")

    # Or explicitly:
    client = open_local_cortex(offline=True)
    try:
        client.health()
    finally:
        client.close()
"""

from __future__ import annotations

import atexit
import asyncio
import inspect
import ipaddress
import json
import os
import re
import shlex
import shutil
import signal
import socket
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Mapping, Optional, Sequence, Tuple, Union

from .async_client import AsyncCortexClient
from .client import (
    AuthStrippingRedirectHandler,
    DEFAULT_BASE_URL,
    DEFAULT_PRIVATE_SCOPE_ID,
    DEFAULT_TIMEOUT_S,
    SDK_VERSION,
    CortexClient,
    CortexError,
)

__all__ = [
    "CommandFactory",
    "DAEMON_EXECUTABLE_CANDIDATES",
    "DEFAULT_HEALTH_TIMEOUT_S",
    "DEFAULT_LOCAL_BASE_URL",
    "DEFAULT_LOCAL_HOST",
    "DEFAULT_LOCAL_PORT",
    "DEFAULT_LOCAL_SCOPE",
    "DEFAULT_POLL_INTERVAL_S",
    "DEFAULT_STARTUP_TIMEOUT_S",
    "DEFAULT_TERMINATE_GRACE_S",
    "LOCAL_DAEMON_EXECUTABLES",
    "LocalCortexError",
    "LocalCortexProcess",
    "LocalLaunchContext",
    "canonical_local_db_path",
    "canonical_local_scope",
    "default_local_db_path",
    "discover_local_daemon",
    "discover_local_daemon_command",
    "find_local_cli_entrypoint",
    "is_loopback_url",
    "local_db_path",
    "local_scope",
    "open_local_cortex",
    "open_local_cortex_async",
    "probe_local_daemon",
    "resolve_db_path",
    "resolve_local_db_path",
    "resolve_local_scope",
    "resolve_scope",
    "reserve_ephemeral_port",
]

DEFAULT_LOCAL_SCOPE = DEFAULT_PRIVATE_SCOPE_ID  # "scope:private"
DEFAULT_LOCAL_HOST = "127.0.0.1"
DEFAULT_LOCAL_PORT = 8787
DEFAULT_LOCAL_BASE_URL = f"http://{DEFAULT_LOCAL_HOST}:{DEFAULT_LOCAL_PORT}"
DEFAULT_STARTUP_TIMEOUT_S = 10.0
DEFAULT_POLL_INTERVAL_S = 0.05
DEFAULT_HEALTH_TIMEOUT_S = 0.5
DEFAULT_TERMINATE_GRACE_S = 2.0
DAEMON_EXECUTABLE_CANDIDATES = ("cortexd", "cortex", "bun", "node")
LOCAL_DAEMON_EXECUTABLES = DAEMON_EXECUTABLE_CANDIDATES

_SCOPE_RE = re.compile(r"^scope:[A-Za-z0-9_.:-]+$")
_OUTPUT_LIMIT_CHARS = 16_384
_FACTORY_VALUE_NAMES = {
    "host": "host",
    "bind_host": "host",
    "h": "host",
    "port": "port",
    "bound_port": "port",
    "p": "port",
    "db_path": "db_path",
    "db": "db_path",
    "database": "db_path",
    "database_path": "db_path",
    "dbPath": "db_path",
    "d": "db_path",
    "scope": "scope",
    "scope_id": "scope",
    "scopeId": "scope",
    "s": "scope",
    "base_url": "base_url",
    "url": "base_url",
    "baseUrl": "base_url",
    "offline": "offline",
    "api_key": "api_key",
    "executable": "executable",
    "binary": "executable",
    "exe": "executable",
    "kind": "kind",
    "runtime": "kind",
    "cli_entry": "cli_entry",
    "entrypoint": "cli_entry",
    "entry": "cli_entry",
    "env": "env",
    "cwd": "cwd",
}
_FACTORY_CONTEXT_NAMES = {
    "ctx",
    "context",
    "request",
    "spec",
    "info",
    "options",
    "launch",
    "launch_context",
}


class LocalCortexError(CortexError):
    """A structured local discovery / startup / teardown failure.

    Subclasses :class:`~cortex_memory.client.CortexError`, so ``except
    CortexError`` and ``exc.code`` keep working. ``details`` carries
    machine-readable diagnostics (searched executables, command, exit code,
    recent output) alongside the single-line message.
    """

    def __init__(
        self,
        message: str,
        *,
        code: str = "local_error",
        detail: str = "",
        details: Optional[Mapping[str, Any]] = None,
    ) -> None:
        super().__init__(message, code=code, status=None, detail=detail)
        self.details: Dict[str, Any] = dict(details or {})


def _clean_text(value: Any) -> Optional[str]:
    if value is None:
        return None
    text = str(value).strip()
    return text or None


def _expand_home(value: Union[str, os.PathLike[str]], home: Optional[Path]) -> Path:
    text = str(value)
    if text.startswith("~"):
        rest = text[1:].lstrip("/\\")
        base = home if home is not None else Path.home()
        return base / rest if rest else base
    return Path(text)


def _is_windows_platform(platform_name: str) -> bool:
    normalized = str(platform_name or "").strip().lower()
    return normalized.startswith("win") or normalized in {
        "nt",
        "cygwin",
        "msys",
        "windows",
    }


def resolve_local_db_path(
    db_path: Optional[Union[str, os.PathLike[str]]] = None,
    *,
    home: Optional[Union[str, os.PathLike[str]]] = None,
    platform: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> Path:
    """Resolve the canonical local SQLite database path.

    Precedence: explicit ``db_path`` > platform default. On Windows the
    platform default is ``%LOCALAPPDATA%/cortex/cortex.db``, falling back to
    ``~/.cortex/cortex.db``; Linux and macOS use ``~/.cortex/cortex.db``.
    """
    env_map: Mapping[str, str] = os.environ if env is None else env
    home_override: Optional[Path]
    if home is None:
        if env is not None:
            env_home = _clean_text(env_map.get("HOME") or env_map.get("USERPROFILE"))
            home_override = Path(env_home) if env_home is not None else None
        else:
            home_override = None
    else:
        home_override = Path(home)

    if db_path is not None and str(db_path).strip():
        return _expand_home(db_path, home_override)

    resolved_home = home_override if home_override is not None else Path.home()
    if platform is None:
        platform_name = "win32" if os.name == "nt" else sys.platform
    else:
        platform_name = str(platform)
    if _is_windows_platform(platform_name):
        local_appdata = _clean_text(env_map.get("LOCALAPPDATA"))
        if local_appdata is not None:
            base = _expand_home(local_appdata, home_override)
            return base / "cortex" / "cortex.db"
        return resolved_home / ".cortex" / "cortex.db"
    return resolved_home / ".cortex" / "cortex.db"


# Stable aliases for callers and tests that phrase the resolver differently.
def local_db_path(
    db_path: Optional[Union[str, os.PathLike[str]]] = None,
    **kwargs: Any,
) -> Path:
    return resolve_local_db_path(db_path, **kwargs)


def canonical_local_db_path(
    db_path: Optional[Union[str, os.PathLike[str]]] = None,
    **kwargs: Any,
) -> Path:
    return resolve_local_db_path(db_path, **kwargs)


def default_local_db_path(**kwargs: Any) -> Path:
    return resolve_local_db_path(None, **kwargs)


def resolve_db_path(
    db_path: Optional[Union[str, os.PathLike[str]]] = None,
    **kwargs: Any,
) -> Path:
    return resolve_local_db_path(db_path, **kwargs)


def resolve_local_scope(
    scope: Optional[str] = None,
    *,
    scope_id: Optional[str] = None,
) -> str:
    """Resolve the canonical local scope id (default ``scope:private``)."""
    singular = _clean_text(scope)
    alias = _clean_text(scope_id)
    if singular is not None and alias is not None:
        first = resolve_local_scope(singular)
        second = resolve_local_scope(alias)
        if first != second:
            raise LocalCortexError(
                "pass either scope or scope_id, not both with different values",
                code="invalid_options",
            )
        return first
    value = singular if singular is not None else alias
    if value is None:
        return DEFAULT_LOCAL_SCOPE
    if value == "*":
        return "*"
    if value == "private":
        return DEFAULT_LOCAL_SCOPE
    if not value.startswith("scope:"):
        value = f"scope:{value}"
    if not _SCOPE_RE.match(value):
        raise LocalCortexError(
            f"invalid local scope {value!r}; expected scope:<id> or 'private'",
            code="invalid_options",
        )
    return value


def canonical_local_scope(scope: Optional[str] = None, **kwargs: Any) -> str:
    return resolve_local_scope(scope, **kwargs)


def local_scope(scope: Optional[str] = None, **kwargs: Any) -> str:
    return resolve_local_scope(scope, **kwargs)


def resolve_scope(scope: Optional[str] = None, **kwargs: Any) -> str:
    return resolve_local_scope(scope, **kwargs)


def _normalize_base_url(value: Optional[str]) -> str:
    text = str(value or DEFAULT_LOCAL_BASE_URL).strip().rstrip("/")
    if not text:
        raise LocalCortexError("base_url must be non-empty", code="invalid_options")
    parsed = urllib.parse.urlsplit(text)
    scheme = (parsed.scheme or "").lower()
    if scheme not in {"http", "https"} or not parsed.hostname:
        raise LocalCortexError(
            f"base_url must be an http(s) URL with a host, got {text!r}",
            code="invalid_options",
        )
    try:
        parsed.port
    except ValueError as exc:
        raise LocalCortexError(
            f"base_url has an invalid port: {text!r}",
            code="invalid_options",
        ) from exc
    return text


def is_loopback_url(url: str) -> bool:
    """True when ``url`` targets localhost / a loopback IP literal."""
    try:
        parsed = urllib.parse.urlsplit(str(url or ""))
    except ValueError:
        return False
    host = (parsed.hostname or "").strip().rstrip(".").lower()
    if not host:
        return False
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _build_local_opener() -> urllib.request.OpenerDirector:
    """Return a proxy-free opener that still strips auth across origins."""
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        AuthStrippingRedirectHandler(),
    )


def _is_healthy_payload(payload: Any) -> bool:
    if not isinstance(payload, Mapping):
        return False
    if "status" in payload:
        status = str(payload.get("status") or "").strip().lower()
        return status in {"ok", "healthy", "ready", "up"}
    if "ok" in payload:
        return payload.get("ok") is True
    if "success" in payload:
        return payload.get("success") is True
    return False


def _health_request(
    base_url: str,
    *,
    api_key: Optional[str] = None,
    timeout_s: float = DEFAULT_HEALTH_TIMEOUT_S,
) -> Tuple[Optional[Dict[str, Any]], str]:
    url = f"{base_url.rstrip('/')}/health"
    headers = {
        "Accept": "application/json",
        "User-Agent": f"cortex-python/{SDK_VERSION}",
    }
    if api_key:
        headers["X-API-Key"] = api_key
    request = urllib.request.Request(url, headers=headers, method="GET")
    opener = _build_local_opener()
    try:
        with opener.open(request, timeout=max(0.01, float(timeout_s))) as response:
            status = int(getattr(response, "status", response.getcode()))
            raw = response.read(1024 * 1024).decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = exc.read().decode("utf-8", errors="replace")[:240]
        except Exception:  # pragma: no cover - defensive
            detail = ""
        finally:
            try:
                exc.close()
            except Exception:  # pragma: no cover - defensive
                pass
        return None, f"HTTP {exc.code} {detail}".strip()
    except (urllib.error.URLError, TimeoutError, OSError, ValueError) as exc:
        return None, str(exc)
    if status != 200:
        return None, f"HTTP {status}"
    if not raw.strip():
        return None, "empty /health response"
    try:
        parsed = json.loads(raw)
    except ValueError:
        return None, "non-JSON /health response"
    if not isinstance(parsed, dict):
        return None, "/health response is not a JSON object"
    if not _is_healthy_payload(parsed):
        return None, f"unhealthy /health status {parsed.get('status')!r}"
    return parsed, ""


def probe_local_daemon(
    base_url: str = DEFAULT_LOCAL_BASE_URL,
    *,
    api_key: Optional[str] = None,
    timeout_s: float = DEFAULT_HEALTH_TIMEOUT_S,
    offline: bool = False,
) -> Optional[Dict[str, Any]]:
    """Probe one loopback daemon ``/health`` endpoint; return payload or None.

    With ``offline=True`` a non-loopback URL is never contacted.
    """
    try:
        normalized = _normalize_base_url(base_url)
    except LocalCortexError:
        return None
    if offline and not is_loopback_url(normalized):
        return None
    payload, _ = _health_request(normalized, api_key=api_key, timeout_s=timeout_s)
    return payload


discover_local_daemon = probe_local_daemon


def _canonical_launch_scope(scope: Optional[str]) -> str:
    resolved = resolve_local_scope(scope)
    return DEFAULT_LOCAL_SCOPE if resolved == "*" else resolved


@dataclass(frozen=True)
class LocalLaunchContext:
    """Everything an injectable command factory needs for deterministic tests."""

    host: str
    port: int
    db_path: Path
    scope: str
    base_url: str
    offline: bool = False
    api_key: Optional[str] = None
    executable: Optional[str] = None
    kind: str = "custom"
    cli_entry: Optional[Path] = None
    env: Mapping[str, str] = field(default_factory=dict)
    cwd: Optional[Path] = None

    @property
    def dbPath(self) -> str:
        return str(self.db_path)

    @property
    def scopeId(self) -> str:
        return self.scope

    @property
    def baseUrl(self) -> str:
        return self.base_url

    def _mapping(self) -> Dict[str, Any]:
        return {
            "ctx": self,
            "context": self,
            "host": self.host,
            "port": self.port,
            "db_path": str(self.db_path),
            "db": str(self.db_path),
            "dbPath": str(self.db_path),
            "scope": self.scope,
            "scope_id": self.scope,
            "scopeId": self.scope,
            "base_url": self.base_url,
            "url": self.base_url,
            "baseUrl": self.base_url,
            "offline": self.offline,
            "api_key": self.api_key,
            "executable": self.executable,
            "kind": self.kind,
            "cli_entry": str(self.cli_entry) if self.cli_entry is not None else None,
            "env": dict(self.env),
            "cwd": str(self.cwd) if self.cwd is not None else None,
        }

    def __getitem__(self, key: str) -> Any:
        values = self._mapping()
        if key in values:
            return values[key]
        if key in self.__dataclass_fields__:
            return getattr(self, key)
        raise KeyError(key)

    def get(self, key: str, default: Any = None) -> Any:
        try:
            return self[key]
        except KeyError:
            return default


CommandFactory = Callable[..., Union[str, Sequence[Union[str, os.PathLike[str]]]]]


def _kind_for_executable(executable: str) -> str:
    name = Path(executable).name.lower()
    if name.endswith(".exe"):
        name = name[:-4]
    if name == "cortexd" or name.startswith("cortexd-"):
        return "cortexd"
    if name == "bun":
        return "bun"
    if name == "node" or name.startswith("nodejs"):
        return "node"
    if name == "cortex" or name.startswith("cortex-"):
        return "cortex"
    return "custom"


def _which_lookup(
    which_fn: Callable[..., Optional[str]],
    name: str,
    search_path: Optional[str],
) -> Optional[str]:
    try:
        if search_path is None:
            return which_fn(name)
        return which_fn(name, path=search_path)
    except TypeError:
        return which_fn(name)


def find_local_cli_entrypoint(
    *,
    cli_entry: Optional[Union[str, os.PathLike[str]]] = None,
    cwd: Optional[Union[str, os.PathLike[str]]] = None,
    repo_root: Optional[Union[str, os.PathLike[str]]] = None,
    env: Optional[Mapping[str, str]] = None,
) -> Optional[Path]:
    """Find a runnable Cortex CLI entrypoint for ``bun`` / ``node`` launches."""
    if cli_entry is not None and str(cli_entry).strip():
        candidate = Path(str(cli_entry)).expanduser()
        return candidate if candidate.exists() else None

    roots: List[Path] = []

    def add_root(root: Path) -> None:
        try:
            resolved = root.resolve()
        except OSError:
            resolved = root
        if resolved not in roots:
            roots.append(resolved)

    if repo_root is not None:
        add_root(Path(repo_root))
    if cwd is not None:
        add_root(Path(cwd))
    add_root(Path.cwd())
    add_root(Path(__file__).resolve().parent)
    for start in list(roots):
        current = start
        for _ in range(8):
            add_root(current)
            if current.parent == current:
                break
            current = current.parent

    relative_candidates: Tuple[Tuple[str, ...], ...] = (
        ("packages", "cli", "src", "bin.ts"),
        ("packages", "cli", "dist", "bin.js"),
        ("packages", "cli", "bin", "cortex.js"),
        ("node_modules", "@mocaos", "cortex", "src", "bin.ts"),
        ("node_modules", "@mocaos", "cortex", "dist", "bin.js"),
    )
    for root in roots:
        for parts in relative_candidates:
            candidate = root.joinpath(*parts)
            if candidate.is_file():
                return candidate
    return None


def _build_serve_command(
    executable: str,
    kind: str,
    context: LocalLaunchContext,
) -> List[str]:
    if kind == "cortexd":
        argv = [
            executable,
            "--db",
            str(context.db_path),
            "serve",
            "--http",
            f"{context.host}:{context.port}",
        ]
        return argv
    if kind in {"bun", "node"}:
        if context.cli_entry is None:
            raise LocalCortexError(
                f"local Cortex runtime {kind!r} found at {executable}, but no Cortex CLI "
                "entrypoint (packages/cli/src/bin.ts) was found",
                code="missing_entrypoint",
                details={"executable": executable, "kind": kind},
            )
        argv = [
            executable,
            str(context.cli_entry),
            "serve",
            "--host",
            context.host,
            "--port",
            str(context.port),
            "--db",
            str(context.db_path),
            "--scope",
            context.scope,
            "--quiet",
        ]
        if context.api_key:
            argv.extend(["--api-key", context.api_key])
        return argv
    argv = [
        executable,
        "serve",
        "--host",
        context.host,
        "--port",
        str(context.port),
        "--db",
        str(context.db_path),
        "--scope",
        context.scope,
        "--quiet",
    ]
    if context.api_key:
        argv.extend(["--api-key", context.api_key])
    return argv


def discover_local_daemon_command(
    *,
    db_path: Union[str, os.PathLike[str]],
    port: int,
    host: str = DEFAULT_LOCAL_HOST,
    scope: str = DEFAULT_LOCAL_SCOPE,
    base_url: Optional[str] = None,
    offline: bool = False,
    api_key: Optional[str] = None,
    executable: Optional[Union[str, os.PathLike[str]]] = None,
    cli_entry: Optional[Union[str, os.PathLike[str]]] = None,
    env: Optional[Mapping[str, str]] = None,
    cwd: Optional[Union[str, os.PathLike[str]]] = None,
    repo_root: Optional[Union[str, os.PathLike[str]]] = None,
    which: Optional[Callable[..., Optional[str]]] = None,
) -> Tuple[List[str], LocalLaunchContext]:
    """Build the argv and launch context for a managed local daemon.

    Executable preference is ``cortexd`` -> ``cortex`` -> ``bun`` -> ``node``.
    ``bun`` / ``node`` are paired with the discovered Cortex CLI entrypoint.
    Raises :class:`LocalCortexError` with code ``missing_binary`` or
    ``missing_entrypoint`` when no usable runtime exists.
    """
    merged_env: Dict[str, str] = dict(os.environ)
    if env is not None:
        for key, value in env.items():
            if value is None:
                merged_env.pop(str(key), None)
            else:
                merged_env[str(key)] = str(value)
    search_path: Optional[str] = merged_env.get("PATH", "") if env is not None else merged_env.get("PATH")
    which_fn = which or shutil.which
    context_cwd = Path(cwd) if cwd is not None else None
    resolved_base = base_url or f"http://{host}:{port}"
    canonical_scope = _canonical_launch_scope(scope)
    resolved_entry = find_local_cli_entrypoint(
        cli_entry=cli_entry,
        cwd=context_cwd,
        repo_root=repo_root,
        env=merged_env,
    )
    attempts: List[Dict[str, Any]] = []

    def make_context(exe: str, kind: str) -> LocalLaunchContext:
        return LocalLaunchContext(
            host=host,
            port=int(port),
            db_path=Path(db_path),
            scope=canonical_scope,
            base_url=resolved_base,
            offline=bool(offline),
            api_key=_clean_text(api_key),
            executable=exe,
            kind=kind,
            cli_entry=resolved_entry if kind in {"bun", "node"} else None,
            env=dict(merged_env),
            cwd=context_cwd,
        )

    if executable is not None and str(executable).strip():
        raw_exe = str(Path(str(executable)).expanduser())
        looks_like_path = os.sep in raw_exe or (
            os.altsep is not None and os.altsep in raw_exe
        ) or Path(raw_exe).exists()
        if looks_like_path:
            found = raw_exe if Path(raw_exe).exists() else None
        else:
            found = _which_lookup(which_fn, raw_exe, search_path)
        if found is None:
            raise LocalCortexError(
                f"local Cortex daemon executable not found: {raw_exe} (missing_binary)",
                code="missing_binary",
                details={
                    "executable": raw_exe,
                    "searched": [raw_exe],
                    "attempts": [{"candidate": raw_exe, "found": False}],
                },
            )
        kind = _kind_for_executable(found)
        if kind in {"bun", "node"} and resolved_entry is None:
            raise LocalCortexError(
                f"local Cortex runtime {found} found, but no Cortex CLI entrypoint "
                "was found (looked for packages/cli/src/bin.ts) (missing_entrypoint)",
                code="missing_entrypoint",
                details={"executable": found, "kind": kind},
            )
        context = make_context(found, kind)
        return _build_serve_command(found, kind, context), context

    for name in DAEMON_EXECUTABLE_CANDIDATES:
        found = _which_lookup(which_fn, name, search_path)
        if found is None:
            attempts.append({"candidate": name, "found": False, "reason": "not found on PATH"})
            continue
        kind = _kind_for_executable(found) if name in {"cortexd", "cortex"} else name
        if kind in {"bun", "node"} and resolved_entry is None:
            attempts.append(
                {
                    "candidate": name,
                    "found": True,
                    "path": found,
                    "reason": "Cortex CLI entrypoint packages/cli/src/bin.ts not found",
                }
            )
            continue
        context = make_context(found, kind)
        return _build_serve_command(found, kind, context), context

    searched = ", ".join(DAEMON_EXECUTABLE_CANDIDATES)
    missing_entry = any(entry.get("found") for entry in attempts)
    code = "missing_entrypoint" if missing_entry else "missing_binary"
    reason = (
        "no Cortex CLI entrypoint found for discovered runtime"
        if missing_entry
        else "no Cortex daemon executable found"
    )
    message = (
        f"local Cortex startup failed: {reason} (searched {searched}) ({code}); "
        "install Cortex, add cortexd/cortex/bun/node to PATH, or pass "
        "command_factory=/executable="
    )
    raise LocalCortexError(
        message,
        code=code,
        detail=json.dumps({"attempts": attempts}, ensure_ascii=False),
        details={
            "searched": list(DAEMON_EXECUTABLE_CANDIDATES),
            "attempts": attempts,
            "search_path": search_path,
        },
    )


def _normalize_command_result(
    result: Any,
) -> List[str]:
    if isinstance(result, str):
        tokens = shlex.split(result)
    elif isinstance(result, (bytes, bytearray)):
        tokens = [result.decode("utf-8", errors="replace")]
    elif isinstance(result, Sequence) and not isinstance(result, (str, bytes, bytearray)):
        tokens = [str(token) for token in result]
    elif isinstance(result, os.PathLike):
        tokens = [str(result)]
    else:
        raise LocalCortexError(
            f"command_factory must return a command sequence or string, got {type(result).__name__}",
            code="invalid_options",
        )
    if not tokens or not all(str(token).strip() for token in tokens):
        raise LocalCortexError(
            "command_factory returned an empty or blank command",
            code="invalid_options",
        )
    return [str(token) for token in tokens]


def _invoke_command_factory(
    factory: CommandFactory,
    context: LocalLaunchContext,
) -> List[str]:
    values = context._mapping()
    try:
        signature = inspect.signature(factory)
    except (TypeError, ValueError):
        result = factory(context)  # type: ignore[call-arg]
        return _normalize_command_result(result)
    parameters = list(signature.parameters.values())
    if not parameters:
        return _normalize_command_result(factory())  # type: ignore[call-arg]
    args: List[Any] = []
    kwargs: Dict[str, Any] = {}
    has_varargs = False
    has_varkw = False
    for parameter in parameters:
        if parameter.kind is inspect.Parameter.VAR_POSITIONAL:
            has_varargs = True
            continue
        if parameter.kind is inspect.Parameter.VAR_KEYWORD:
            has_varkw = True
            continue
        name = parameter.name
        if name in _FACTORY_CONTEXT_NAMES:
            value = context
        elif name in _FACTORY_VALUE_NAMES:
            value = values[_FACTORY_VALUE_NAMES[name]]
        elif parameter.default is not inspect.Parameter.empty:
            continue
        else:
            value = context
        if parameter.kind is inspect.Parameter.POSITIONAL_ONLY:
            args.append(value)
        else:
            kwargs[name] = value
    if has_varkw:
        for key, value in values.items():
            kwargs.setdefault(key, value)
    if has_varargs and len(parameters) == 1:
        args.append(context)
    try:
        result = factory(*args, **kwargs)
    except TypeError:
        # Tolerate callables with uninspectable signatures (e.g. C wrappers).
        try:
            result = factory(context)  # type: ignore[call-arg]
        except TypeError:
            result = factory()  # type: ignore[call-arg]
    return _normalize_command_result(result)


def reserve_ephemeral_port(host: str = DEFAULT_LOCAL_HOST) -> int:
    """Reserve a free ephemeral TCP port on the loopback host."""
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


class _OutputBuffer:
    """Bounded, thread-safe tail buffer for child stdout/stderr diagnostics."""

    def __init__(self, limit: int = _OUTPUT_LIMIT_CHARS) -> None:
        self._limit = limit
        self._lock = threading.Lock()
        self._text = ""

    def append(self, chunk: bytes) -> None:
        if not chunk:
            return
        text = chunk.decode("utf-8", errors="replace")
        with self._lock:
            self._text = (self._text + text)[-self._limit :]

    def value(self) -> str:
        with self._lock:
            return self._text


def _drain_stream(stream: Any, buffer: _OutputBuffer) -> None:
    try:
        while True:
            chunk = stream.read(1024)
            if not chunk:
                break
            buffer.append(chunk)
    except Exception:  # pragma: no cover - teardown races
        return


def _process_group_alive(pgid: int) -> bool:
    if os.name == "nt":
        return False
    try:
        os.killpg(pgid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


class LocalCortexProcess:
    """Resolve, discover-or-launch and tear down one local Cortex target.

    Construction resolves paths/options but performs no I/O. Call :meth:`start`
    (or use the object as a context manager, or use :func:`open_local_cortex`)
    to discover an existing loopback daemon or launch a managed one.
    """

    def __init__(
        self,
        *,
        db_path: Optional[Union[str, os.PathLike[str]]] = None,
        db: Optional[Union[str, os.PathLike[str]]] = None,
        scope: Optional[str] = None,
        scope_id: Optional[str] = None,
        base_url: Optional[str] = None,
        url: Optional[str] = None,
        daemon_url: Optional[str] = None,
        api_key: Optional[str] = None,
        offline: bool = False,
        startup_timeout: Optional[float] = None,
        startup_timeout_s: Optional[float] = None,
        timeout: Optional[float] = None,
        ready_timeout: Optional[float] = None,
        poll_interval: Optional[float] = None,
        poll_interval_s: Optional[float] = None,
        health_timeout: Optional[float] = None,
        health_timeout_s: Optional[float] = None,
        timeout_s: Optional[float] = None,
        client_timeout: Optional[float] = None,
        executable: Optional[Union[str, os.PathLike[str]]] = None,
        cli_entry: Optional[Union[str, os.PathLike[str]]] = None,
        command_factory: Optional[CommandFactory] = None,
        command: Optional[Sequence[Union[str, os.PathLike[str]]]] = None,
        env: Optional[Mapping[str, str]] = None,
        cwd: Optional[Union[str, os.PathLike[str]]] = None,
        repo_root: Optional[Union[str, os.PathLike[str]]] = None,
        home: Optional[Union[str, os.PathLike[str]]] = None,
        platform: Optional[str] = None,
        which: Optional[Callable[..., Optional[str]]] = None,
        discover_existing: bool = True,
        auto_start: bool = True,
        terminate_grace: float = DEFAULT_TERMINATE_GRACE_S,
        port: Optional[int] = None,
        host: str = DEFAULT_LOCAL_HOST,
    ) -> None:
        if db_path is not None and db is not None:
            if Path(str(db_path)) != Path(str(db)):
                raise LocalCortexError(
                    "pass either db_path or db, not both with different values",
                    code="invalid_options",
                )
        chosen_db = db_path if db_path is not None else db
        self.db_path: Path = resolve_local_db_path(
            chosen_db,
            home=home,
            platform=platform,
            env=env,
        )
        self.scope: str = resolve_local_scope(scope, scope_id=scope_id)
        self.scope_id: str = self.scope
        chosen_url = base_url if base_url is not None else (
            url if url is not None else daemon_url
        )
        if base_url is not None and url is not None and str(base_url).strip() != str(url).strip():
            raise LocalCortexError(
                "pass either base_url or url, not both with different values",
                code="invalid_options",
            )
        self._base_url: str = _normalize_base_url(chosen_url)
        self.api_key: Optional[str] = _clean_text(api_key)
        self.offline: bool = bool(offline)

        picked_client_timeout = client_timeout
        if picked_client_timeout is None:
            picked_client_timeout = timeout_s
        self.client_timeout: float = float(
            DEFAULT_TIMEOUT_S if picked_client_timeout is None else picked_client_timeout
        )
        if self.client_timeout <= 0:
            raise LocalCortexError("client timeout must be positive", code="invalid_options")

        picked_startup = (
            startup_timeout_s
            if startup_timeout_s is not None
            else startup_timeout
            if startup_timeout is not None
            else timeout
            if timeout is not None
            else ready_timeout
        )
        self._startup_timeout: float = float(
            DEFAULT_STARTUP_TIMEOUT_S if picked_startup is None else picked_startup
        )
        if self._startup_timeout < 0:
            raise LocalCortexError("startup_timeout must be non-negative", code="invalid_options")

        picked_poll = poll_interval_s if poll_interval_s is not None else poll_interval
        self._poll_interval: float = float(
            DEFAULT_POLL_INTERVAL_S if picked_poll is None else picked_poll
        )
        if self._poll_interval <= 0:
            raise LocalCortexError("poll_interval must be positive", code="invalid_options")

        picked_health = health_timeout_s if health_timeout_s is not None else health_timeout
        self._health_timeout: float = float(
            DEFAULT_HEALTH_TIMEOUT_S if picked_health is None else picked_health
        )
        if self._health_timeout <= 0:
            raise LocalCortexError("health_timeout must be positive", code="invalid_options")

        self._executable: Optional[str] = (
            str(executable) if executable is not None else None
        )
        self._cli_entry: Optional[Path] = (
            Path(str(cli_entry)) if cli_entry is not None else None
        )
        self._command_factory = command_factory
        self._explicit_command: Optional[List[str]] = (
            [str(token) for token in command] if command is not None else None
        )
        self._env_arg: Optional[Dict[str, str]] = (
            {str(key): str(value) for key, value in env.items() if value is not None}
            if env is not None
            else None
        )
        self._env_removals: Tuple[str, ...] = (
            tuple(str(key) for key, value in env.items() if value is None)
            if env is not None
            else ()
        )
        self._cwd: Optional[Path] = Path(str(cwd)) if cwd is not None else None
        self._repo_root: Optional[Path] = (
            Path(str(repo_root)) if repo_root is not None else None
        )
        self._home = home
        self._platform = platform
        self._which = which
        self._discover_existing = bool(discover_existing)
        self._auto_start = bool(auto_start)
        self._terminate_grace = max(0.05, float(terminate_grace))
        self._managed_port = int(port) if port is not None else None
        if self._managed_port is not None and not (0 <= self._managed_port <= 65_535):
            raise LocalCortexError(
                f"port must be between 0 and 65535, got {self._managed_port}",
                code="invalid_options",
            )
        self._launch_host = str(host or DEFAULT_LOCAL_HOST).strip() or DEFAULT_LOCAL_HOST

        self._proc: Optional[subprocess.Popen[bytes]] = None
        self._managed: bool = False
        self._source: str = "pending"
        self._ready: bool = False
        self._closed: bool = False
        self._health_payload: Dict[str, Any] = {}
        self._command_argv: Optional[List[str]] = None
        self._launch_context: Optional[LocalLaunchContext] = None
        self._pgid: Optional[int] = None
        self._stdout_buf = _OutputBuffer()
        self._stderr_buf = _OutputBuffer()
        self._reader_threads: List[threading.Thread] = []
        self._client_obj: Optional[CortexClient] = None
        self._async_client_obj: Optional[AsyncCortexClient] = None
        self._lock = threading.RLock()

    # -- properties ----------------------------------------------------------

    @property
    def base_url(self) -> str:
        return self._base_url

    @base_url.setter
    def base_url(self, value: str) -> None:
        self._base_url = _normalize_base_url(value)

    @property
    def url(self) -> str:
        return self._base_url

    @property
    def daemon_url(self) -> str:
        return self._base_url

    @property
    def baseUrl(self) -> str:
        return self._base_url

    @property
    def host(self) -> str:
        try:
            parsed = urllib.parse.urlsplit(self._base_url)
            return parsed.hostname or self._launch_host
        except ValueError:  # pragma: no cover - defensive
            return self._launch_host

    @property
    def port(self) -> Optional[int]:
        if self._launch_context is not None and self._launch_context.port:
            return self._launch_context.port
        try:
            parsed = urllib.parse.urlsplit(self._base_url)
            return parsed.port
        except ValueError:
            return None

    @property
    def dbPath(self) -> str:
        return str(self.db_path)

    @property
    def database_path(self) -> Path:
        return self.db_path

    @property
    def scopeId(self) -> str:
        return self.scope_id

    @property
    def managed(self) -> bool:
        return self._managed

    @property
    def managed_pid(self) -> Optional[int]:
        return self.pid

    @property
    def source(self) -> str:
        return self._source

    @property
    def pid(self) -> Optional[int]:
        return self._proc.pid if self._proc is not None else None

    @property
    def command(self) -> Optional[Tuple[str, ...]]:
        return tuple(self._command_argv) if self._command_argv else None

    @property
    def argv(self) -> Optional[Tuple[str, ...]]:
        return self.command

    @property
    def launch_context(self) -> Optional[LocalLaunchContext]:
        return self._launch_context

    @property
    def health_payload(self) -> Dict[str, Any]:
        return dict(self._health_payload)

    @property
    def health_info(self) -> Dict[str, Any]:
        return dict(self._health_payload)

    @property
    def stdout_text(self) -> str:
        return self._stdout_buf.value()

    @property
    def stderr_text(self) -> str:
        return self._stderr_buf.value()

    @property
    def recent_output(self) -> str:
        parts = []
        if self.stderr_text:
            parts.append(self.stderr_text.strip())
        if self.stdout_text:
            parts.append(self.stdout_text.strip())
        return "\n".join(part for part in parts if part)

    @property
    def ready(self) -> bool:
        return self._ready

    @property
    def started(self) -> bool:
        return self._ready

    @property
    def closed(self) -> bool:
        return self._closed

    @property
    def running(self) -> bool:
        if self._managed and self._proc is not None:
            return self._proc.poll() is None
        return bool(self._ready and not self._closed)

    @property
    def process(self) -> "LocalCortexProcess":
        return self

    @property
    def client(self) -> CortexClient:
        if self._client_obj is None:
            if not self._ready and not self._closed:
                self.start()
            client = CortexClient(
                base_url=self._base_url,
                api_key=self.api_key,
                scope=self.scope,
                timeout_s=self.client_timeout,
            )
            client._opener = _build_local_opener()
            try:
                setattr(client, "doctor", self.doctor)
                setattr(client, "close", self.close)
                setattr(client, "process", self)
                setattr(client, "db_path", self.db_path)
                setattr(client, "dbPath", str(self.db_path))
            except Exception:  # pragma: no cover - defensive
                pass
            self._client_obj = client
        return self._client_obj

    @property
    def async_client(self) -> AsyncCortexClient:
        if self._async_client_obj is None:
            client = AsyncCortexClient(client=self.client)
            try:
                setattr(client, "process", self)
            except Exception:  # pragma: no cover - defensive
                pass
            self._async_client_obj = client
        return self._async_client_obj

    def __getattr__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(name)
        if isinstance(self, (CortexClient, AsyncCortexClient)):
            raise AttributeError(name)
        try:
            client = self.client
        except Exception:
            raise AttributeError(name) from None
        return getattr(client, name)

    def __repr__(self) -> str:
        return (
            f"LocalCortexProcess(base_url={self._base_url!r}, db_path={str(self.db_path)!r}, "
            f"scope={self.scope!r}, managed={self._managed!r}, ready={self._ready!r}, "
            f"pid={self.pid!r})"
        )

    # -- lifecycle -----------------------------------------------------------

    def _reset_for_restart(self) -> None:
        self._closed = False
        self._ready = False
        self._managed = False
        self._source = "pending"
        self._proc = None
        self._pgid = None
        self._health_payload = {}
        self._command_argv = None
        self._launch_context = None
        self._stdout_buf = _OutputBuffer()
        self._stderr_buf = _OutputBuffer()
        self._reader_threads = []
        self._client_obj = None
        self._async_client_obj = None

    def _merged_child_env(self) -> Optional[Dict[str, str]]:
        if self._env_arg is None and not self._env_removals:
            return None
        merged = dict(os.environ)
        for key in self._env_removals:
            merged.pop(key, None)
        if self._env_arg is not None:
            merged.update(self._env_arg)
        return merged

    def _bind_client(self) -> None:
        self._client_obj = None
        self._async_client_obj = None

    def start(self) -> "LocalCortexProcess":
        """Ensure a local daemon is ready (discovered or managed). Idempotent."""
        with self._lock:
            if self._closed:
                self._reset_for_restart()
            if self._ready:
                if not self._managed or (self._proc is not None and self._proc.poll() is None):
                    return self
                # Managed process vanished between calls; restart cleanly.
                self._ready = False
                self._managed = False
                self._source = "pending"
                self._proc = None
                self._pgid = None
                self._health_payload = {}
            if self._discover_existing:
                configured = self._base_url
                if not self.offline or is_loopback_url(configured):
                    payload, error = _health_request(
                        configured,
                        api_key=self.api_key,
                        timeout_s=self._health_timeout,
                    )
                    if payload is not None:
                        self._health_payload = payload
                        self._managed = False
                        self._source = "discovered"
                        self._proc = None
                        self._command_argv = None
                        self._ready = True
                        self._closed = False
                        self._bind_client()
                        return self
                    self._last_discovery_error = error
                    if re.match(r"^HTTP (?:401|403)\b", str(error or "")):
                        raise LocalCortexError(
                            f"local Cortex daemon at {configured} requires authentication (daemon_auth_required)",
                            code="daemon_auth_required",
                            details={
                                "base_url": configured,
                                "probe_error": error,
                            },
                        )
                else:
                    self._last_discovery_error = "non-loopback URL skipped in offline mode"
            else:
                self._last_discovery_error = "discovery disabled"

            if not self._auto_start:
                raise LocalCortexError(
                    f"local Cortex daemon unavailable at {self._base_url} "
                    f"(no healthy /health response; {self._last_discovery_error or 'unreachable'}) "
                    "(daemon_unavailable)",
                    code="daemon_unavailable",
                    details={
                        "base_url": self._base_url,
                        "offline": self.offline,
                        "probe_error": self._last_discovery_error,
                    },
                )
            self._launch_managed()
            return self

    def ensure_ready(self) -> "LocalCortexProcess":
        return self.start()

    def wait_ready(self) -> "LocalCortexProcess":
        return self.start()

    def _resolve_managed_command(
        self,
        port: int,
        base_url: str,
    ) -> Tuple[List[str], LocalLaunchContext]:
        launch_host = self._launch_host
        if self._command_factory is not None:
            context = LocalLaunchContext(
                host=launch_host,
                port=port,
                db_path=self.db_path,
                scope=_canonical_launch_scope(self.scope),
                base_url=base_url,
                offline=self.offline,
                api_key=self.api_key,
                executable=self._executable,
                kind="custom",
                cli_entry=self._cli_entry,
                env=dict(self._env_arg or {}),
                cwd=self._cwd,
            )
            argv = _invoke_command_factory(self._command_factory, context)
            self._launch_context = context
            return argv, context
        if self._explicit_command is not None:
            context = LocalLaunchContext(
                host=launch_host,
                port=port,
                db_path=self.db_path,
                scope=_canonical_launch_scope(self.scope),
                base_url=base_url,
                offline=self.offline,
                api_key=self.api_key,
                executable=self._explicit_command[0] if self._explicit_command else None,
                kind=_kind_for_executable(self._explicit_command[0])
                if self._explicit_command
                else "custom",
                cli_entry=self._cli_entry,
                env=dict(self._env_arg or {}),
                cwd=self._cwd,
            )
            self._launch_context = context
            return list(self._explicit_command), context
        argv, context = discover_local_daemon_command(
            db_path=self.db_path,
            port=port,
            host=launch_host,
            scope=_canonical_launch_scope(self.scope),
            base_url=base_url,
            offline=self.offline,
            api_key=self.api_key,
            executable=self._executable,
            cli_entry=self._cli_entry,
            env=self._env_arg,
            cwd=self._cwd,
            repo_root=self._repo_root,
            which=self._which,
        )
        self._launch_context = context
        return argv, context

    def _start_reader_threads(self, proc: subprocess.Popen[bytes]) -> None:
        self._stdout_buf = _OutputBuffer()
        self._stderr_buf = _OutputBuffer()
        self._reader_threads = []
        for stream, buffer, label in (
            (proc.stdout, self._stdout_buf, "stdout"),
            (proc.stderr, self._stderr_buf, "stderr"),
        ):
            if stream is None:
                continue
            thread = threading.Thread(
                target=_drain_stream,
                args=(stream, buffer),
                name=f"cortex-local-{label}",
                daemon=True,
            )
            thread.start()
            self._reader_threads.append(thread)

    def _join_readers(self, timeout: float = 0.2) -> None:
        for thread in list(self._reader_threads):
            thread.join(timeout=timeout)

    def _explicit_command_port(self) -> Optional[int]:
        if not self._explicit_command:
            return None
        tokens = list(self._explicit_command)
        for index, token in enumerate(tokens):
            if token == "--port" and index + 1 < len(tokens):
                try:
                    value = int(tokens[index + 1])
                except ValueError:
                    return None
                return value if 0 < value <= 65_535 else None
            if token.startswith("--port="):
                try:
                    value = int(token.split("=", 1)[1])
                except ValueError:
                    return None
                return value if 0 < value <= 65_535 else None
            if token == "--http" and index + 1 < len(tokens):
                address = tokens[index + 1].strip()
                if ":" in address:
                    try:
                        value = int(address.rsplit(":", 1)[1])
                    except ValueError:
                        return None
                    return value if 0 < value <= 65_535 else None
        return None

    def _launch_managed(self) -> None:
        if self._managed_port is not None and self._managed_port != 0:
            port = self._managed_port
        else:
            explicit_port = self._explicit_command_port()
            port = explicit_port if explicit_port is not None else reserve_ephemeral_port(
                self._launch_host
            )
        base_url = f"http://{self._launch_host}:{port}"
        argv, context = self._resolve_managed_command(port, base_url)
        self._command_argv = list(argv)
        child_env = self._merged_child_env()
        popen_kwargs: Dict[str, Any] = {
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.PIPE,
            "stderr": subprocess.PIPE,
            "env": child_env,
        }
        if self._cwd is not None:
            popen_kwargs["cwd"] = str(self._cwd)
        if os.name == "nt":
            popen_kwargs["creationflags"] = int(
                getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            )
        else:
            popen_kwargs["start_new_session"] = True
        try:
            proc = subprocess.Popen(argv, **popen_kwargs)
        except FileNotFoundError as exc:
            self._source = "failed"
            raise LocalCortexError(
                f"local Cortex daemon executable not found: {argv[0]} (missing_binary); "
                f"command: {shlex.join(argv)}",
                code="missing_binary",
                detail=str(exc),
                details={"command": argv, "executable": argv[0]},
            ) from exc
        except OSError as exc:
            self._source = "failed"
            raise LocalCortexError(
                f"failed to launch local Cortex daemon: {exc} (startup_failed); "
                f"command: {shlex.join(argv)}",
                code="startup_failed",
                detail=str(exc),
                details={"command": argv},
            ) from exc
        self._proc = proc
        self._managed = True
        self._source = "managed"
        self._pgid = proc.pid if os.name != "nt" else None
        self._start_reader_threads(proc)
        atexit.register(self.close)
        try:
            payload = self._wait_for_ready(proc, base_url, argv)
        except BaseException:
            self._terminate_process(proc)
            self._join_readers(timeout=0.3)
            self._close_streams(proc)
            try:
                atexit.unregister(self.close)
            except Exception:  # pragma: no cover - defensive
                pass
            self._ready = False
            self._source = "failed"
            raise
        self._base_url = base_url
        self._health_payload = payload
        self._ready = True
        self._closed = False
        self._bind_client()

    def _wait_for_ready(
        self,
        proc: subprocess.Popen[bytes],
        base_url: str,
        argv: Sequence[str],
    ) -> Dict[str, Any]:
        deadline = time.monotonic() + self._startup_timeout
        last_probe_error = ""
        while True:
            exit_code = proc.poll()
            if exit_code is not None:
                self._join_readers(timeout=0.3)
                stderr = self.stderr_text.strip()
                stdout = self.stdout_text.strip()
                output = stderr or stdout
                snippet = f"; stderr: {stderr[-500:]}" if stderr else ""
                if not snippet and stdout:
                    snippet = f"; stdout: {stdout[-500:]}"
                message = (
                    f"local Cortex daemon exited before becoming ready "
                    f"(exit code {exit_code}) (startup_failed); "
                    f"command: {shlex.join(list(argv))}{snippet}"
                )
                raise LocalCortexError(
                    message,
                    code="startup_failed",
                    detail=output[-2000:],
                    details={
                        "exit_code": exit_code,
                        "command": list(argv),
                        "stdout": stdout[-2000:],
                        "stderr": stderr[-2000:],
                        "base_url": base_url,
                    },
                )
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            probe_timeout = min(self._health_timeout, max(0.01, remaining))
            payload, probe_error = _health_request(
                base_url,
                api_key=self.api_key,
                timeout_s=probe_timeout,
            )
            if payload is not None:
                return payload
            last_probe_error = probe_error or last_probe_error
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            time.sleep(min(self._poll_interval, remaining))

        self._join_readers(timeout=0.1)
        stderr = self.stderr_text.strip()
        stdout = self.stdout_text.strip()
        output = stderr or stdout
        snippet = f"; stderr: {stderr[-500:]}" if stderr else ""
        if not snippet and stdout:
            snippet = f"; stdout: {stdout[-500:]}"
        message = (
            f"local Cortex daemon startup timeout after {self._startup_timeout:g}s "
            f"(startup_timeout) waiting for {base_url}/health; "
            f"command: {shlex.join(list(argv))}"
            f"{'; last probe: ' + last_probe_error if last_probe_error else ''}{snippet}"
        )
        raise LocalCortexError(
            message,
            code="startup_timeout",
            detail=output[-2000:],
            details={
                "timeout_s": self._startup_timeout,
                "command": list(argv),
                "base_url": base_url,
                "last_probe_error": last_probe_error,
                "stdout": stdout[-2000:],
                "stderr": stderr[-2000:],
            },
        )

    # -- teardown ------------------------------------------------------------

    def _signal_group(self, pgid: int, sig: int) -> None:
        try:
            os.killpg(pgid, sig)
        except (ProcessLookupError, PermissionError, OSError):
            pass

    def _terminate_process(self, proc: subprocess.Popen[bytes]) -> None:
        try:
            if os.name == "nt":
                if proc.poll() is None:
                    try:
                        subprocess.run(
                            ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                            stdin=subprocess.DEVNULL,
                            stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL,
                            timeout=self._terminate_grace,
                            check=False,
                        )
                    except (OSError, subprocess.SubprocessError):
                        try:
                            proc.terminate()
                        except OSError:
                            pass
                    try:
                        proc.wait(timeout=self._terminate_grace)
                    except subprocess.TimeoutExpired:
                        try:
                            proc.kill()
                        except OSError:
                            pass
                        try:
                            proc.wait(timeout=1.0)
                        except subprocess.TimeoutExpired:
                            pass
                return
            pgid = self._pgid if self._pgid is not None else proc.pid
            if proc.poll() is None:
                self._signal_group(pgid, signal.SIGTERM)
                try:
                    proc.terminate()
                except OSError:
                    pass
            else:
                self._signal_group(pgid, signal.SIGTERM)
            try:
                proc.wait(timeout=self._terminate_grace)
            except subprocess.TimeoutExpired:
                pass
            if proc.poll() is None or _process_group_alive(pgid):
                self._signal_group(pgid, signal.SIGKILL)
                if proc.poll() is None:
                    try:
                        proc.kill()
                    except OSError:
                        pass
                try:
                    proc.wait(timeout=1.0)
                except subprocess.TimeoutExpired:
                    pass
        except Exception:  # pragma: no cover - teardown never raises
            pass

    @staticmethod
    def _close_streams(proc: subprocess.Popen[bytes]) -> None:
        for stream in (proc.stdout, proc.stderr, proc.stdin):
            if stream is not None:
                try:
                    stream.close()
                except Exception:  # pragma: no cover - defensive
                    pass

    def close(self) -> None:
        """Stop a managed daemon (whole process group) and detach atexit."""
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._ready = False
            try:
                atexit.unregister(self.close)
            except Exception:  # pragma: no cover - defensive
                pass
            proc = self._proc
            if proc is not None:
                self._terminate_process(proc)
                self._join_readers(timeout=0.3)
                self._close_streams(proc)

    async def aclose(self) -> None:
        """Async twin of :meth:`close` (never blocks the event loop)."""
        await asyncio.to_thread(self.close)

    def __enter__(self) -> Any:
        self.start()
        if isinstance(self, (CortexClient, AsyncCortexClient)):
            return self
        return self.client

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()
        return None

    async def __aenter__(self) -> Any:
        if not self._ready and not self._closed:
            await asyncio.to_thread(self.start)
        if isinstance(self, AsyncCortexClient):
            return self
        if isinstance(self, CortexClient):
            return self
        return self.async_client

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        await asyncio.to_thread(self.close)
        return None

    # -- doctor --------------------------------------------------------------

    def _doctor_health(self) -> Dict[str, Any]:
        timeout = max(0.2, min(self.client_timeout, 5.0))
        client = CortexClient(
            base_url=self._base_url,
            api_key=self.api_key,
            timeout_s=timeout,
        )
        client._opener = _build_local_opener()
        return client.health()

    def _doctor_report_sync(
        self,
        *,
        verify: bool = False,
        deep: bool = False,
        disposable: bool = False,
        offline: Optional[bool] = None,
    ) -> Dict[str, Any]:
        errors: List[Dict[str, Any]] = []
        warnings: List[Dict[str, Any]] = []
        checks: Dict[str, Any] = {}

        if not self._ready and not self._closed:
            try:
                self.start()
            except LocalCortexError as exc:
                errors.append({"code": exc.code, "message": str(exc)})
                checks["startup"] = {"ok": False, "code": exc.code, "message": str(exc)}
            except Exception as exc:  # pragma: no cover - defensive
                errors.append({"code": "startup_failed", "message": str(exc)})
                checks["startup"] = {"ok": False, "code": "startup_failed", "message": str(exc)}

        process_ok = True
        exit_code: Optional[int] = None
        if self._managed and self._proc is not None:
            exit_code = self._proc.poll()
            process_ok = exit_code is None
            if not process_ok:
                errors.append(
                    {
                        "code": "process_exited",
                        "message": f"managed Cortex daemon exited with code {exit_code}",
                        "exitCode": exit_code,
                    }
                )
        checks["process"] = {
            "ok": process_ok,
            "managed": bool(self._managed),
            "pid": self.pid,
            "exitCode": exit_code,
            "running": self.running,
        }
        checks["scope"] = {
            "ok": bool(self.scope),
            "scope": self.scope,
            "scopeId": self.scope_id,
            "canonical": self.scope == DEFAULT_LOCAL_SCOPE,
        }
        checks["storage"] = {
            "ok": True,
            "dbPath": str(self.db_path),
            "exists": self.db_path.exists(),
            "parentExists": self.db_path.parent.exists(),
        }
        report_offline = bool(self.offline) if offline is None else bool(offline)
        checks["offline"] = {"ok": True, "offline": report_offline}

        health: Dict[str, Any] = {}
        healthy = False
        if self._ready:
            try:
                health = self._doctor_health()
                healthy = _is_healthy_payload(health)
                if not healthy:
                    error = {
                        "code": "unhealthy",
                        "message": f"daemon /health is not healthy: {health.get('status')!r}",
                    }
                    errors.append(error)
            except CortexError as exc:
                error = {
                    "code": exc.code or "unreachable",
                    "message": exc.message or str(exc),
                }
                if exc.status is not None:
                    error["status"] = exc.status
                errors.append(error)
            except Exception as exc:  # pragma: no cover - defensive
                errors.append({"code": "health_failed", "message": str(exc)})
        else:
            if not any(entry.get("code") == "daemon_unavailable" for entry in errors):
                errors.append(
                    {
                        "code": "not_ready",
                        "message": "local Cortex daemon is not ready",
                    }
                )

        health_summary: Dict[str, Any] = dict(health) if isinstance(health, Mapping) else {}
        health_summary["ok"] = bool(healthy)
        if "status" not in health_summary:
            health_summary["status"] = "ok" if healthy else "error"
        if not healthy and not health_summary.get("error"):
            health_summary["error"] = errors[-1] if errors else {"code": "unreachable"}
        checks["health"] = {
            "ok": bool(healthy),
            "status": health_summary.get("status"),
            "version": health_summary.get("version"),
            "apiKeyRequired": health_summary.get("apiKeyRequired"),
        }

        store_path = (
            health.get("storePath")
            or health.get("dbPath")
            or health.get("store_path")
        )
        if store_path:
            try:
                matches = Path(str(store_path)) == self.db_path
            except OSError:  # pragma: no cover - defensive
                matches = False
            checks["store_path"] = {
                "ok": matches,
                "daemonStorePath": str(store_path),
                "expectedDbPath": str(self.db_path),
            }
            if not matches:
                warnings.append(
                    {
                        "code": "store_path_mismatch",
                        "message": (
                            f"daemon reports store {store_path}, expected {self.db_path}"
                        ),
                    }
                )

        if verify or deep:
            try:
                verify_client = CortexClient(
                    base_url=self._base_url,
                    api_key=self.api_key,
                    timeout_s=max(0.2, min(self.client_timeout, 10.0)),
                )
                verify_client._opener = _build_local_opener()
                verify_payload = verify_client.verify()
                verify_ok = not (
                    isinstance(verify_payload, Mapping)
                    and verify_payload.get("success") is False
                )
                checks["verify"] = {"ok": verify_ok, "result": verify_payload}
                if not verify_ok:
                    errors.append(
                        {
                            "code": "verify_failed",
                            "message": "daemon audit-chain verification returned failure",
                        }
                    )
            except CortexError as exc:
                checks["verify"] = {
                    "ok": False,
                    "code": exc.code or "verify_failed",
                    "message": exc.message or str(exc),
                }
                errors.append(
                    {
                        "code": exc.code or "verify_failed",
                        "message": exc.message or str(exc),
                    }
                )

        if disposable:
            probe = {"attempted": True, "ok": False}
            try:
                probe_client = CortexClient(
                    base_url=self._base_url,
                    api_key=self.api_key,
                    scope=_canonical_launch_scope(self.scope),
                    timeout_s=max(0.2, min(self.client_timeout, 10.0)),
                )
                probe_client._opener = _build_local_opener()
                token = f"cortex-doctor-disposable-{time.time_ns()}"
                recorded = probe_client.record(token)
                evidence_id = (
                    recorded.get("evidenceId")
                    or recorded.get("evidence_id")
                    or (recorded.get("evidence") or {}).get("evidenceId")
                )
                recalled = probe_client.recall("cortex doctor disposable")
                probe["write"] = {"ok": bool(evidence_id), "evidenceId": evidence_id}
                probe["recall"] = {"ok": isinstance(recalled, Mapping)}
                if evidence_id:
                    forgot = probe_client.forget(
                        evidence_id=str(evidence_id),
                        reason="cortex doctor disposable probe cleanup",
                    )
                    probe["forget"] = {"ok": bool(forgot)}
                else:
                    probe["forget"] = {"ok": False}
                probe["ok"] = bool(probe["write"]["ok"] and probe["recall"]["ok"])
            except CortexError as exc:
                probe["error"] = {
                    "code": exc.code or "disposable_failed",
                    "message": exc.message or str(exc),
                }
                errors.append(probe["error"])
            checks["disposable"] = probe

        ok = not errors and healthy and process_ok
        version = health_summary.get("version")
        report: Dict[str, Any] = {
            "contentFree": True,
            "ok": bool(ok),
            "status": "ok" if ok else "error",
            "healthy": bool(ok),
            "mode": "daemon",
            "localMode": self._source,
            "source": self._source,
            "managed": bool(self._managed),
            "offline": report_offline,
            "pid": self.pid,
            "daemonUrl": self._base_url,
            "baseUrl": self._base_url,
            "base_url": self._base_url,
            "dbPath": str(self.db_path),
            "db_path": str(self.db_path),
            "scopeId": self.scope_id or self.scope,
            "scope": self.scope,
            "version": version,
            "health": health_summary,
            "checks": checks,
            "warnings": warnings,
            "errors": errors,
            "exitCode": 0 if ok else 1,
        }
        return report

    def doctor(
        self,
        *,
        verify: bool = False,
        deep: bool = False,
        disposable: bool = False,
        offline: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Verify daemon health/process/scope and return a content-free report."""
        return self._doctor_report_sync(
            verify=verify,
            deep=deep,
            disposable=disposable,
            offline=offline,
        )


class _LocalCortexClient(LocalCortexProcess, CortexClient):
    """A started local process session that is also a typed CortexClient."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        LocalCortexProcess.__init__(self, *args, **kwargs)
        CortexClient.__init__(
            self,
            base_url=self._base_url,
            api_key=self.api_key,
            scope=self.scope,
            timeout_s=self.client_timeout,
        )
        self._opener = _build_local_opener()

    @property
    def client(self) -> "CortexClient":
        return self

    @property
    def process(self) -> "LocalCortexProcess":
        return self

    def _bind_client(self) -> None:
        CortexClient.__init__(
            self,
            base_url=self._base_url,
            api_key=self.api_key,
            scope=self.scope,
            timeout_s=self.client_timeout,
        )
        self._opener = _build_local_opener()


class _LocalAsyncCortexClient(LocalCortexProcess, AsyncCortexClient):
    """A started local process session that is also an AsyncCortexClient."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        LocalCortexProcess.__init__(self, *args, **kwargs)
        AsyncCortexClient.__init__(
            self,
            base_url=self._base_url,
            api_key=self.api_key,
            scope_id=self.scope,
            timeout_s=self.client_timeout,
        )
        self._client._opener = _build_local_opener()

    @property
    def client(self) -> CortexClient:  # type: ignore[override]
        return self._client

    @property
    def async_client(self) -> "AsyncCortexClient":
        return self

    @property
    def process(self) -> "LocalCortexProcess":
        return self

    def _bind_client(self) -> None:
        AsyncCortexClient.__init__(
            self,
            base_url=self._base_url,
            api_key=self.api_key,
            scope_id=self.scope,
            timeout_s=self.client_timeout,
        )
        self._client._opener = _build_local_opener()

    def __getattr__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(name)
        return AsyncCortexClient.__getattr__(self, name)

    async def doctor(
        self,
        *,
        verify: bool = False,
        deep: bool = False,
        disposable: bool = False,
        offline: Optional[bool] = None,
    ) -> Dict[str, Any]:
        return await asyncio.to_thread(
            self._doctor_report_sync,
            verify=verify,
            deep=deep,
            disposable=disposable,
            offline=offline,
        )

    async def adoctor(
        self,
        *,
        verify: bool = False,
        deep: bool = False,
        disposable: bool = False,
        offline: Optional[bool] = None,
    ) -> Dict[str, Any]:
        return await self.doctor(
            verify=verify,
            deep=deep,
            disposable=disposable,
            offline=offline,
        )

    def __await__(self) -> Any:
        async def _ready() -> "_LocalAsyncCortexClient":
            if not self._ready and not self._closed:
                await asyncio.to_thread(self.start)
            return self

        return _ready().__await__()


def open_local_cortex(
    db_path: Optional[Union[str, os.PathLike[str]]] = None,
    **options: Any,
) -> CortexClient:
    """Open/discover a local Cortex daemon and return a started sync client.

    The returned object is both a typed :class:`CortexClient` and a
    :class:`LocalCortexProcess` context manager. Use ``with open_local_cortex()
    as client:`` for automatic process-group teardown, or call ``client.close()``
    explicitly.
    """
    if db_path is not None:
        options.setdefault("db_path", db_path)
    session = _LocalCortexClient(**options)
    session.start()
    return session


def open_local_cortex_async(
    db_path: Optional[Union[str, os.PathLike[str]]] = None,
    **options: Any,
) -> AsyncCortexClient:
    """Async twin of :func:`open_local_cortex`.

    Usable as ``async with open_local_cortex_async() as client:`` or
    ``client = await open_local_cortex_async()`; the returned object is both a
    typed :class:`AsyncCortexClient` and a :class:`LocalCortexProcess`. Call
    ``await client.aclose()`` or synchronous ``client.close()`` explicitly when
    not using a context manager.
    """
    if db_path is not None:
        options.setdefault("db_path", db_path)
    session = _LocalAsyncCortexClient(**options)
    session.start()
    return session


# Graph role parity: CortexClient.local() / AsyncCortexClient.local().
def _cortex_client_local(cls: Any, *args: Any, **kwargs: Any) -> CortexClient:
    return open_local_cortex(*args, **kwargs)


def _async_cortex_client_local(cls: Any, *args: Any, **kwargs: Any) -> AsyncCortexClient:
    return open_local_cortex_async(*args, **kwargs)


if not hasattr(CortexClient, "local"):
    CortexClient.local = classmethod(_cortex_client_local)  # type: ignore[attr-defined]
if not hasattr(AsyncCortexClient, "local"):
    AsyncCortexClient.local = classmethod(  # type: ignore[attr-defined]
        _async_cortex_client_local
    )
