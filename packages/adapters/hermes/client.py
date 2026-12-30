"""Zero-dependency Cortex v2 client for the Hermes memory provider.

Transport order:

1. Local Cortex v2 HTTP server (``urllib.request`` only, no third-party deps)
   at ``http://127.0.0.1:8787`` by default.
2. Optional local ``cortex`` CLI fallback (``cortex <op> --json`` reading a JSON
   payload on stdin) when the HTTP server is unreachable and a binary is
   configured or discoverable. ``CORTEX_ALLOW_CLI=0`` disables it entirely.

**Split-brain guard.** The CLI fallback reads whatever store the local binary
points at. When ``CORTEX_URL`` names a *remote* hub, silently falling back
would answer from a stale local database — so the fallback is only used when
the configured URL is loopback (``127.0.0.1``, ``localhost``, ``::1``) or when
an operator explicitly forces it with ``CORTEX_ALLOW_CLI=1`` (or an explicit
``allow_cli_fallback=True`` caller override). A remote hub that fails raises.

Configuration (environment wins over the provider-owned sidecar
``$HERMES_HOME/cortex.json``)::

    CORTEX_URL        base URL of the local Cortex v2 server
    CORTEX_API_KEY    optional bearer/API key (``X-API-Key`` header)
    CORTEX_SCOPE      explicitly pin reads *and* writes to this one scope
                      (unset ⇒ recall searches every authorized scope; writes
                      keep the single-scope default ``private``)
    CORTEX_TIMEOUT_S  per-request timeout in seconds (default ``5``)
    CORTEX_CLI        path to a ``cortex`` binary for the CLI fallback
    CORTEX_ALLOW_CLI  ``0`` disables the CLI fallback (``1`` forces it on
                      non-loopback URLs)

Timeout precedence (documented, not implicit):

* ``CORTEX_TIMEOUT_S`` (or the sidecar ``timeout_s``) **explicitly set** wins
  for *every* operation — a user who asked for 2 s never waits 15 s for
  ``forget``.
* Otherwise the per-operation defaults below apply, never shorter than the
  configured (default) timeout: ``record``/``assert`` 10 s, ``forget`` 15 s,
  ``recall`` 20 s (an explicit Tier D recall escalates through up to three
  decomposition rounds and takes 6–20 s on large corpora, so a shorter default
  broke the read path with socket timeouts), ``watch`` 5 s, ``health`` 5 s
  (the 2 s health floor never shortens the configured default).

Read-only / sync policy (sidecar only — **no new environment variables**):
``$HERMES_HOME/cortex.json`` may carry ``"read_only": true`` (server role is
read-only: skip automatic transcript writes) and ``"sync_turns": false``
(retain automatic recall but stop writing turns). Both default to write-enabled
so an untouched profile behaves exactly as before.

Circuit breaker (doc 21 §3): each client instance keeps its own
``closed | open | half_open`` state with a monotonic ``30 s → 60 s → 120 s``
backoff and a single ``1.5 s`` ``GET /health`` probe when the deadline passes.
An HTTP answer (``status is not None``) proves the daemon is reachable and never
trips the breaker; a transport failure opens it. A **pure read timeout under a
tightened ceiling** (``timeout_ceiling_s`` below the op's own budget — ambient
prefetch's 2 s against recall's 20 s) is reported as ``code="timeout"`` and does
**not** open the breaker: a healthy daemon that is cold or searching many
scopes at 2.2 s must not disable every explicit ``cortex_recall`` (10–20 s
budget) for the next 30 s. A refused connection, DNS failure, reset pipe — even
during prefetch — and a timeout past the op's full budget still open it.
Ambient prefetch passes ``allow_cli=False`` + ``timeout_ceiling_s`` so a dead
daemon never spawns a cold-start CLI subprocess, while explicit loopback
tools/writes keep the serialized CLI fallback. The ``circuit_open`` error names
the last transport error so operators see *why* the breaker opened.
:meth:`CortexClient.circuit_status` reports the transport truth
(``daemon_reachable``, ``circuit_state``, ``circuit_open_until``,
``circuit_retry_in_s``, ``last_error``, ``last_error_code``).

Multi-scope reads (``cortex/multi-scope@1``, doc 20 §5)
======================================================

* **Reads** — :meth:`CortexClient.recall` accepts ``scope`` (one id, ``"*"``
  allowed) or ``scope_ids`` (a list of ids or ``"*"``). When neither is given
  and the operator never pinned ``CORTEX_SCOPE`` / the sidecar ``scope``, the
  request carries **no** scope field at all: the server searches every scope
  the API key may read (fail-closed inside the server, never widened here).
  Pinning a concrete scope keeps the exact old single-scope read.
* **Writes** — ``record`` / ``assert`` / ``forget`` / ``watch`` stay strictly
  single-scope (default ``private``); a wildcard or a scope list is rejected
  locally with ``invalid_request`` before any HTTP call.
* Zero new environment variables and zero third-party dependencies.

Errors carry the **structured server code**. When an HTTP error body is the
Cortex envelope ``{"success": false, "error": "…", "code": "…"}`` the raised
:class:`CortexError` keeps ``code`` verbatim (``tombstone_blocked``,
``scope_forbidden``, ``insufficient_role``, ``citations_unresolved``,
``belief.empty_claim_key`` …), plus ``status``/``http_status``. ``http_error``
is only the fallback for an unstructured body.

Every method raises :class:`CortexError` on failure; nothing here swallows a
transport error, because the provider's fail-closed checkpoint contract needs
an unambiguous signal that the durable write did *not* happen.
"""

from __future__ import annotations

import asyncio
import copy
import email.utils
import inspect
import ipaddress
import json
import math
import os
import re
import shutil
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Tuple

__all__ = [
    "CortexConfig",
    "CortexError",
    "CortexClient",
    "DEFAULT_URL",
    "CLIENT_VERSION",
    "PROMPT_NOTE_MAX_CHARS",
    "ALL_SCOPES_WILDCARD",
    "LOOPBACK_HOSTS",
    "CIRCUIT_BACKOFF_S",
    "CIRCUIT_PROBE_TIMEOUT_S",
    "is_loopback_url",
    "sanitize_url",
    "redact_secrets",
    "format_tier_advice",
    "CONTINUITY_SCHEMA",
    "CONTINUITY_EVENT_TYPES",
    "CONTINUITY_ROUTES",
    "ContinuityWireTransport",
    "ClientContinuityBackend",
    "continuity_capabilities_v1",
    "negotiate_continuity_capabilities",
]

CLIENT_VERSION = "2.3.6"
DEFAULT_URL = "http://127.0.0.1:8787"
DEFAULT_SCOPE = "private"
#: Read-side wildcard: search every scope the caller is authorized to read.
ALL_SCOPES_WILDCARD = "*"
DEFAULT_TIMEOUT_S = 5.0
MIN_TIMEOUT_S = 0.1
#: Maximum character budget for operator-local prompt / tool notes in
#: ``$HERMES_HOME/cortex.json`` (keeps system prompts and tool schemas compact
#: and cache-stable).
PROMPT_NOTE_MAX_CHARS = 600
_KNOWN_TOOL_NAMES = frozenset(
    {
        "cortex_recall",
        "cortex_record",
        "cortex_assert",
        "cortex_forget",
        "cortex_watch",
    }
)
_CTRL_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

#: Per-instance HTTP circuit breaker (doc 21 §3).
#: Backoff steps after consecutive transport failures, in order; the last one
#: repeats. All times are monotonic except ``_circuit_open_until_wall`` which
#: exists only so ``circuit_status()`` can report an ISO-8601 deadline.
CIRCUIT_BACKOFF_S = (30.0, 60.0, 120.0)
#: A half-open probe uses the fast local ``GET /health``; 1.5 s is ample on
#: loopback and keeps a flapping daemon from stalling a turn.
CIRCUIT_PROBE_TIMEOUT_S = 1.5

#: Hosts whose ``cortex`` CLI reads the *same* store as the HTTP server.
LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1", "::ffff:127.0.0.1"})

#: Per-operation defaults, used only when the operator did not set a timeout.
_OP_TIMEOUTS = {
    "record": 10.0,
    "assert": 10.0,
    # Tier D recalls escalate through up to three decomposition rounds and
    # legitimately take 6–20 s on large corpora; 5 s produced socket timeouts
    # (and spurious CLI fallbacks) on the read path.
    "recall": 20.0,
    "forget": 15.0,
    "watch": 5.0,
    "health": 5.0,
}

#: Query parameter names whose values are treated as credentials.
_SECRET_QUERY_KEYS = frozenset(
    {
        "token",
        "key",
        "api_key",
        "apikey",
        "secret",
        "password",
        "auth",
        "access_token",
    }
)

#: ``localhost:<port>`` or ``<ip>:<port>`` — never a model-space id.
_HOST_PORT_RE = re.compile(
    r"(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[0-9a-fA-F:]+\]):\d+",
    re.IGNORECASE,
)

#: URLs embedded in free-form error text.
_URL_IN_TEXT_RE = re.compile(r"https?://[^\s'\"<>)\]]+", re.IGNORECASE)


def sanitize_url(url: str) -> str:
    """Return ``url`` with userinfo stripped and secret query values redacted."""
    text = str(url or "")
    if not text:
        return ""
    try:
        parts = urllib.parse.urlsplit(text)
    except ValueError:
        return redact_secrets(text)
    if not parts.scheme and not parts.netloc:
        return redact_secrets(text)
    netloc = parts.netloc
    if "@" in netloc:
        # Drop ``user:pass@`` (the last ``@`` separates userinfo from the host).
        netloc = netloc.rsplit("@", 1)[1]
    query = parts.query
    if query:
        segments: List[str] = []
        for segment in query.split("&"):
            if "=" in segment:
                raw_key, _raw_value = segment.split("=", 1)
                try:
                    decoded_key = urllib.parse.unquote_plus(raw_key).strip().lower()
                except Exception:  # pragma: no cover - defensive
                    decoded_key = raw_key.strip().lower()
                if decoded_key in _SECRET_QUERY_KEYS:
                    segments.append(f"{raw_key}=[REDACTED]")
                    continue
            segments.append(segment)
        query = "&".join(segments)
    try:
        return urllib.parse.urlunsplit(
            (parts.scheme, netloc, parts.path, query, parts.fragment)
        )
    except ValueError:  # pragma: no cover - defensive
        return redact_secrets(text)


def redact_secrets(text: str, api_key: str = "") -> str:
    """Redact Cortex API keys, bearer tokens and URL userinfo from ``text``."""
    result = str(text if text is not None else "")
    key = str(api_key or "")
    if len(key) >= 4:
        result = result.replace(key, "[REDACTED]")
    result = re.sub(
        r"cortex_(?:rw|ro|in|ad)_[A-Za-z0-9._-]+", "[REDACTED]", result
    )
    result = re.sub(
        r"(Bearer\s+)[A-Za-z0-9._-]+", r"\1[REDACTED]", result, flags=re.IGNORECASE
    )
    result = re.sub(r"sk-[A-Za-z0-9._-]+", "[REDACTED]", result)
    result = re.sub(r"://[^/@\s]+@", "://[REDACTED]@", result)
    return result


def _redact_text(text: str, api_key: str = "") -> str:
    """Sanitize any embedded URLs, then redact secrets from free-form text."""

    def _sanitize_match(match: "re.Match[str]") -> str:
        return sanitize_url(match.group(0))

    raw = str(text if text is not None else "")
    if not raw:
        return ""
    cleaned = _URL_IN_TEXT_RE.sub(_sanitize_match, raw)
    return redact_secrets(cleaned, api_key)


