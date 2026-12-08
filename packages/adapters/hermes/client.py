"""Zero-dependency Cortex v2 client for the Hermes memory provider.

Transport order:

1. Local Cortex v2 HTTP server (``urllib.request`` only, no third-party deps)
   at ``http://127.0.0.1:8787`` by default.
2. Optional local ``cortex`` CLI fallback (``cortex <op> --json`` reading a JSON
   payload on stdin) when the HTTP server is unreachable and a binary is
   configured or discoverable. The fallback is opt-out via
   ``CORTEX_ALLOW_CLI=0``.

Configuration (environment wins over the provider-owned sidecar
``$HERMES_HOME/cortex.json``)::

    CORTEX_URL        base URL of the local Cortex v2 server
    CORTEX_API_KEY    optional bearer/API key (``X-API-Key`` header)
    CORTEX_SCOPE      default recall/write scope id (default ``private``)
    CORTEX_TIMEOUT_S  per-request timeout in seconds (default ``5``)
    CORTEX_CLI        path to a ``cortex`` binary for the CLI fallback
    CORTEX_ALLOW_CLI  ``0`` disables the CLI fallback entirely

Every method raises :class:`CortexError` on failure; nothing here swallows a
transport error, because the provider's fail-closed checkpoint contract needs
an unambiguous signal that the durable write did *not* happen.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, Mapping, Optional

__all__ = [
    "CortexConfig",
    "CortexError",
    "CortexClient",
    "DEFAULT_URL",
    "CLIENT_VERSION",
]

CLIENT_VERSION = "2.0.0-alpha.1"
DEFAULT_URL = "http://127.0.0.1:8787"
DEFAULT_SCOPE = "private"
DEFAULT_TIMEOUT_S = 5.0

_OP_TIMEOUTS = {
    "record": 10.0,
    "assert": 10.0,
    "recall": 5.0,
    "forget": 15.0,
    "watch": 5.0,
    "health": 2.0,
}


class CortexError(RuntimeError):
    """A Cortex transport or protocol failure, with explicit provenance."""

    def __init__(
        self,
        message: str,
        *,
        status: Optional[int] = None,
        code: str = "",
        detail: str = "",
        transport: str = "http",
    ) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.detail = detail
        self.transport = transport

    def __str__(self) -> str:  # keep messages single-line for logs
        base = super().__str__()
        return base.replace("\n", " ")


def _clean(value: Any) -> str:
    return str(value or "").strip()


def _read_sidecar(hermes_home: str) -> Dict[str, Any]:
    """Read ``$HERMES_HOME/cortex.json`` (non-secret provider config)."""
    home = Path(hermes_home).expanduser() if hermes_home else Path.home() / ".hermes"
    try:
        raw = (home / "cortex.json").read_text(encoding="utf-8")
    except OSError:
        return {}
    try:
        data = json.loads(raw)
    except ValueError:
        return {}
    return data if isinstance(data, dict) else {}


def _env_bool(name: str, default: bool) -> bool:
    raw = _clean(os.environ.get(name)).lower()
    if not raw:
        return default
    return raw not in {"0", "false", "no", "off"}


@dataclass(frozen=True)
class CortexConfig:
    """Resolved, immutable client configuration (one per provider instance)."""

    url: str = DEFAULT_URL
    api_key: str = ""
    scope: str = DEFAULT_SCOPE
    timeout_s: float = DEFAULT_TIMEOUT_S
    cli: str = ""
    allow_cli_fallback: bool = True

    @classmethod
    def resolve(
        cls,
        hermes_home: str = "",
        *,
        url: Optional[str] = None,
        api_key: Optional[str] = None,
        scope: Optional[str] = None,
        cli: Optional[str] = None,
        allow_cli_fallback: Optional[bool] = None,
        env: Optional[Mapping[str, str]] = None,
        sidecar: Optional[Mapping[str, Any]] = None,
    ) -> "CortexConfig":
        """Merge explicit overrides, environment, then the sidecar file."""
        environ: Mapping[str, str] = os.environ if env is None else env
        side = _read_sidecar(hermes_home) if sidecar is None else dict(sidecar)

        base = (
            url
            or _clean(environ.get("CORTEX_URL"))
            or _clean(environ.get("CORTEX_BASE_URL"))
            or _clean(side.get("url"))
            or DEFAULT_URL
        )
        base = base.rstrip("/")

        key = _clean(api_key) if api_key is not None else _clean(environ.get("CORTEX_API_KEY"))

        resolved_scope = (
            scope
            or _clean(environ.get("CORTEX_SCOPE"))
            or _clean(side.get("scope"))
            or DEFAULT_SCOPE
        )

        timeout_raw = _clean(environ.get("CORTEX_TIMEOUT_S")) or _clean(side.get("timeout_s"))
        try:
            timeout_s = float(timeout_raw) if timeout_raw else DEFAULT_TIMEOUT_S
        except ValueError:
            timeout_s = DEFAULT_TIMEOUT_S
        if timeout_s <= 0:
            timeout_s = DEFAULT_TIMEOUT_S

        cli_path = _clean(cli) if cli is not None else (
            _clean(environ.get("CORTEX_CLI")) or _clean(side.get("cli"))
        )
        if not cli_path:
            cli_path = shutil.which("cortex") or ""

        allow_cli = (
            allow_cli_fallback
            if allow_cli_fallback is not None
            else _env_bool("CORTEX_ALLOW_CLI", True)
        )

        return cls(
            url=base,
            api_key=key,
            scope=resolved_scope,
            timeout_s=timeout_s,
            cli=cli_path,
            allow_cli_fallback=bool(allow_cli),
        )

    @property
    def usable_url(self) -> bool:
        parsed = urllib.parse.urlparse(self.url or "")
        return parsed.scheme in {"http", "https"} and bool(parsed.netloc)


class CortexClient:
    """Thin JSON-over-HTTP (plus optional CLI) client for Cortex v2.

    Routes mirror the Cortex v2 tool contract one-to-one so the REST surface is
    a parity view of MCP::

        POST /v1/record   recorder evidence
        POST /v1/recall   evidence-first, fenced recall
        POST /v1/assert   assert a belief
        POST /v1/forget   retract + tombstone
        GET  /v1/watch    local recall-time change deltas
        GET  /health      liveness probe
    """

    ROUTE_RECORD = "/v1/record"
    ROUTE_RECALL = "/v1/recall"
    ROUTE_ASSERT = "/v1/assert"
    ROUTE_FORGET = "/v1/forget"
    ROUTE_WATCH = "/v1/watch"
    ROUTE_HEALTH = "/health"

    def __init__(self, config: Optional[CortexConfig] = None, *, hermes_home: str = "") -> None:
        self._config = config or CortexConfig.resolve(hermes_home)
        self.last_transport = "http"

    # -- introspection -------------------------------------------------------

    @classmethod
    def from_env(cls, hermes_home: str = "", **overrides: Any) -> "CortexClient":
        return cls(CortexConfig.resolve(hermes_home, **overrides))

    @property
    def config(self) -> CortexConfig:
        return self._config

    @property
    def scope(self) -> str:
        return self._config.scope

    def available(self) -> bool:
        """Local configuration check only — never touches the network."""
        return self._config.usable_url or bool(self._config.cli)

    # -- operations ----------------------------------------------------------

    def record(
        self,
        content: str,
        *,
        source_class: str = "hermes_turn",
        source_uri: str = "",
        recorded_by: str = "",
        scope: Optional[str] = None,
        idempotency_key: str = "",
        metadata: Optional[Mapping[str, Any]] = None,
        valid_at: str = "",
    ) -> Dict[str, Any]:
        """Record immutable evidence. ``idempotency_key`` makes retries upsert."""
        payload: Dict[str, Any] = {
            "content": content,
            "source_class": source_class,
            "source_uri": source_uri or "hermes://transcript",
            "recorded_by": recorded_by,
            "scope": scope or self._config.scope,
        }
        if idempotency_key:
            payload["idempotency_key"] = idempotency_key
        if metadata:
            payload["metadata"] = dict(metadata)
        if valid_at:
            payload["valid_at"] = valid_at
        return self._call("record", "POST", self.ROUTE_RECORD, payload)

    def recall(
        self,
        query: str,
        *,
        k: int = 8,
        max_tokens: int = 2000,
        min_standing: str = "proposed",
        scope: Optional[str] = None,
        as_of: str = "",
        include_history: bool = False,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "query": query,
            "k": max(1, int(k)),
            "max_tokens": max(1, int(max_tokens)),
            "min_standing": min_standing,
            "scope": scope or self._config.scope,
            "include_history": bool(include_history),
        }
        if as_of:
            payload["as_of"] = as_of
        return self._call("recall", "POST", self.ROUTE_RECALL, payload)

    def assert_belief(
        self,
        content: str,
        *,
        kind: str = "fact",
        claim_key: str = "",
        derived_from: Optional[list] = None,
        quotes: Optional[list] = None,
        operation: str = "add",
        scope: Optional[str] = None,
        valid_at: str = "",
        builder_model: str = "",
        builder_endpoint: str = "",
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "content": content,
            "kind": kind,
            "operation": operation,
            "scope": scope or self._config.scope,
            "derived_from": list(derived_from or []),
            "quotes": list(quotes or []),
        }
        if claim_key:
            payload["claim_key"] = claim_key
        if valid_at:
            payload["valid_at"] = valid_at
        if builder_model:
            payload["builder_model"] = builder_model
        if builder_endpoint:
            payload["builder_endpoint"] = builder_endpoint
        return self._call("assert", "POST", self.ROUTE_ASSERT, payload)

    def forget(
        self,
        *,
        reason: str,
        evidence_id: str = "",
        belief_id: str = "",
        value: str = "",
        scope: Optional[str] = None,
        crypto_shred: bool = True,
    ) -> Dict[str, Any]:
        if not (evidence_id or belief_id or value):
            raise CortexError("forget requires evidence_id, belief_id or value", code="invalid_request")
        payload: Dict[str, Any] = {
            "reason": reason,
            "scope": scope or self._config.scope,
            "crypto_shred": bool(crypto_shred),
        }
        if evidence_id:
            payload["evidence_id"] = evidence_id
        if belief_id:
            payload["belief_id"] = belief_id
        if value:
            payload["value"] = value
        return self._call("forget", "POST", self.ROUTE_FORGET, payload)

    def watch(self, *, since_seq: Optional[int] = None, scope: Optional[str] = None) -> Dict[str, Any]:
        query: Dict[str, str] = {"scope": scope or self._config.scope}
        if since_seq is not None:
            query["since_seq"] = str(int(since_seq))
        path = f"{self.ROUTE_WATCH}?{urllib.parse.urlencode(query)}"
        return self._call("watch", "GET", path, None)

    def health(self) -> Dict[str, Any]:
        return self._call("health", "GET", self.ROUTE_HEALTH, None)

    # -- transport -----------------------------------------------------------

    def _call(
        self,
        op: str,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]],
    ) -> Dict[str, Any]:
        timeout = _OP_TIMEOUTS.get(op, self._config.timeout_s)
        try:
            payload = self._http(method, path, body, timeout)
            self.last_transport = "http"
            return payload
        except CortexError as error:
            if error.status is not None or not self._config.allow_cli_fallback or not self._config.cli:
                raise
            # Transport-level failure: the local CLI can still reach the store.
            payload = self._cli(op, body)
            self.last_transport = "cli"
            return payload

    def _http(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]],
        timeout: float,
    ) -> Dict[str, Any]:
        if not self._config.usable_url:
            raise CortexError(
                f"invalid Cortex URL: {self._config.url!r}",
                code="invalid_url",
            )
        url = f"{self._config.url}{path}"
        headers = {
            "Accept": "application/json",
            "User-Agent": f"cortex-hermes/{CLIENT_VERSION}",
        }
        data: Optional[bytes] = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        if self._config.api_key:
            headers["X-API-Key"] = self._config.api_key
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                raw = response.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", errors="replace")[:400]
            except Exception:  # pragma: no cover - defensive
                detail = ""
            raise CortexError(
                f"cortex HTTP {exc.code} on {method} {path}: {detail or exc.reason}",
                status=int(exc.code),
                code="http_error",
                detail=detail,
            ) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise CortexError(
                f"cortex unreachable at {self._config.url} ({method} {path}): {exc}",
                code="unreachable",
            ) from exc

        if not raw.strip():
            return {}
        try:
            parsed = json.loads(raw)
        except ValueError as exc:
            raise CortexError(
                f"cortex returned non-JSON on {method} {path}",
                code="invalid_json",
                detail=raw[:300],
            ) from exc
        return parsed if isinstance(parsed, dict) else {"result": parsed}

    def _cli(self, op: str, body: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        command = [self._config.cli, op, "--json"]
        try:
            completed = subprocess.run(
                command,
                input=json.dumps(body or {}, ensure_ascii=False),
                text=True,
                capture_output=True,
                timeout=self._config.timeout_s + 30.0,
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise CortexError(
                f"cortex CLI fallback failed ({self._config.cli} {op}): {exc}",
                code="cli_failed",
                transport="cli",
            ) from exc
        if completed.returncode != 0:
            raise CortexError(
                f"cortex CLI {op} exited {completed.returncode}: "
                f"{(completed.stderr or completed.stdout or '').strip()[:300]}",
                code="cli_failed",
                transport="cli",
            )
        stdout = (completed.stdout or "").strip()
        if not stdout:
            return {}
        try:
            parsed = json.loads(stdout)
        except ValueError as exc:
            raise CortexError(
                f"cortex CLI {op} returned non-JSON output",
                code="invalid_json",
                detail=stdout[:300],
                transport="cli",
            ) from exc
        return parsed if isinstance(parsed, dict) else {"result": parsed}