def is_loopback_url(url: str) -> bool:
    """True when ``url`` addresses the local loopback interface.

    Only loopback URLs may use the CLI fallback without an explicit override:
    reading a local database behind a failed remote hub is a split brain.
    The host is validated as an actual loopback address, so lookalikes such as
    ``127.evil.com`` or ``127.0.0.1@evil.com`` are rejected.
    """
    try:
        host = (urllib.parse.urlsplit(str(url or "")).hostname or "").strip().lower()
    except ValueError:  # pragma: no cover - exotic urls
        return False
    if not host:
        return False
    if host == "localhost":
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    if address.is_loopback:
        return True
    mapped = getattr(address, "ipv4_mapped", None)
    return bool(mapped is not None and mapped.is_loopback)


def _parse_retry_after(raw: Any) -> Optional[float]:
    """Parse a ``Retry-After`` header (seconds or HTTP-date), clamped >= 0."""
    if raw is None:
        return None
    text = str(raw).strip()
    if not text:
        return None
    try:
        value = float(text)
    except (TypeError, ValueError):
        try:
            parsed = email.utils.parsedate_to_datetime(text)
        except (TypeError, ValueError, OverflowError):
            return None
        if parsed is None:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        value = (parsed - datetime.now(timezone.utc)).total_seconds()
    return max(0.0, float(value))


class CortexError(RuntimeError):
    """A Cortex transport or protocol failure, with explicit provenance.

    ``code`` is the structured server code whenever the server sent one, so a
    caller can branch on ``tombstone_blocked`` instead of parsing prose.
    """

    def __init__(
        self,
        message: str,
        *,
        status: Optional[int] = None,
        code: str = "",
        detail: str = "",
        transport: str = "http",
        timeout: bool = False,
        retry_after_s: Optional[float] = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        #: Alias kept because operators/hosts read the HTTP status by this name.
        self.http_status = status
        self.code = code
        self.detail = detail
        self.transport = transport
        #: True when the failure was a *pure read timeout* — the socket was
        #: accepted and the daemon simply did not answer in time. A refused
        #: connection / DNS failure / reset pipe is not a timeout.
        self.timeout = bool(timeout)
        #: Parsed ``Retry-After`` delay in seconds (HTTP 429 and friends).
        self.retry_after_s = retry_after_s

    def __str__(self) -> str:  # keep messages single-line for logs
        base = super().__str__()
        return base.replace("\n", " ")


def _clean(value: Any) -> str:
    return str(value or "").strip()


def _is_timeout_exc(exc: BaseException) -> bool:
    """True when ``exc`` is a *read timeout*, not a connection failure.

    ``urlopen`` surfaces a tight budget in three shapes: a bare
    ``TimeoutError``/``socket.timeout``, or a ``URLError`` whose ``reason`` is
    one of those. A refused connection, a DNS failure or a reset pipe is a
    different beast and must stay a real transport failure.
    """
    timeouts = (TimeoutError, socket.timeout)
    if isinstance(exc, timeouts):
        return True
    if isinstance(exc, urllib.error.URLError):
        return isinstance(getattr(exc, "reason", None), timeouts)
    return False


def _transport_error(
    url: str,
    method: str,
    path: str,
    timeout: float,
    exc: BaseException,
    api_key: str = "",
) -> "CortexError":
    """Wrap a transport exception, flagging a *pure read timeout*.

    The ``code`` stays ``unreachable`` for backward compatibility with callers
    (and the operator CLI) that already branch on it; ``error.timeout`` marks
    the narrower case so :meth:`CortexClient._call` can decide whether the
    shared circuit breaker should open.
    """
    is_timeout = _is_timeout_exc(exc)
    safe_url = redact_secrets(sanitize_url(url), api_key)
    safe_path = redact_secrets(str(path or ""), api_key)
    safe_exc = _redact_text(str(exc), api_key)
    if is_timeout:
        return CortexError(
            f"cortex timed out at {safe_url} after {timeout:g}s "
            f"({method} {safe_path}): {safe_exc}",
            code="unreachable",
            timeout=True,
        )
    return CortexError(
        f"cortex unreachable at {safe_url} ({method} {safe_path}): {safe_exc}",
        code="unreachable",
    )


def _normalize_scope_ids(value: Any) -> Any:
    """Normalize a read-side scope list to ``"*"`` or a deduped ``list[str]``.

    ``None`` means "not supplied" (distinct from an empty list, which is an
    explicit contract violation — ``400 invalid_request``, doc 20 §2 R1).
    A comma-separated string is accepted so a CLI/query-string form forwards
    unchanged; ``["*"]`` collapses to the wildcard, and a wildcard mixed with
    concrete ids is rejected because it would make the request ambiguous.
    Ordered containers only (``list``/``tuple``): a ``set`` has no caller order
    and is rejected instead of being silently re-ordered.
    """
    if value is None:
        return None
    if isinstance(value, str):
        raw = value.strip()
        if raw == ALL_SCOPES_WILDCARD:
            return ALL_SCOPES_WILDCARD
        parts = [part.strip() for part in raw.split(",") if part.strip()]
    elif isinstance(value, (list, tuple)):
        parts = []
        for item in value:
            if not isinstance(item, str):
                raise CortexError(
                    "scope_ids must be a list of scope id strings or '*'",
                    code="invalid_request",
                )
            text = item.strip()
            if text:
                parts.append(text)
    else:
        raise CortexError(
            "scope_ids must be a list of scope id strings or '*'",
            code="invalid_request",
        )
    if not parts:
        raise CortexError("scope_ids must not be empty", code="invalid_request")
    if ALL_SCOPES_WILDCARD in parts:
        if len(parts) > 1:
            raise CortexError(
                "scope_ids '*' cannot be combined with concrete scope ids",
                code="invalid_request",
            )
        return ALL_SCOPES_WILDCARD
    seen = set()
    ordered: List[str] = []
    for part in parts:
        if part not in seen:
            seen.add(part)
            ordered.append(part)
    return ordered


def _structured_error(body: str) -> Tuple[str, str]:
    """Extract ``(code, message)`` from a Cortex error envelope body.

    Accepts the REST envelope ``{"success": false, "error": "…", "code": "…"}``
    and the nested MCP-ish form ``{"error": {"code": "…", "message": "…"}}``.
    Returns ``("", "")`` for anything that is not a JSON object with a code.
    """
    if not body:
        return "", ""
    try:
        parsed = json.loads(body)
    except ValueError:
        return "", ""
    if not isinstance(parsed, Mapping):
        return "", ""
    code = _clean(parsed.get("code"))
    message = ""
    error = parsed.get("error")
    if isinstance(error, Mapping):
        code = code or _clean(error.get("code"))
        message = _clean(error.get("message")) or _clean(error.get("error"))
    elif isinstance(error, str):
        message = _clean(error)
    message = message or _clean(parsed.get("message"))
    return code, message


def _read_sidecar(hermes_home: str) -> Dict[str, Any]:
    """Read ``$HERMES_HOME/cortex.json`` (non-secret provider config)."""
    raw_home = _clean(hermes_home) or _clean(os.environ.get("HERMES_HOME"))
    if raw_home:
        home = Path(raw_home).expanduser()
    else:
        home = Path.home().expanduser() / ".hermes"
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
    """Read a boolean env var (kept for callers that only need the raw flag)."""
    raw = _clean(os.environ.get(name)).lower()
    if not raw:
        return default
    return raw not in {"0", "false", "no", "off"}


def _sidecar_bool(value: Any, default: bool) -> bool:
    """Coerce a sidecar JSON value to a bool; ``None``/blank keeps ``default``."""
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    raw = _clean(value).lower()
    if not raw:
        return default
    return raw not in {"0", "false", "no", "off"}


def _normalize_operator_note(
    value: Any,
    *,
    max_chars: int = PROMPT_NOTE_MAX_CHARS,
) -> str:
    """Normalize an optional operator prompt/tool note from ``cortex.json``.

    Non-string or blank values collapse to ``""``. Control characters other
    than newline are stripped, line endings are normalized to ``\\n``, and
    long notes are cleanly bounded to ``max_chars`` characters.
    """
    if not isinstance(value, str):
        return ""
    cleaned = value.replace("\r\n", "\n").replace("\r", "\n")
    cleaned = _CTRL_CHARS_RE.sub("", cleaned).strip()
    if not cleaned:
        return ""
    if len(cleaned) > max_chars:
        cleaned = cleaned[:max_chars].rstrip()
    return cleaned


def _normalize_tool_notes(
    value: Any,
    *,
    max_chars: int = PROMPT_NOTE_MAX_CHARS,
) -> Dict[str, str]:
    """Normalize optional ``tool_notes`` mapping from ``cortex.json``."""
    if not isinstance(value, Mapping):
        return {}
    out: Dict[str, str] = {}
    for raw_name, raw_note in value.items():
        name = _clean(raw_name)
        if name not in _KNOWN_TOOL_NAMES:
            continue
        note = _normalize_operator_note(raw_note, max_chars=max_chars)
        if note:
            out[name] = note
    return out


@dataclass(frozen=True)
class CortexConfig:
    """Resolved, immutable client configuration (one per provider instance)."""

    url: str = DEFAULT_URL
    api_key: str = field(default="", repr=False)
    scope: str = DEFAULT_SCOPE
    #: True when the operator explicitly pinned ``scope`` (override, env or
    #: sidecar) to a non-wildcard value. Unpinned reads search every authorized
    #: scope; writes still default to ``scope``/``DEFAULT_SCOPE``.
    scope_pinned: bool = False
    timeout_s: float = DEFAULT_TIMEOUT_S
    #: True when the operator set ``CORTEX_TIMEOUT_S`` / sidecar ``timeout_s``.
    timeout_explicit: bool = False
    cli: str = ""
    allow_cli_fallback: bool = True
    #: True when the operator forced the fallback (env or explicit override).
    allow_cli_forced: bool = False
    #: Sidecar ``read_only``: the server role cannot write, skip auto-sync.
    read_only: bool = False
    #: Sidecar ``sync_turns``: keep automatic per-turn transcript writes.
    sync_turns: bool = True
    #: Sidecar ``require_grant`` / alias ``requireGrant``: require an explicit
    #: ``cortex/recipient-grant@1`` envelope for every memory mutation.
    #: Defaults to False (100% backward compatible).
    require_grant: bool = False
    #: Sidecar ``prompt_note``: optional static operator note appended after
    #: ``SYSTEM_PROMPT_BLOCK`` (<= 600 chars, byte-identical default when empty).
    prompt_note: str = ""
    #: Sidecar ``recall_tool_note``: optional static operator note appended to
    #: the ``cortex_recall`` tool description (<= 600 chars).
    recall_tool_note: str = ""
    #: Optional per-tool operator notes from sidecar ``tool_notes`` (frozen
    #: sorted ``(tool_name, note)`` pairs).
    tool_notes: Tuple[Tuple[str, str], ...] = ()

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
        require_grant: Optional[bool] = None,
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

        # A scope only counts as "pinned" when the operator named it; the
        # built-in default keeps recall unpinned (full authorized scope) while
        # writes still land in DEFAULT_SCOPE. An explicit "*" is a wildcard
        # pin, i.e. still not a single concrete read scope.
        explicit_scope = (
            _clean(scope)
            or _clean(environ.get("CORTEX_SCOPE"))
            or _clean(side.get("scope"))
        )
        resolved_scope = explicit_scope or DEFAULT_SCOPE
        scope_pinned = bool(explicit_scope) and explicit_scope != ALL_SCOPES_WILDCARD

        timeout_raw = _clean(environ.get("CORTEX_TIMEOUT_S")) or _clean(side.get("timeout_s"))
        timeout_explicit = False
        timeout_s = DEFAULT_TIMEOUT_S
        if timeout_raw:
            try:
                timeout_s = float(timeout_raw)
            except ValueError:
                timeout_s = DEFAULT_TIMEOUT_S
            else:
                if not math.isfinite(timeout_s) or timeout_s <= 0:
                    timeout_s = DEFAULT_TIMEOUT_S
                    timeout_explicit = False
                else:
                    timeout_explicit = True

        cli_path = _clean(cli) if cli is not None else (
            _clean(environ.get("CORTEX_CLI")) or _clean(side.get("cli"))
        )
        if not cli_path:
            cli_path = shutil.which("cortex") or ""

        # CLI fallback policy: an explicit override or CORTEX_ALLOW_CLI=1 is a
        # *forced* choice; otherwise the fallback is only ever used against a
        # loopback URL (see ``cli_fallback_permitted``) so a remote hub failure
        # can never be answered from a local database.
        env_allow = _clean(environ.get("CORTEX_ALLOW_CLI")).lower()
        if allow_cli_fallback is not None:
            allow_cli = bool(allow_cli_fallback)
            allow_cli_forced = allow_cli
        elif env_allow:
            allow_cli = env_allow not in {"0", "false", "no", "off"}
            allow_cli_forced = allow_cli
        else:
            allow_cli = True
            allow_cli_forced = False

        prompt_note = _normalize_operator_note(side.get("prompt_note"))
        merged_tool_notes = _normalize_tool_notes(side.get("tool_notes"))
        explicit_recall_note = _normalize_operator_note(side.get("recall_tool_note"))
        if explicit_recall_note:
            merged_tool_notes["cortex_recall"] = explicit_recall_note
        recall_tool_note = merged_tool_notes.get("cortex_recall", "")
        frozen_tool_notes = tuple(sorted(merged_tool_notes.items()))

        return cls(
            url=base,
            api_key=key,
            scope=resolved_scope,
            scope_pinned=scope_pinned,
            timeout_s=timeout_s,
            timeout_explicit=timeout_explicit,
            cli=cli_path,
            allow_cli_fallback=bool(allow_cli),
            allow_cli_forced=bool(allow_cli_forced),
            # Provider-owned sidecar flags only (zero environment-variable
            # budget): write-enabled defaults keep untouched profiles identical.
            read_only=_sidecar_bool(side.get("read_only"), False),
            sync_turns=_sidecar_bool(side.get("sync_turns"), True),
            require_grant=(
                bool(require_grant)
                if require_grant is not None
                else _sidecar_bool(
                    side.get("require_grant")
                    if "require_grant" in side
                    else side.get("requireGrant"),
                    False,
                )
            ),
            prompt_note=prompt_note,
            recall_tool_note=recall_tool_note,
            tool_notes=frozen_tool_notes,
        )

    def tool_note(self, tool_name: str) -> str:
        """Return the optional operator note configured for *tool_name*, else ``""``."""
        if tool_name == "cortex_recall" and self.recall_tool_note:
            return self.recall_tool_note
        for name, note in self.tool_notes:
            if name == tool_name:
                return note
        return ""

    @property
    def usable_url(self) -> bool:
        parsed = urllib.parse.urlparse(self.url or "")
        return parsed.scheme in {"http", "https"} and bool(parsed.netloc)

    @property
    def loopback(self) -> bool:
        """True when the configured URL addresses the local box."""
        return is_loopback_url(self.url)

    def cli_fallback_permitted(self) -> bool:
        """Whether the local ``cortex`` CLI may stand in for the HTTP server.

        Denied for a remote hub unless the operator explicitly forced it —
        otherwise a failed remote write could be answered from a stale local
        store (split brain).
        """
        if not self.allow_cli_fallback or not self.cli:
            return False
        return bool(self.allow_cli_forced or is_loopback_url(self.url))

    def timeout_for(self, op: str) -> float:
        """Resolved per-operation timeout (precedence documented in module doc)."""
        op_default = _OP_TIMEOUTS.get(op, DEFAULT_TIMEOUT_S)
        configured = max(float(self.timeout_s), MIN_TIMEOUT_S)
        if self.timeout_explicit:
            return configured
        return max(configured, op_default)


class CortexClient:
    """Thin JSON-over-HTTP (plus optional CLI) client for Cortex v2.

    Routes mirror the Cortex v2 tool contract one-to-one so the REST surface is
    a parity view of MCP::

        POST /v1/record   recorder evidence
        POST /v1/recall   evidence-first, fenced recall (one scope, a subset, or all)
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
        # Circuit-breaker state is strictly per instance (multiplexed gateways
        # must never share a breaker). ``_circuit_lock`` guards the state
        # machine; ``_cli_lock`` serialises the cold-start CLI subprocess so a
        # failed daemon cannot fork one per caller.
        self._circuit_lock = threading.Lock()
        self._cli_lock = threading.Lock()
        self._circuit_state = "closed"
        self._consecutive_failures = 0
        self._circuit_open_until = 0.0
        self._circuit_open_until_wall = 0.0
        self._circuit_probe_inflight = False
        self._daemon_reachable: Optional[bool] = None
        #: ``"http"``/``"cli"`` once a transport was attempted, ``""`` before.
        self.last_transport = ""
        self.last_error = ""
        self.last_error_code = ""
        #: Last parsed HTTP ``Retry-After`` delay (seconds), cleared on success.
        self.last_retry_after_s: Optional[float] = None

    # -- circuit breaker (doc 21 §3) ----------------------------------------

    def is_circuit_open(self) -> bool:
        """True while the breaker is open and its backoff has not elapsed."""
        with self._circuit_lock:
            return (
                self._circuit_state == "open"
                and time.monotonic() < self._circuit_open_until
            )

    def circuit_status(self) -> Dict[str, Any]:
        """Structured transport/breaker snapshot for ``recall_status``/CLI.

        Purely local (no network). ``circuit_open_until`` is an ISO-8601 UTC
        string only while the breaker is genuinely open; an open breaker whose
        deadline passed reports ``half_open`` because the next call probes.
        """
        with self._circuit_lock:
            monotonic_now = time.monotonic()
            state = self._circuit_state
            open_until = self._circuit_open_until
            open_until_wall = self._circuit_open_until_wall
            if state == "open" and monotonic_now >= open_until:
                state = "half_open"
            failures = self._consecutive_failures
        retry_in_s = 0
        open_until_iso = ""
        if state == "open":
            retry_in_s = max(0, int(round(open_until - monotonic_now)))
            if open_until_wall:
                open_until_iso = time.strftime(
                    "%Y-%m-%dT%H:%M:%SZ", time.gmtime(open_until_wall)
                )
        status: Dict[str, Any] = {
            "transport": self.last_transport or "none",
            "daemon_reachable": self._daemon_reachable,
            "circuit_state": state,
            "circuit_open_until": open_until_iso,
            "circuit_retry_in_s": retry_in_s,
            "consecutive_failures": int(failures),
            "last_error": _redact_text(self.last_error, self._config.api_key),
            "last_error_code": self.last_error_code,
        }
        if self.last_retry_after_s is not None:
            status["retry_after_s"] = self.last_retry_after_s
        return status

    def _circuit_gate(self) -> str:
        """Classify what the next call may do, atomically.

        Returns ``"closed"`` (call as usual), ``"probe"`` (this caller owns the
        single half-open probe), ``"blocked_open"`` (still backing off) or
        ``"blocked_probe"`` (another caller is already probing).
        """
        with self._circuit_lock:
            now = time.monotonic()
            if self._circuit_state == "open":
                if now < self._circuit_open_until:
                    return "blocked_open"
                if self._circuit_probe_inflight:
                    return "blocked_probe"
                self._circuit_state = "half_open"
                self._circuit_probe_inflight = True
                return "probe"
            if self._circuit_state == "half_open":
                return "blocked_probe"
            return "closed"

    def _circuit_probe(self, timeout: float) -> bool:
        """Run the single half-open ``GET /health`` probe.

        Returns ``True`` when the daemon answered — including HTTP 4xx/5xx
        answers, which prove reachability (doc 21 §3) and close the breaker
        exactly like a success — and ``False`` only for a transport-level
        failure, which re-opens the breaker at the next backoff step.

        The in-flight latch is ALWAYS released in ``finally``; an unexpected
        ``BaseException`` (e.g. ``KeyboardInterrupt``) restores ``open`` so the
        breaker can never wedge permanently in ``half_open``.
        """
        try:
            try:
                self._http(
                    "GET",
                    self.ROUTE_HEALTH,
                    None,
                    max(float(timeout), MIN_TIMEOUT_S),
                )
            except CortexError as error:
                if error.status is not None:
                    # The daemon answered over HTTP: it is reachable. Close.
                    self._record_http_success()
                    return True
                # Transport-level probe failure: re-open at the next step.
                self._record_transport_failure(error)
                return False
            except Exception as exc:  # pragma: no cover - defensive
                self._record_transport_failure(
                    CortexError(
                        "cortex health probe failed: "
                        + _redact_text(str(exc), self._config.api_key),
                        code="unreachable",
                    )
                )
                return False
            self._record_http_success()
            return True
        finally:
            with self._circuit_lock:
                self._circuit_probe_inflight = False
                if self._circuit_state == "half_open":
                    # Unexpected exit while probing: reopen so the next caller
                    # can probe instead of blocking forever.
                    self._circuit_state = "open"

    def _record_transport_failure(self, error: CortexError) -> None:
        """Open the breaker (or advance its backoff) after a transport failure."""
        self.last_error = str(error)
        self.last_error_code = error.code or "unreachable"
        with self._circuit_lock:
            self._daemon_reachable = False
            self._consecutive_failures += 1
            index = min(self._consecutive_failures - 1, len(CIRCUIT_BACKOFF_S) - 1)
            backoff = CIRCUIT_BACKOFF_S[index]
            self._circuit_open_until = time.monotonic() + backoff
            self._circuit_open_until_wall = time.time() + backoff
            self._circuit_state = "open"
            self._circuit_probe_inflight = False

    def _record_http_success(self) -> None:
        self.last_transport = "http"
        with self._circuit_lock:
            self._circuit_state = "closed"
            self._consecutive_failures = 0
            self._circuit_open_until = 0.0
            self._circuit_open_until_wall = 0.0
            self._circuit_probe_inflight = False
            self._daemon_reachable = True
        self.last_error = ""
        self.last_error_code = ""
        self.last_retry_after_s = None

    def _circuit_open_error(self) -> CortexError:
        with self._circuit_lock:
            remaining = self._circuit_open_until - time.monotonic()
        retry_in_s = max(0, int(round(remaining)))
        # Name the cause: an operator who sees "circuit open" needs to know
        # whether the socket was refused or the daemon merely missed a tight
        # ambient budget. Truncated so the message stays one readable line.
        reason = _redact_text(_clean(self.last_error), self._config.api_key)[:120]
        suffix = f"; last error: {reason}" if reason else ""
        return CortexError(
            f"Cortex daemon circuit open (retry in {retry_in_s}s{suffix})",
            code="circuit_open",
            transport="http",
        )

    def _circuit_open_response(
        self,
        op: str,
        body: Optional[Dict[str, Any]],
        *,
        allow_cli: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Answer while the breaker is open: CLI fallback or fail fast.

        Ambient prefetch (``allow_cli=False``) and any profile whose CLI
        fallback is not permitted raise ``circuit_open`` immediately — zero
        socket, zero subprocess. An explicit loopback tool/write that *is*
        permitted uses the serialized CLI instead of hammering the dead socket
        on every call.
        """
        if allow_cli is not False and self._config.cli_fallback_permitted():
            return self._cli_serialized(op, body)
        raise self._circuit_open_error()

    def _cli_serialized(
        self, op: str, body: Optional[Dict[str, Any]]
    ) -> Dict[str, Any]:
        """Run the CLI fallback under ``_cli_lock``, preserving provenance."""
        with self._cli_lock:
            self.last_transport = "cli"
            try:
                payload = self._cli(op, body)
            except CortexError as error:
                # Keep ``last_transport == "cli"`` even on a failed fallback:
                # that is where the attempt actually went.
                self.last_error = str(error)
                self.last_error_code = error.code
                raise
        # A successful CLI call proves the *store* is reachable, not the
        # daemon: keep the transport error visible while the breaker is open.
        self.last_transport = "cli"
        return payload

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

    @property
    def scope_pinned(self) -> bool:
        """True when the operator pinned recall to one concrete scope."""
        return bool(self._config.scope_pinned)

    def available(self) -> bool:
        """Local configuration check only — never touches the network."""
        return bool(
            self._config.usable_url or self._config.cli_fallback_permitted()
        )

    # -- scope resolution ----------------------------------------------------

    def effective_write_scope(self, scope: Optional[str] = None) -> str:
        """Public view of the single concrete scope a write resolves to."""
        return self._write_scope(scope)

    def _write_scope(self, scope: Any) -> str:
        """Resolve the single concrete scope for a mutation.

        Writes never fan out: a wildcard (``"*"``) or a scope list is rejected
        locally with ``invalid_request`` so the contract fails closed before a
        request is sent (doc 20 §2 R5). Omitting ``scope`` keeps the existing
        single-scope default (``scope`` → ``DEFAULT_SCOPE``).
        """
        if scope is not None and not isinstance(scope, str):
            raise CortexError(
                'writes take exactly one concrete scope; "*" and scope lists are read-only',
                code="invalid_request",
            )
        requested = _clean(scope)
        if requested:
            if requested == ALL_SCOPES_WILDCARD:
                raise CortexError(
                    'writes require one concrete scope; "*" is a read-only wildcard',
                    code="invalid_request",
                )
            return requested
        configured = _clean(self._config.scope)
        if not configured or configured == ALL_SCOPES_WILDCARD:
            return DEFAULT_SCOPE
        return configured

    def _enforce_mutation_grant(
        self,
        *,
        grant: Any = None,
        principal: Optional[str] = None,
        now_ms: Optional[int] = None,
        scope_id: str = "",
        task_key: str = "",
        revoked: Any = None,
        revoked_at: Any = None,
        revoked_grant_ids: Any = None,
        revoked_principal_ids: Any = None,
    ) -> None:
        if not self._config.require_grant:
            return
        validator: Any = None
        try:
            import importlib

            module_name = (
                f"{__package__}.p58_continuity" if __package__ else "p58_continuity"
            )
            try:
                _p58 = importlib.import_module(module_name)
            except Exception:
                _p58 = importlib.import_module("p58_continuity")
            validator = getattr(_p58, "validate_mutation_grant", None)
        except Exception:
            validator = None
        if not callable(validator):
            raise CortexError(
                "insufficient grant: grant_policy_unavailable (grant validator unavailable)",
                code="insufficient_grant",
                detail="grant_policy_unavailable",
            )
        if not scope_id:
            reason = "invalid_context"
            raise CortexError(
                f"insufficient grant: {reason} (a concrete target scope is required in strict grant mode)",
                code="insufficient_grant",
                detail=reason,
            )
        effective_principal = _clean(principal) or "hermes"
        clock = (
            int(now_ms)
            if isinstance(now_ms, (int, float)) and not isinstance(now_ms, bool)
            else int(time.time() * 1000)
        )
        outcome = validator(
            grant,
            now_ms=clock,
            scope_id=scope_id,
            recipient_principal_id=effective_principal,
            task_key=task_key,
            revoked=revoked,
            revoked_at=revoked_at,
            revoked_grant_ids=revoked_grant_ids,
            revoked_principal_ids=revoked_principal_ids,
        )
        if not isinstance(outcome, dict) or not outcome.get("ok"):
            reason = _clean(outcome.get("reason") if isinstance(outcome, dict) else "") or "invalid_grant"
            message = _clean(outcome.get("message") if isinstance(outcome, dict) else "") or "grant rejected"
            raise CortexError(
                f"insufficient grant: {reason} ({message})",
                code="insufficient_grant",
                detail=reason,
            )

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
        integrity: Optional[str] = None,
        grant: Any = None,
        principal: Optional[str] = None,
        now_ms: Optional[int] = None,
        revoked: Any = None,
        revoked_at: Any = None,
        revoked_grant_ids: Any = None,
        revoked_principal_ids: Any = None,
    ) -> Dict[str, Any]:
        """Record immutable evidence. ``idempotency_key`` makes retries upsert."""
        resolved_scope = self._write_scope(scope)
        self._enforce_mutation_grant(
            grant=grant,
            principal=principal,
            now_ms=now_ms,
            scope_id=resolved_scope,
            revoked=revoked,
            revoked_at=revoked_at,
            revoked_grant_ids=revoked_grant_ids,
            revoked_principal_ids=revoked_principal_ids,
        )
        payload: Dict[str, Any] = {
            "content": content,
            "source_class": source_class,
            "source_uri": source_uri or "hermes://transcript",
            "recorded_by": recorded_by,
            "scope": resolved_scope,
        }
        if idempotency_key:
            payload["idempotency_key"] = idempotency_key
        if metadata:
            payload["metadata"] = dict(metadata)
        if valid_at:
            payload["valid_at"] = valid_at
        if isinstance(integrity, str) and integrity.strip():
            payload["integrity"] = integrity.strip()
        return self._call("record", "POST", self.ROUTE_RECORD, payload)

    def recall(
        self,
        query: str,
        *,
        k: int = 8,
        max_tokens: int = 2000,
        min_standing: str = "proposed",
        scope: Optional[str] = None,
        scope_ids: Any = None,
        as_of: str = "",
        include_history: bool = False,
        use_decomposer: Optional[bool] = None,
        allow_cli: Optional[bool] = None,
        timeout_ceiling_s: Optional[float] = None,
    ) -> Dict[str, Any]:
        """Evidence-first recall across one scope, a subset, or all of them.

        Scope precedence (doc 20 §2 R1/R3):

        1. ``scope_ids`` — a non-empty ordered list of concrete scope ids or
           ``"*"``; an empty list, a set, or a wildcard mixed with concrete ids
           raises ``invalid_request`` locally, and so does combining it with any
           singular ``scope`` (``"*"`` included). Sent as ``"scopeIds"`` (no
           ``"scope"``).
        2. ``scope`` — one concrete id or ``"*"``; sent as ``"scope"``.
        3. An operator-pinned ``scope`` (env/sidecar/override) — sent as
           ``"scope"`` so a pinned profile keeps the exact old behaviour.
        4. Otherwise **no scope field is sent**: the server searches every
           scope the caller is authorized to read (clipped by the API key).

        ``use_decomposer`` is only sent when the caller states it: ``False``
        forces the fast single-pass path (ambient prefetch), ``True`` forces
        multi-round decomposition, ``None`` leaves the server default (Tier D
        escalation for an explicit tool call).

        ``allow_cli`` / ``timeout_ceiling_s`` let the ambient prefetch path
        forbid a cold-start CLI subprocess (``allow_cli=False``) and cap the
        request below the per-op default (doc 21 §3). Explicit tools and
        writes leave both unset, keeping the loopback fallback.
        """
        payload: Dict[str, Any] = {
            "query": query,
            "k": max(1, int(k)),
            "max_tokens": max(1, int(max_tokens)),
            "min_standing": min_standing,
            "include_history": bool(include_history),
        }
        requested_scope = _clean(scope) if isinstance(scope, str) else scope
        if requested_scope is not None and not isinstance(requested_scope, str):
            raise CortexError(
                "scope must be one scope id string ('*' allowed)", code="invalid_request"
            )
        requested_scope = requested_scope or ""
        normalized_ids = _normalize_scope_ids(scope_ids)
        # R1: a singular scope (concrete or "*") never rides along with a
        # plural list — pick one shape and fail closed on the ambiguity.
        if normalized_ids is not None and requested_scope:
            raise CortexError(
                "recall takes either one scope or a scope list, not both",
                code="invalid_request",
            )
        if normalized_ids is not None:
            payload["scopeIds"] = normalized_ids
        elif requested_scope:
            payload["scope"] = requested_scope
        elif self._config.scope_pinned:
            payload["scope"] = self._config.scope
        if as_of:
            payload["as_of"] = as_of
        if use_decomposer is not None:
            payload["use_decomposer"] = bool(use_decomposer)
        return self._call(
            "recall",
            "POST",
            self.ROUTE_RECALL,
            payload,
            allow_cli=allow_cli,
            timeout_ceiling_s=timeout_ceiling_s,
        )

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
        grant: Any = None,
        principal: Optional[str] = None,
        now_ms: Optional[int] = None,
        revoked: Any = None,
        revoked_at: Any = None,
        revoked_grant_ids: Any = None,
        revoked_principal_ids: Any = None,
    ) -> Dict[str, Any]:
        resolved_scope = self._write_scope(scope)
        self._enforce_mutation_grant(
            grant=grant,
            principal=principal,
            now_ms=now_ms,
            scope_id=resolved_scope,
            revoked=revoked,
            revoked_at=revoked_at,
            revoked_grant_ids=revoked_grant_ids,
            revoked_principal_ids=revoked_principal_ids,
        )
        payload: Dict[str, Any] = {
            "content": content,
            "kind": kind,
            "operation": operation,
            "scope": resolved_scope,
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
        grant: Any = None,
        principal: Optional[str] = None,
        now_ms: Optional[int] = None,
        revoked: Any = None,
        revoked_at: Any = None,
        revoked_grant_ids: Any = None,
        revoked_principal_ids: Any = None,
    ) -> Dict[str, Any]:
        if not (evidence_id or belief_id or value):
            raise CortexError("forget requires evidence_id, belief_id or value", code="invalid_request")
        payload: Dict[str, Any] = {
            "reason": reason,
            "crypto_shred": bool(crypto_shred),
        }
        has_id_target = bool(evidence_id or belief_id)
        resolved_scope = ""
        if scope is not None:
            resolved_scope = self._write_scope(scope)
            payload["scope"] = resolved_scope
        elif has_id_target and not self._config.scope_pinned:
            # Let the server resolve the target record's owning scope when the
            # caller forgot by id and the profile is not pinned to one scope.
            resolved_scope = ""
        else:
            resolved_scope = self._write_scope(None)
            payload["scope"] = resolved_scope
        self._enforce_mutation_grant(
            grant=grant,
            principal=principal,
            now_ms=now_ms,
            scope_id=resolved_scope,
            revoked=revoked,
            revoked_at=revoked_at,
            revoked_grant_ids=revoked_grant_ids,
            revoked_principal_ids=revoked_principal_ids,
        )
        if evidence_id:
            payload["evidence_id"] = evidence_id
        if belief_id:
            payload["belief_id"] = belief_id
        if value:
            payload["value"] = value
        return self._call("forget", "POST", self.ROUTE_FORGET, payload)

    def watch(self, *, since_seq: Optional[int] = None, scope: Optional[str] = None) -> Dict[str, Any]:
        # Watch is recall-time *governance* deltas: strictly single-scope.
        resolved_scope = self._write_scope(scope)
        payload: Dict[str, Any] = {"scope": resolved_scope}
        query: Dict[str, str] = {"scope": resolved_scope}
        if since_seq is not None:
            payload["since_seq"] = int(since_seq)
            query["since_seq"] = str(int(since_seq))
        path = f"{self.ROUTE_WATCH}?{urllib.parse.urlencode(query)}"
        return self._call("watch", "GET", path, payload)

    def health(self) -> Dict[str, Any]:
        return self._call("health", "GET", self.ROUTE_HEALTH, None)

    def continuity_transport(
        self,
        *,
        routes: Optional[Mapping[str, Tuple[str, str]]] = None,
        invoke: Optional[Any] = None,
    ) -> "ContinuityWireTransport":
        """Build the W54 continuity transport over this client.

        Pure construction: no capability probe or network call happens until a
        caller invokes one of the transport's camelCase methods.
        """
        return ContinuityWireTransport(
            ClientContinuityBackend(self, routes=routes, invoke=invoke)
        )

    # -- transport -----------------------------------------------------------

    def _call(
        self,
        op: str,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]],
        *,
        allow_cli: Optional[bool] = None,
        timeout_ceiling_s: Optional[float] = None,
    ) -> Dict[str, Any]:
        base_timeout = self._config.timeout_for(op)
        timeout = base_timeout
        #: True only when the caller's ceiling *shortened* the op's own budget
        #: (ambient prefetch passes 2 s against recall's 20 s default). A pure
        #: read timeout under a tightened ceiling means "too slow for this
        #: budget", not "daemon dead", so it must not trip the shared breaker.
        ceiling_applied = False
        if timeout_ceiling_s is not None:
            timeout = min(
                base_timeout, max(float(timeout_ceiling_s), MIN_TIMEOUT_S)
            )
            ceiling_applied = timeout < base_timeout

        # --- circuit gate ---------------------------------------------------
        gate = self._circuit_gate()
        if gate == "probe":
            if not self._circuit_probe(min(CIRCUIT_PROBE_TIMEOUT_S, timeout)):
                return self._circuit_open_response(op, body, allow_cli=allow_cli)
        elif gate in {"blocked_open", "blocked_probe"}:
            return self._circuit_open_response(op, body, allow_cli=allow_cli)

        # --- the real HTTP attempt -----------------------------------------
        self.last_transport = "http"
        try:
            try:
                payload = self._http(method, path, body, timeout)
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                # A transport exception that escaped ``_http`` (a wrapped
                # transport or a stdlib timeout raised between reads):
                # classify it exactly like ``_http`` would have.
                raise _transport_error(
                    self._config.url,
                    method,
                    path,
                    timeout,
                    exc,
                    self._config.api_key,
                ) from exc
        except CortexError as error:
            if error.status is not None:
                # Any HTTP answer (4xx/5xx) proves the daemon is reachable; an
                # HTTP status is never a transport failure, so it never trips
                # the breaker and a CLI cannot improve on the answer.
                with self._circuit_lock:
                    self._daemon_reachable = True
                    self._circuit_state = "closed"
                    self._consecutive_failures = 0
                    self._circuit_open_until = 0.0
                    self._circuit_open_until_wall = 0.0
                    self._circuit_probe_inflight = False
                self.last_error = str(error)
                self.last_error_code = error.code
                self.last_retry_after_s = error.retry_after_s
                raise
            if error.timeout and ceiling_applied:
                # Healthy-but-slow daemon on a tight ambient budget: record the
                # timeout and raise ``code="timeout"`` WITHOUT opening the
                # shared 30 s breaker, so the next explicit cortex_recall
                # (10–20 s budget) still works. Prefetch's own per-query
                # cooldown (PREFETCH_FAILURE_TTL_S) keeps a genuinely slow
                # daemon from being hammered.
                timeout_error = CortexError(
                    str(error),
                    code="timeout",
                    detail=error.detail,
                    transport=error.transport,
                    timeout=True,
                )
                self.last_error = str(timeout_error)
                self.last_error_code = "timeout"
                raise timeout_error from error
            if error.code != "unreachable":
                # Configuration/protocol errors (invalid_url, invalid_json…)
                # are not a dead socket: record and re-raise without tripping.
                self.last_error = str(error)
                self.last_error_code = error.code
                raise
            # A real connection failure (refused, DNS, reset, broken pipe) — or
            # a timeout past the op's full budget — is a dead/hung daemon.
            self._record_transport_failure(error)
            if allow_cli is False or not self._config.cli_fallback_permitted():
                raise self._explain_no_fallback(error)
            # Transport-level failure against a loopback (or forced) store: the
            # local CLI reaches the same database (serialized: no fork storm).
            return self._cli_serialized(op, body)
        self._record_http_success()
        return payload

    def _explain_no_fallback(self, error: CortexError) -> CortexError:
        """Annotate an unreachable-store error when a CLI was refused."""
        config = self._config
        if not (config.cli and config.allow_cli_fallback) or config.allow_cli_forced:
            return error
        safe_url = redact_secrets(sanitize_url(config.url), config.api_key)
        return CortexError(
            f"{_redact_text(str(error), config.api_key)} "
            f"(cortex CLI fallback skipped: {safe_url} is not loopback; "
            "set CORTEX_ALLOW_CLI=1 to force it)",
            status=error.status,
            code=error.code,
            detail=_redact_text(error.detail, config.api_key),
            transport=error.transport,
            timeout=error.timeout,
            retry_after_s=error.retry_after_s,
        )

    def _http(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]],
        timeout: float,
    ) -> Dict[str, Any]:
        api_key = self._config.api_key
        if not self._config.usable_url:
            invalid_url = redact_secrets(sanitize_url(self._config.url), api_key)
            raise CortexError(
                f"invalid Cortex URL: {invalid_url!r}",
                code="invalid_url",
            )
        url = f"{self._config.url}{path}"
        headers = {
            "Accept": "application/json",
            "User-Agent": f"cortex-hermes/{CLIENT_VERSION}",
        }
        data: Optional[bytes] = None
        if body is not None and method.upper() != "GET":
            headers["Content-Type"] = "application/json"
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
        if api_key:
            headers["X-API-Key"] = api_key
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                raw = response.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            body_text = ""
            try:
                body_text = exc.read().decode("utf-8", errors="replace")[:2000]
            except Exception:  # pragma: no cover - defensive
                body_text = ""
            # Preserve the structured Cortex code (tombstone_blocked, …) so a
            # caller branches on the contract instead of on prose.
            code, message = _structured_error(body_text)
            safe_path = redact_secrets(str(path or ""), api_key)
            safe_message = _redact_text(message, api_key)
            safe_body = _redact_text(body_text, api_key)
            safe_reason = _redact_text(str(exc.reason or ""), api_key)
            retry_header = None
            try:
                retry_header = exc.headers.get("Retry-After")
            except Exception:  # pragma: no cover - defensive
                retry_header = None
            raise CortexError(
                f"cortex HTTP {exc.code} on {method} {safe_path}: "
                f"{safe_message or safe_body or safe_reason}",
                status=int(exc.code),
                code=code or "http_error",
                detail=_redact_text(body_text[:4000], api_key),
                retry_after_s=_parse_retry_after(retry_header),
            ) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            # A pure read timeout is flagged on the error (``error.timeout``)
            # so ``_call`` can keep the shared breaker closed when only a tight
            # ambient budget was missed; the ``code`` stays ``unreachable``.
            raise _transport_error(
                self._config.url, method, path, timeout, exc, api_key
            ) from exc

        if not raw.strip():
            return {}
        try:
            parsed = json.loads(raw)
        except ValueError as exc:
            raise CortexError(
                f"cortex returned non-JSON on {method} "
                f"{redact_secrets(str(path or ''), api_key)}",
                code="invalid_json",
                detail=_redact_text(raw[:300], api_key),
            ) from exc
        return parsed if isinstance(parsed, dict) else {"result": parsed}

    def _cli(self, op: str, body: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        api_key = self._config.api_key
        payload: Dict[str, Any] = dict(body) if isinstance(body, Mapping) else {}
        command = [self._config.cli, op, "--json"]
        write_op = op in {"record", "assert", "forget", "watch"}
        if op == "recall":
            scope_ids = payload.get("scopeIds", payload.get("scope_ids"))
            if scope_ids == ALL_SCOPES_WILDCARD:
                command.append("--all-scopes")
            elif isinstance(scope_ids, str):
                value = scope_ids.strip()
                if value == ALL_SCOPES_WILDCARD:
                    command.append("--all-scopes")
                elif value:
                    if "," in value:
                        command.extend(["--scopes", value])
                    else:
                        command.extend(["--scope", value])
            elif isinstance(scope_ids, (list, tuple)):
                cleaned_scopes = [
                    str(part).strip() for part in scope_ids if str(part).strip()
                ]
                if cleaned_scopes == [ALL_SCOPES_WILDCARD]:
                    command.append("--all-scopes")
                elif cleaned_scopes:
                    command.extend(["--scopes", ",".join(cleaned_scopes)])
            elif payload.get("scope"):
                scope_value = str(payload.get("scope")).strip()
                if scope_value == ALL_SCOPES_WILDCARD:
                    command.append("--all-scopes")
                elif scope_value:
                    command.extend(["--scope", scope_value])
        elif op == "watch":
            scope_value = str(payload.get("scope") or "").strip()
            if scope_value:
                command.extend(["--scope", scope_value])
            since_seq = payload.get("since_seq", payload.get("sinceSeq"))
            if since_seq is not None:
                command.extend(["--since-seq", str(since_seq)])

        env = dict(os.environ)
        env["CORTEX_URL"] = self._config.url
        if api_key:
            env["CORTEX_API_KEY"] = api_key
        else:
            env.pop("CORTEX_API_KEY", None)
        scope_env = ""
        if self._config.scope_pinned or write_op:
            body_scope = payload.get("scope")
            if isinstance(body_scope, str) and body_scope.strip():
                scope_env = body_scope.strip()
            elif self._config.scope_pinned:
                scope_env = self._config.scope
            elif write_op:
                if op == "forget" and "scope" not in payload:
                    # Unpinned by-id forget: the HTTP path deliberately omits
                    # ``scope`` so the server resolves the target record's
                    # owning scope. Do not force ``CORTEX_SCOPE=private`` into
                    # the CLI child env either.
                    scope_env = ""
                else:
                    scope_env = self._write_scope(None)
        if scope_env:
            env["CORTEX_SCOPE"] = scope_env
        else:
            env.pop("CORTEX_SCOPE", None)

        # An explicitly configured timeout wins; only an unconfigured timeout
        # gets process-start headroom for index/DB opens.
        cli_base_timeout = max(float(self._config.timeout_s), MIN_TIMEOUT_S)
        cli_timeout = (
            cli_base_timeout
            if self._config.timeout_explicit
            else cli_base_timeout + 30.0
        )
        safe_cli = redact_secrets(str(self._config.cli or ""), api_key)
        safe_url = redact_secrets(sanitize_url(self._config.url), api_key)
        try:
            completed = subprocess.run(
                command,
                input=json.dumps(payload, ensure_ascii=False),
                text=True,
                capture_output=True,
                timeout=cli_timeout,
                check=False,
                env=env,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            raise CortexError(
                f"cortex CLI fallback failed ({safe_cli} {op} at {safe_url}): "
                f"{_redact_text(str(exc), api_key)}",
                code="cli_failed",
                transport="cli",
            ) from exc
        if completed.returncode != 0:
            stderr_text = _redact_text(
                (completed.stderr or completed.stdout or "").strip()[:300], api_key
            )
            raise CortexError(
                f"cortex CLI {op} exited {completed.returncode}: {stderr_text}",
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
                detail=_redact_text(stdout[:300], api_key),
                transport="cli",
            ) from exc
        return parsed if isinstance(parsed, dict) else {"result": parsed}


# ---------------------------------------------------------------------------
# Dynamic tier advice (Wave 28 W28-4C) — live /health only
# ---------------------------------------------------------------------------

_TIER_BY_NAME = {"basic": "A", "improved": "B", "embeddings": "C", "full": "D"}
_TIER_BY_LETTER = {"a": "A", "b": "B", "c": "C", "d": "D"}
_TIER_TITLES = {"A": "Basic", "B": "Improved", "C": "Embeddings", "D": "Full"}
_LIGHT_ON = "🟢"
_LIGHT_OFF = "⚪"
_LIGHT_WARN = "🟠"

#: Model keys the server may report. Values are model-space ids only, but the
#: allow-list plus :func:`_safe_model_value` keep an endpoint or a key from ever
#: leaking through this helper.
_SAFE_MODEL_KEYS = (
    "embedder",
    "reranker",
    "decisionModel",
    "recognitionFilter",
    "queryDecomposer",
    "builder",
    "builderLlm",
    "ingest",
)


def _mapping(value: Any) -> Mapping[str, Any]:
    return value if isinstance(value, Mapping) else {}


def _pick(source: Mapping[str, Any], *keys: str) -> Any:
    """First non-``None`` value among ``keys`` (live shape first, aliases next)."""
    for key in keys:
        value = source.get(key)
        if value is not None:
            return value
    return None


def _as_bool(value: Any) -> bool:
    if isinstance(value, bool):
        return value
    if isinstance(value, (int, float)):
        return bool(value)
    if isinstance(value, str):
        return value.strip().lower() in {"1", "true", "yes", "on", "active", "enabled"}
    return False


def _as_int(value: Any) -> Optional[int]:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value)
    if isinstance(value, str) and value.strip().lstrip("-").isdigit():
        return int(value.strip())
    return None


def _safe_model_value(value: Any) -> Optional[str]:
    """Model-space id, or ``None`` — never a URL, key or key path."""
    if value is None:
        return None
    if not isinstance(value, (str, int, float, bool)):
        return None
    text = _clean(value)
    if not text:
        return None
    lowered = text.lower()
    if "://" in lowered:
        return None
    if any(
        marker in lowered
        for marker in (
            "cortex_rw_",
            "cortex_ro_",
            "cortex_in_",
            "cortex_ad_",
            "sk-",
            "bearer ",
            "api_key",
            "apikey",
            "token=",
            "secret",
        )
    ):
        return None
    if _HOST_PORT_RE.search(text):
        return None
    return text


def format_tier_advice(health: Optional[Mapping[str, Any]]) -> Dict[str, Any]:
    """Turn a live ``/health`` payload into progressive tier guidance.

    Consumes only what the server reports at runtime:

    * the 3 tier lights — ``reranker`` / ``embeddings`` / ``llmIngestion`` in
      today's payload, or the doc-14 aliases ``rerank`` / ``llmGraph`` — plus
      the optional additive 4th **Vision** light (``capabilities.vision``),
      which never changes the Tier A–D letter;
    * ``models`` (model-space ids; endpoints and keys are scrubbed);
    * Wave 28 telemetry — ``router``, ``gainEdges``, ``evidenceLinks``,
      ``subjectMentions``, ``abstentions``.

    Output: ``{"tier", "tierLabel", "lights", "lightLine", "models", "signals",
    "now", "next", "observations", "lines", "ok"}``. Every count shown is the
    server's own live count; no benchmark number, URL or key is hard-coded and
    nothing here implies an upload or re-index is ever needed.
    """
    payload = _mapping(health)
    caps = _mapping(payload.get("capabilities"))

    rerank = _mapping(_pick(caps, "reranker", "rerank", "rerankLight"))
    rerank_active = _as_bool(_pick(rerank, "active", "on"))
    rerank_mode = _clean(_pick(rerank, "mode", "kind")).lower() or ("on" if rerank_active else "off")
    rerank_model = _safe_model_value(rerank.get("model"))
    rerank_degraded = _as_bool(_pick(rerank, "degraded", "fallback"))

    embeddings = _mapping(_pick(caps, "embeddings", "embedding"))
    embeddings_active = _as_bool(_pick(embeddings, "active", "on"))
    embeddings_mode = _clean(
        _pick(embeddings, "mode", "kind")
    ).lower() or ("on" if embeddings_active else "off")
    embeddings_model = _safe_model_value(embeddings.get("model"))
    embeddings_concurrency = _as_int(embeddings.get("concurrency"))
    backfill = _mapping(embeddings.get("backfill"))
    backfill_running = _as_bool(backfill.get("running"))

    llm = _mapping(_pick(caps, "llmIngestion", "llmGraph", "llm"))
    llm_active = _as_bool(_pick(llm, "active", "on"))
    llm_model = _safe_model_value(llm.get("model"))
    llm_concurrency = _as_int(llm.get("concurrency"))

    # Optional additive 4th light: image-input / captioning capability. The
    # server omits the block when no vision role is configured; absent is read
    # as "off" and never touches the Tier A–D derivation below.
    vision = _mapping(_pick(caps, "vision", "visionLight"))
    vision_active = _as_bool(_pick(vision, "active", "on"))
    vision_degraded = _as_bool(_pick(vision, "degraded"))
    vision_mode = _clean(_pick(vision, "mode", "kind")).lower() or (
        "on" if vision_active else "off"
    )
    vision_model = _safe_model_value(vision.get("model"))
    vision_reason = _safe_model_value(vision.get("reason"))

    if rerank_degraded:
        rerank_label = "Rerank (degraded)"
        rerank_light = _LIGHT_WARN
    elif not rerank_active and rerank_mode not in {"cpu", "gpu", "remote"}:
        rerank_label = "Rerank (off)"
        rerank_light = _LIGHT_OFF
    else:
        rerank_label = "Rerank (GPU)" if rerank_mode in {"gpu", "remote"} else "Rerank (CPU)"
        rerank_light = _LIGHT_ON

    if embeddings_active:
        embeddings_label = "Embeddings"
        embeddings_light = _LIGHT_ON
    elif embeddings_mode == "hash":
        embeddings_label = "Embeddings (hash)"
        embeddings_light = _LIGHT_OFF
    else:
        embeddings_label = "Embeddings (off)"
        embeddings_light = _LIGHT_OFF

    if llm_active:
        llm_label = f"LLM Graph ({llm_concurrency}x)" if llm_concurrency else "LLM Graph"
        llm_light = _LIGHT_ON
    else:
        llm_label = "LLM Graph (off)"
        llm_light = _LIGHT_OFF

    if vision_degraded:
        vision_label = "Vision (degraded)"
        vision_light = _LIGHT_WARN
    elif vision_active:
        vision_label = "Vision"
        vision_light = _LIGHT_ON
    else:
        vision_label = "Vision (off)"
        vision_light = _LIGHT_OFF

    declared = _clean(caps.get("tier"))
    tier = _TIER_BY_NAME.get(declared.lower(), _TIER_BY_LETTER.get(declared.lower(), ""))
    if not tier and caps:
        # Derive exactly like the server does, from the lights it reported.
        if llm_active:
            tier = "D"
        elif embeddings_active:
            tier = "C"
        elif rerank_mode in {"gpu", "remote"}:
            tier = "B"
        else:
            tier = "A"
    if not tier:
        # No capability block at all: report honestly instead of guessing.
        tier = "unknown"
    tier_label = _clean(caps.get("tierLabel")) or _TIER_TITLES.get(tier, "")

    lights = {
        "rerank": {
            "on": bool(rerank_active and not rerank_degraded),
            "degraded": bool(rerank_degraded),
            "kind": rerank_mode,
            "model": rerank_model,
            "label": rerank_label,
        },
        "embeddings": {
            "on": bool(embeddings_active),
            "kind": embeddings_mode,
            "model": embeddings_model,
            "concurrency": embeddings_concurrency,
            "backfill": {"running": bool(backfill_running)},
            "label": embeddings_label,
        },
        "llmGraph": {
            "on": bool(llm_active),
            "model": llm_model,
            "concurrency": llm_concurrency,
            "label": llm_label,
        },
        "vision": {
            "on": bool(vision_active and not vision_degraded),
            "degraded": bool(vision_degraded),
            "kind": vision_mode,
            "model": vision_model,
            "reason": vision_reason,
            "label": vision_label,
        },
    }
    light_line = (
        f"[{rerank_light} {rerank_label}] "
        f"[{embeddings_light} {embeddings_label}] "
        f"[{llm_light} {llm_label}] "
        f"[{vision_light} {vision_label}]"
    )

    models: Dict[str, Optional[str]] = {}
    reported_models = _mapping(payload.get("models"))
    for key in _SAFE_MODEL_KEYS:
        if key in reported_models:
            safe = _safe_model_value(reported_models.get(key))
            if safe is not None:
                models[key] = safe

    # -- Wave 28 telemetry -------------------------------------------------
    telemetry = _mapping(_pick(payload, "signals", "telemetry"))
    signals: Dict[str, Any] = {}
    router = _mapping(
        payload.get("router")
        if payload.get("router") is not None
        else telemetry.get("router")
    )
    if router:
        router_signal: Dict[str, Any] = {"enabled": _as_bool(router.get("enabled"))}
        tau = router.get("defaultTau")
        if isinstance(tau, (int, float)) and not isinstance(tau, bool):
            router_signal["defaultTau"] = float(tau)
        signals["router"] = router_signal
    for key in ("gainEdges", "evidenceLinks", "subjectMentions", "abstentions"):
        count = _as_int(payload.get(key) if payload.get(key) is not None else telemetry.get(key))
        if count is not None:
            signals[key] = count
    for key in ("evidenceCount", "beliefCount", "scopes"):
        count = _as_int(payload.get(key))
        if count is not None:
            signals[key] = count

    now: List[str] = [
        "Instant uploads: new evidence and beliefs are searchable as soon as they "
        "are written — no re-index, no re-upload, no export/import."
    ]
    if rerank_degraded:
        now.append(
            "Rerank: the configured reranker is degraded, so recall falls back to the "
            "built-in CPU rerank order while the endpoint is retried."
        )
    elif rerank_active:
        rerank_kind = "GPU" if rerank_mode in {"gpu", "remote"} else "CPU"
        now.append(
            f"Rerank ({rerank_kind}): recall results are reordered before the context "
            "budget is filled."
        )
    else:
        now.append(
            "Rerank: off — results return in fused retrieval order with no reordering pass."
        )
    if embeddings_active:
        now.append(
            "Embeddings: semantic recall is live"
            + (f" (model {embeddings_model})" if embeddings_model else "")
            + ("; a backfill is running." if backfill_running else "; no backfill is required.")
        )
    else:
        now.append(
            "Embeddings: the deterministic local hash embedder is answering — zero egress, "
            "but conceptual paraphrase and cross-lingual recall are not covered yet."
        )
    if llm_active:
        now.append(
            "LLM graph: enrichment runs in the background"
            + (f" at concurrency {llm_concurrency}" if llm_concurrency else "")
            + "; writes never wait on it."
        )
    else:
        now.append(
            "LLM graph: off — entities and relations come from the zero-LLM structural "
            "extractor, so graph recall is real but shallow."
        )
    if vision_degraded:
        now.append(
            "Vision: degraded — image captioning is unavailable"
            + (f" ({vision_reason})" if vision_reason else "")
            + " until the vision endpoint answers."
        )
    elif vision_active:
        now.append(
            "Vision: image captioning is live"
            + (f" (model {vision_model})" if vision_model else "")
            + "."
        )
    elif vision_reason:
        now.append(f"Vision: off — {vision_reason}.")
    else:
        now.append(
            "Vision: off — no vision role is configured, so images are not captioned yet."
        )
    if "evidenceCount" in signals or "beliefCount" in signals:
        now.append(
            f"Index: {signals.get('evidenceCount', 0)} evidence, "
            f"{signals.get('beliefCount', 0)} belief(s) across "
            f"{signals.get('scopes', 0)} scope(s)."
        )

    observations: List[str] = []
    if "router" in signals:
        if signals["router"]["enabled"]:
            observations.append(
                "Query router: on — low-confidence queries escalate to multi-hop tracing"
                + (
                    f" at tau {signals['router']['defaultTau']}"
                    if "defaultTau" in signals["router"]
                    else ""
                )
                + "."
            )
        else:
            observations.append(
                "Query router: off — no ingest role is configured, so queries stay on the "
                "local graph path and never escalate to multi-hop tracing."
            )
    gain_edges = signals.get("gainEdges")
    if gain_edges is not None:
        if gain_edges:
            observations.append(
                f"Semantic gain edges: {gain_edges} — query-adaptive traversal has live signal."
            )
        else:
            observations.append(
                "Semantic gain edges: 0 — they accrue only while enrichment runs."
            )
    evidence_links = signals.get("evidenceLinks")
    if evidence_links is not None:
        observations.append(
            f"Evidence links: {evidence_links} — proposition↔evidence edges a hop chain can follow."
        )
    subject_mentions = signals.get("subjectMentions")
    if subject_mentions is not None:
        observations.append(
            f"Subject mentions: {subject_mentions} — coreference spans indexed for entity queries."
        )
    abstentions = signals.get("abstentions")
    if abstentions is not None and abstentions > 0:
        observations.append(
            f"Abstentions: {abstentions} query(ies) honestly reported content beyond "
            "reachability instead of guessing."
        )

    candidates: List[Dict[str, Any]] = [
        {
            "tier": "B",
            "title": "Improved — dedicated reranker",
            "requires": ["CORTEX_RERANK_MODEL"],
            "unlocks": "Every recall is reordered by a dedicated reranking endpoint.",
            "cost": "One rerank call per opted-in recall; no write-path inference.",
            "reupload_needed": False,
            "restart_needed": False,
        },
        {
            "tier": "C",
            "title": "Embeddings — semantic recall",
            "requires": ["CORTEX_EMBEDDING_MODEL or CORTEX_EMBEDDER", "POST /v1/reembed"],
            "unlocks": "Conceptual paraphrase, cross-lingual and multimodal recall.",
            "cost": "Embed tokens on write plus one background backfill.",
            "reupload_needed": False,
            "restart_needed": False,
        },
        {
            "tier": "D",
            "title": "Full — parallel LLM graph",
            "requires": ["CORTEX_INGEST_MODEL", "CORTEX_INGEST_CONCURRENCY"],
            "unlocks": "LLM-extracted entities, relations and community digests alongside the "
            "structural graph.",
            "cost": "Ingest tokens, bounded by the configured concurrency, in the background.",
            "reupload_needed": False,
            "restart_needed": False,
        },
    ]
    satisfied = {
        "A": True,
        "B": bool(rerank_mode in {"gpu", "remote"} and not rerank_degraded),
        "C": bool(embeddings_active),
        "D": bool(llm_active),
    }
    next_steps = [
        hint
        for hint in candidates
        if not satisfied.get(hint["tier"], False)
        and (tier == "unknown" or hint["tier"] > tier)
    ]

    lines = [
        f"tier {tier} — {tier_label}" if tier_label else f"tier {tier}",
        f"lights: {light_line}",
    ]
    lines.extend(f"now: {line}" for line in now)
    lines.extend(f"signal: {line}" for line in observations)
    for hint in next_steps:
        lines.append(
            f"next {hint['tier']}: {hint['unlocks']} (set {', '.join(hint['requires'])}; "
            "no re-upload)"
        )

    advice: Dict[str, Any] = {
        "ok": bool(payload),
        "tier": tier,
        "tierLabel": tier_label,
        "lights": lights,
        "lightLine": light_line,
        "models": models,
        "signals": signals,
        "now": now,
        "observations": observations,
        "next": next_steps,
        "lines": lines,
    }
    if payload.get("version"):
        advice["serverVersion"] = _clean(payload.get("version"))
    return advice


# ---------------------------------------------------------------------------
# Wave 54 §6.1 — shared continuity transport (cortex/continuity@1)
# ---------------------------------------------------------------------------

CONTINUITY_SCHEMA = "cortex/continuity@1"

CROSS_HOST_HANDOFF_STATE_SCHEMA = "cortex/cross-host-handoff-state@1"
CONTINUITY_EVENT_TYPES: Tuple[str, ...] = (
    "checkpoint.append",
    "handoff.resume",
    "ack.advance",
    "feedback.record",
)
CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS = 32
CONTINUITY_MAX_REVALIDATION_CHECKPOINTS = 64
CONTINUITY_CURSOR_MAX_AGE_MS = 5 * 60_000

CONTINUITY_ERROR_CODES = frozenset(
    {
        "continuity.invalid_request",
        "continuity.invalid_checkpoint",
        "continuity.invalid_capture",
        "continuity.invalid_feedback",
        "continuity.wrong_recipient",
        "continuity.unauthorized",
        "continuity.payload_conflict",
        "continuity.sequence_conflict",
        "continuity.signature_invalid",
        "continuity.scope_mismatch",
        "continuity.unknown_revision",
        "continuity.unknown_checkpoint",
        "continuity.not_delivered",
        "continuity.interrupted",
        "continuity.capture_expired",
    }
)
_CONTINUITY_RETRYABLE_CODES = frozenset(
    {"continuity.not_delivered", "continuity.interrupted"}
)
_CONTINUITY_OP_KEYS = {
    "append": frozenset({"schema", "checkpoint"}),
    "resume": frozenset(
        {"schema", "scopeId", "sessionId", "principal", "recipient", "cursor", "now"}
    ),
    "acknowledge": frozenset(
        {
            "schema",
            "scopeId",
            "sessionId",
            "principal",
            "recipient",
            "revision",
            "delivered",
            "now",
        }
    ),
    "feedback": frozenset({"schema", "principal", "event"}),
    "deleteCapture": frozenset(
        {"schema", "scopeId", "sessionId", "turnId", "sender", "principal", "now"}
    ),
}

#: Default daemon routes. Inject a ``routes`` override at bind time (`a21`/`bind54`).
CONTINUITY_ROUTES: Dict[str, Tuple[str, str]] = {
    "capabilities": ("GET", "/v1/continuity/capabilities"),
    "append": ("POST", "/v1/continuity/append"),
    "resume": ("POST", "/v1/continuity/resume"),
    "acknowledge": ("POST", "/v1/continuity/acknowledge"),
    "feedback": ("POST", "/v1/continuity/feedback"),
    "deleteCapture": ("POST", "/v1/continuity/delete-capture"),
}


def _json_plain(value: Any) -> Any:
    """Copy a JSON-compatible value without renaming any camelCase wire key."""
    if value is None or isinstance(value, (str, bool, int)):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise ValueError("continuity wire values require finite numbers")
        return value
    if isinstance(value, Mapping):
        return {str(key): _json_plain(child) for key, child in value.items()}
    if isinstance(value, (list, tuple)):
        return [_json_plain(child) for child in value]
    raise TypeError(f"unsupported continuity wire value: {type(value).__name__}")


def _continuity_rejected(
    code: str,
    message: str,
    retryable: bool = False,
    details: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    outcome: Dict[str, Any] = {
        "status": "rejected",
        "code": code,
        "message": message,
        "retryable": bool(retryable),
    }
    if details is not None:
        outcome["details"] = _json_plain(dict(details))
    return outcome


def _continuity_unsupported(
    reason: str,
    *,
    received_schema: Optional[str] = None,
) -> Dict[str, Any]:
    outcome: Dict[str, Any] = {
        "status": "unsupported",
        "reason": reason,
        "supportedSchema": CONTINUITY_SCHEMA,
    }
    if received_schema is not None:
        outcome["receivedSchema"] = received_schema
    return outcome


def continuity_capabilities_v1() -> Dict[str, Any]:
    """Advertised capabilities for a continuity-v1 daemon."""
    return {
        "schema": CONTINUITY_SCHEMA,
        "events": list(CONTINUITY_EVENT_TYPES),
        "capture": True,
        "maxRevalidationCheckpoints": CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS,
    }


def negotiate_continuity_capabilities(payload: Any) -> Dict[str, Any]:
    """Python twin of ``negotiateContinuityCapabilities`` (typed unsupported)."""
    if not isinstance(payload, Mapping):
        return _continuity_unsupported("older_daemon")
    schema = payload.get("schema")
    if not isinstance(schema, str):
        return _continuity_unsupported("older_daemon")
    if schema != CONTINUITY_SCHEMA:
        return _continuity_unsupported("schema_mismatch", received_schema=schema)
    events = payload.get("events")
    if (
        not isinstance(events, list)
        or any(not isinstance(event, str) for event in events)
        or any(required not in events for required in CONTINUITY_EVENT_TYPES)
    ):
        return _continuity_unsupported("missing_capability", received_schema=schema)
    capture = payload.get("capture")
    if not isinstance(capture, bool):
        return _continuity_unsupported("missing_capability", received_schema=schema)
    max_checkpoints = payload.get("maxRevalidationCheckpoints")
    if (
        isinstance(max_checkpoints, bool)
        or not isinstance(max_checkpoints, int)
        or max_checkpoints < 1
        or max_checkpoints > CONTINUITY_MAX_REVALIDATION_CHECKPOINTS
    ):
        return _continuity_unsupported("missing_capability", received_schema=schema)
    return {
        "status": "ok",
        "capabilities": {
            "schema": CONTINUITY_SCHEMA,
            "events": list(CONTINUITY_EVENT_TYPES),
            "capture": capture,
            "maxRevalidationCheckpoints": max_checkpoints,
        },
    }


def resolve_maybe_awaitable(value: Any) -> Any:
    """Resolve a sync value or awaitable at the synchronous provider boundary.

    A running same-thread event loop cannot be re-entered, so an awaitable
    returned inside one is driven to completion on a short-lived worker loop.
    """
    if not inspect.isawaitable(value):
        return value

    async def _await_one() -> Any:
        return await value

    try:
        asyncio.get_running_loop()
        running = True
    except RuntimeError:
        running = False
    if not running:
        return asyncio.run(_await_one())

    box: Dict[str, Any] = {}

    def _worker() -> None:
        try:
            box["value"] = asyncio.run(_await_one())
        except BaseException as exc:  # pragma: no cover - surfaced below
            box["error"] = exc

    thread = threading.Thread(
        target=_worker, name="cortex-continuity-await", daemon=True
    )
    thread.start()
    thread.join()
    if "error" in box:
        raise box["error"]
    return box.get("value")


def _normalize_continuity_outcome(method: str, raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, Mapping):
        return _continuity_rejected(
            "continuity.invalid_request",
            f"{method} transport returned a non-object outcome",
        )
    try:
        outcome = _json_plain(dict(raw))
    except (TypeError, ValueError) as exc:
        return _continuity_rejected("continuity.invalid_request", str(exc))
    status = outcome.get("status")
    if status == "ok":
        if method == "capabilities":
            capabilities = outcome.get("capabilities")
            if not isinstance(capabilities, Mapping):
                return _continuity_rejected(
                    "continuity.invalid_request",
                    "capabilities outcome omitted the capabilities object",
                )
            return {"status": "ok", "capabilities": copy.deepcopy(capabilities)}
        if "result" not in outcome:
            return _continuity_rejected(
                "continuity.invalid_request",
                f"{method} outcome omitted the result object",
            )
        return {"status": "ok", "result": copy.deepcopy(outcome["result"])}
    if status == "unsupported":
        reason = outcome.get("reason")
        if not isinstance(reason, str) or reason not in {
            "older_daemon",
            "schema_mismatch",
            "missing_capability",
        }:
            reason = "older_daemon"
        supported = outcome.get("supportedSchema")
        if not isinstance(supported, str) or not supported:
            supported = CONTINUITY_SCHEMA
        normalized: Dict[str, Any] = {
            "status": "unsupported",
            "reason": reason,
            "supportedSchema": supported,
        }
        if isinstance(outcome.get("receivedSchema"), str):
            normalized["receivedSchema"] = outcome["receivedSchema"]
        return normalized
    if status == "rejected":
        code = outcome.get("code")
        if not isinstance(code, str) or not code:
            code = "continuity.invalid_request"
        message = outcome.get("message")
        if not isinstance(message, str) or not message:
            message = f"{method} request rejected"
        retryable = outcome.get("retryable")
        if not isinstance(retryable, bool):
            retryable = code in _CONTINUITY_RETRYABLE_CODES
        normalized = {
            "status": "rejected",
            "code": code,
            "message": message,
            "retryable": retryable,
        }
        if isinstance(outcome.get("details"), Mapping):
            normalized["details"] = copy.deepcopy(dict(outcome["details"]))
        return normalized
    return _continuity_rejected(
        "continuity.invalid_request",
        f"{method} transport returned an unknown outcome status",
    )


def _outcome_from_continuity_exception(method: str, exc: BaseException) -> Dict[str, Any]:
    code = getattr(exc, "code", "")
    status = getattr(exc, "status", None)
    parsed: Dict[str, Any] = {}
    raw_detail = getattr(exc, "detail", "")
    if isinstance(raw_detail, str) and raw_detail.strip():
        try:
            decoded = json.loads(raw_detail)
        except ValueError:
            decoded = None
        if isinstance(decoded, Mapping):
            parsed = dict(decoded)
    parsed_message = parsed.get("message")
    if not isinstance(parsed_message, str) or not parsed_message:
        fallback_message = parsed.get("error")
        parsed_message = fallback_message if isinstance(fallback_message, str) else ""
    message = parsed_message or str(exc) or (code if isinstance(code, str) else "")
    parsed_details = parsed.get("details")
    details: Dict[str, Any] = (
        dict(parsed_details) if isinstance(parsed_details, Mapping) else {}
    )
    parsed_retryable = parsed.get("retryable")
    if isinstance(code, str) and code in CONTINUITY_ERROR_CODES:
        retryable = (
            parsed_retryable
            if isinstance(parsed_retryable, bool)
            else (
                code in _CONTINUITY_RETRYABLE_CODES
                or bool(getattr(exc, "retryable", False))
            )
        )
        return _continuity_rejected(
            code,
            message or code,
            retryable,
            details or None,
        )
    if isinstance(status, int) and status in {404, 405, 501}:
        return _continuity_unsupported("older_daemon")
    if isinstance(status, int) and status in {401, 403}:
        return _continuity_rejected(
            "continuity.unauthorized",
            message or "continuity request is not authorized",
            False,
            {"httpStatus": status, **details},
        )
    if isinstance(status, int) and status == 409:
        return _continuity_rejected(
            "continuity.payload_conflict",
            message or "continuity conflict",
            False,
            {"httpStatus": status, **details},
        )
    if isinstance(status, int) and 400 <= status < 500:
        return _continuity_rejected(
            "continuity.invalid_request",
            message or "continuity request rejected",
            False,
            {"httpStatus": status, **details},
        )
    if (
        bool(getattr(exc, "timeout", False))
        or (isinstance(status, int) and status >= 500)
        or code in {"unreachable", "http_error", "invalid_json"}
    ):
        return _continuity_rejected(
            "continuity.interrupted",
            message or "continuity transport interrupted",
            True,
            details or None,
        )
    return _continuity_rejected(
        "continuity.not_delivered",
        message or type(exc).__name__,
        True,
        details or None,
    )


class ContinuityWireTransport:
    """Exact camelCase ``cortex/continuity@1`` transport with an injected backend.

    ``backend`` is an object exposing ``capabilities``, ``append``, ``resume``,
    ``acknowledge``, ``feedback`` and ``deleteCapture`` (``delete_capture`` is
    accepted as an alias), or a callable ``(method, payload) -> outcome``. Each
    method may be synchronous or return an awaitable. Outcomes are returned as
    plain JSON dicts with the TS contract's camelCase keys and never leak
    snake_case. A capability-level ``unsupported`` result is cached so later
    operations make **zero** additional backend calls.
    """

    _METHODS = (
        "capabilities",
        "append",
        "resume",
        "acknowledge",
        "feedback",
        "deleteCapture",
    )

    def __init__(self, backend: Any) -> None:
        self._backend = backend
        self._lock = threading.RLock()
        self._capabilities: Optional[Dict[str, Any]] = None
        self._unsupported: Optional[Dict[str, Any]] = None

    def reset_cache(self) -> None:
        with self._lock:
            self._capabilities = None
            self._unsupported = None

    def _backend_callable(self, method: str) -> Optional[Any]:
        backend = self._backend
        if backend is None:
            return None
        if method == "deleteCapture":
            fn = getattr(backend, "deleteCapture", None)
            if fn is None:
                fn = getattr(backend, "delete_capture", None)
        else:
            fn = getattr(backend, method, None)
        if callable(fn):
            return fn
        if callable(backend):
            return backend
        return None

    def _invoke(self, method: str, payload: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        fn = self._backend_callable(method)
        if fn is None:
            return _continuity_unsupported("missing_capability")
        try:
            if fn is self._backend and not any(
                callable(getattr(self._backend, name, None)) for name in self._METHODS
            ):
                raw = fn(method, payload)
            elif method == "capabilities":
                raw = fn()
            else:
                raw = fn(copy.deepcopy(payload))
            raw = resolve_maybe_awaitable(raw)
        except Exception as exc:
            raw = _outcome_from_continuity_exception(method, exc)
        return _normalize_continuity_outcome(method, raw)

    def _short_circuit(self) -> Optional[Dict[str, Any]]:
        with self._lock:
            if self._unsupported is not None:
                return copy.deepcopy(self._unsupported)
        return None

    def _remember_unsupported(self, outcome: Dict[str, Any]) -> Dict[str, Any]:
        with self._lock:
            self._unsupported = copy.deepcopy(outcome)
        return copy.deepcopy(outcome)

    def capabilities(self) -> Dict[str, Any]:
        with self._lock:
            if self._unsupported is not None:
                return copy.deepcopy(self._unsupported)
            if self._capabilities is not None:
                return {
                    "status": "ok",
                    "capabilities": copy.deepcopy(self._capabilities),
                }
        outcome = self._invoke("capabilities", None)
        if outcome.get("status") == "ok":
            negotiated = negotiate_continuity_capabilities(outcome.get("capabilities"))
            if negotiated.get("status") == "unsupported":
                return self._remember_unsupported(negotiated)
            capabilities = negotiated["capabilities"]
            with self._lock:
                self._capabilities = copy.deepcopy(capabilities)
            return {"status": "ok", "capabilities": copy.deepcopy(capabilities)}
        if outcome.get("status") == "unsupported":
            return self._remember_unsupported(outcome)
        return outcome

    def _precheck(
        self, method: str, request: Any
    ) -> Tuple[bool, Any]:
        if not isinstance(request, Mapping):
            return False, _continuity_rejected(
                "continuity.invalid_request",
                f"{method} request must be an object",
                False,
                {"field": "request"},
            )
        try:
            plain = _json_plain(dict(request))
        except (TypeError, ValueError) as exc:
            return False, _continuity_rejected("continuity.invalid_request", str(exc))
        schema = plain.get("schema")
        if not isinstance(schema, str) or not schema:
            return False, _continuity_rejected(
                "continuity.invalid_request",
                "request schema must be a string",
                False,
                {"field": "schema"},
            )
        if schema != CONTINUITY_SCHEMA:
            # Request-level mismatch is typed unsupported but does not poison
            # later valid requests on the same transport.
            return False, _continuity_unsupported(
                "schema_mismatch", received_schema=schema
            )
        allowed = _CONTINUITY_OP_KEYS[method]
        for key in plain:
            if key not in allowed:
                return False, _continuity_rejected(
                    "continuity.invalid_request",
                    f"unknown {method} request field: {key}",
                    False,
                    {"field": key},
                )
        return True, plain

    def _operation(self, method: str, request: Any) -> Dict[str, Any]:
        cached = self._short_circuit()
        if cached is not None:
            return cached
        ok, checked = self._precheck(method, request)
        if not ok:
            return checked
        outcome = self._invoke(method, checked)
        if outcome.get("status") == "unsupported":
            return self._remember_unsupported(outcome)
        return outcome

    def append(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self._operation("append", request)

    def resume(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self._operation("resume", request)

    def acknowledge(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self._operation("acknowledge", request)

    def feedback(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self._operation("feedback", request)

    def deleteCapture(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self._operation("deleteCapture", request)

    def delete_capture(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self.deleteCapture(request)


class ClientContinuityBackend:
    """Continuity backend over ``CortexClient._call`` (HTTP-only, no CLI)."""

    def __init__(
        self,
        client: CortexClient,
        *,
        routes: Optional[Mapping[str, Tuple[str, str]]] = None,
        invoke: Optional[Any] = None,
    ) -> None:
        self._client = client
        self._routes: Dict[str, Tuple[str, str]] = dict(CONTINUITY_ROUTES)
        if routes is not None:
            for method, route in routes.items():
                self._routes[str(method)] = (str(route[0]), str(route[1]))
        self._invoke = invoke

    def _response_outcome(self, method: str, raw: Any) -> Dict[str, Any]:
        if method == "capabilities":
            if not isinstance(raw, Mapping) or not raw:
                return negotiate_continuity_capabilities(raw)
            status = raw.get("status")
            if status == "unsupported":
                return _normalize_continuity_outcome(method, raw)
            if status == "rejected":
                return _normalize_continuity_outcome(method, raw)
            if status == "ok":
                capabilities = raw.get("capabilities")
                if isinstance(capabilities, Mapping):
                    return negotiate_continuity_capabilities(capabilities)
                payload = {key: value for key, value in raw.items() if key != "status"}
                return negotiate_continuity_capabilities(payload)
            return negotiate_continuity_capabilities(raw)
        if isinstance(raw, Mapping):
            status = raw.get("status")
            if status in {"ok", "unsupported", "rejected"}:
                return _normalize_continuity_outcome(method, raw)
            if set(raw.keys()) == {"result"}:
                return {"status": "ok", "result": copy.deepcopy(raw["result"])}
            return {"status": "ok", "result": copy.deepcopy(dict(raw))}
        return {"status": "ok", "result": copy.deepcopy(raw)}

    def _call(self, method: str, request: Optional[Dict[str, Any]]) -> Dict[str, Any]:
        if self._invoke is not None:
            try:
                raw = self._invoke(method, request)
                raw = resolve_maybe_awaitable(raw)
            except Exception as exc:
                return _outcome_from_continuity_exception(method, exc)
            return self._response_outcome(method, raw)
        http_method, path = self._routes[method]
        body = None if http_method.upper() == "GET" else request
        try:
            raw = self._client._call(
                f"continuity.{method}",
                http_method,
                path,
                body,
                allow_cli=False,
            )
        except Exception as exc:
            return _outcome_from_continuity_exception(method, exc)
        return self._response_outcome(method, raw)

    def capabilities(self) -> Dict[str, Any]:
        return self._call("capabilities", None)

    def append(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self._call("append", _json_plain(dict(request)))

    def resume(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self._call("resume", _json_plain(dict(request)))

    def acknowledge(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self._call("acknowledge", _json_plain(dict(request)))

    def feedback(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self._call("feedback", _json_plain(dict(request)))

    def deleteCapture(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self._call("deleteCapture", _json_plain(dict(request)))

    def delete_capture(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        return self.deleteCapture(request)
