"""Zero-dependency Cortex v2 client for Python.

Speaks the same ``/v1/*`` JSON surface the TypeScript SDK, the MCP server and
the Hermes adapter speak, using nothing but :mod:`urllib.request` from the
standard library. A route implemented once is therefore callable from any
harness with no third-party package installed.

Transport rules:

* Every method returns the daemon's decoded JSON payload as a :class:`dict`
  (``{"success": true, "evidence": {...}, "evidenceId": "ev_…"}``); nothing is
  silently unwrapped, so a caller can read whichever alias it needs.
* Every failure raises :class:`CortexError` carrying the **structured server
  code** (``tombstone_blocked``, ``scope_forbidden``, ``insufficient_role``,
  ``belief.empty_claim_key``, …) plus the HTTP status and a single-line
  message. ``http_error`` is only the fallback for an unstructured body.
* ``api_key`` is sent as ``X-API-Key`` when configured and is **never** printed:
  :meth:`CortexClient.__repr__` reports only whether a key is set.
* Credentials never follow a redirect off-origin: :class:`AuthStrippingRedirectHandler`
  drops ``X-API-Key`` and ``Authorization`` whenever a 3xx redirect changes the
  ``scheme://host:port`` origin, so a hub (or an attacker-controlled ``Location``)
  cannot collect the key.

Example::

    from cortex_memory import CortexClient

    client = CortexClient()                       # http://127.0.0.1:8787
    ev = client.record("Deploys happen on Fridays.")
    client.assert_belief("deploy.day", "Deploys happen on Fridays.",
                         derived_from=[ev["evidenceId"]],
                         quotes=["Deploys happen on Fridays."])
    print(client.recall("deploy cadence")["fencedContext"])
"""

from __future__ import annotations

import json
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timezone
from typing import Any, Dict, Mapping, Optional, Sequence

__all__ = [
    "AuthStrippingRedirectHandler",
    "CortexClient",
    "CortexError",
    "DEFAULT_BASE_URL",
    "DEFAULT_SCOPE_ID",
    "DEFAULT_TIMEOUT_S",
    "MAX_REASON_LENGTH",
    "MIN_REASON_LENGTH",
    "SDK_VERSION",
    "validate_forget_reason",
]

#: Bumped in lockstep with the daemon it was cut against.
SDK_VERSION = "2.0.0a1"

DEFAULT_BASE_URL = "http://127.0.0.1:8787"
DEFAULT_SCOPE_ID = "scope:private"
DEFAULT_TIMEOUT_S = 30.0

#: A forget reason is mandatory and bounded, exactly as the daemon requires.
MIN_REASON_LENGTH = 3
MAX_REASON_LENGTH = 1000


class CortexError(Exception):
    """A Cortex transport, protocol or validation failure.

    ``code`` is the structured server code whenever the daemon sent one, so a
    caller branches on ``tombstone_blocked`` instead of parsing prose.
    ``status`` is the HTTP status, or ``None`` when the request never reached
    the daemon.
    """

    def __init__(
        self,
        message: str,
        *,
        code: str = "",
        status: Optional[int] = None,
        detail: str = "",
    ) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status
        self.detail = detail

    def __str__(self) -> str:  # keep messages single-line for logs
        return str(self.message).replace("\n", " ")


def validate_forget_reason(reason: Any) -> str:
    """Return the trimmed forget reason, or raise ``invalid_request``.

    The daemon refuses a reason shorter than 3 or longer than 1000 characters;
    validating here turns a round trip into a local, non-retryable error.
    """
    text = str(reason or "").strip()
    if len(text) < MIN_REASON_LENGTH or len(text) > MAX_REASON_LENGTH:
        raise CortexError(
            f"forget reason must be {MIN_REASON_LENGTH}-{MAX_REASON_LENGTH} characters",
            code="invalid_request",
        )
    return text


def _structured_error(body: str) -> "tuple[str, str]":
    """Extract ``(code, message)`` from a Cortex error envelope body.

    Accepts the REST envelope ``{"success": false, "error": "…", "code": "…"}``
    and the nested form ``{"error": {"code": "…", "message": "…"}}``. Returns
    ``("", "")`` for anything that is not a JSON object with a code.
    """
    if not body:
        return "", ""
    try:
        parsed = json.loads(body)
    except ValueError:
        return "", ""
    if not isinstance(parsed, Mapping):
        return "", ""
    code = str(parsed.get("code") or "").strip()
    message = ""
    error = parsed.get("error")
    if isinstance(error, Mapping):
        code = code or str(error.get("code") or "").strip()
        message = str(error.get("message") or error.get("error") or "").strip()
    elif isinstance(error, str):
        message = error.strip()
    message = message or str(parsed.get("message") or "").strip()
    return code, message


def _timestamp(value: Any) -> Any:
    """Normalize a validity/as-of timestamp into what the daemon accepts.

    Integers stay integer epoch-milliseconds, strings pass through (the
    daemon parses ISO-8601 or a numeric string), and a ``datetime``/``date`` is
    rendered as ISO-8601 UTC. Anything else is a local, non-retryable error.
    """
    if value is None:
        return None
    if isinstance(value, bool):
        raise CortexError("timestamp must be ISO-8601, epoch ms or a datetime", code="invalid_request")
    if isinstance(value, datetime):
        stamp = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return stamp.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    if isinstance(value, date):
        return datetime(value.year, value.month, value.day, tzinfo=timezone.utc).isoformat().replace(
            "+00:00", "Z"
        )
    if isinstance(value, (int, float)):
        return int(value)
    text = str(value).strip()
    if not text:
        raise CortexError("timestamp must be non-empty", code="invalid_request")
    return text


def _clean_id(value: Any) -> str:
    return str(value or "").strip()


def _dict(value: Any) -> Dict[str, Any]:
    return dict(value) if isinstance(value, Mapping) else {}


#: Header names that carry a credential and must never cross an origin boundary.
AUTH_HEADER_NAMES = frozenset({"x-api-key", "authorization"})


def _origin(url: str) -> Any:
    """``(scheme, host, port)`` for a URL, with default ports normalized."""
    parsed = urllib.parse.urlsplit(str(url or ""))
    scheme = (parsed.scheme or "").lower()
    host = (parsed.hostname or "").lower()
    try:
        port = parsed.port
    except ValueError:  # pragma: no cover - malformed port
        port = None
    if port is None:
        port = 443 if scheme == "https" else 80
    return scheme, host, port


class AuthStrippingRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Follow redirects without ever carrying a credential to another origin.

    ``urllib`` copies the request headers onto the redirected request, so a
    daemon (or anything that can influence its ``Location``) could otherwise
    collect the API key by bouncing the call to ``https://evil.example``. When
    the ``scheme://host:port`` origin changes, ``X-API-Key`` and
    ``Authorization`` are dropped from the follow-up request; a same-origin
    redirect (a trailing slash, an ``/ui`` hop) keeps them.
    """

    def redirect_request(  # type: ignore[override]
        self,
        req: "urllib.request.Request",
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> Any:
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is None:
            return None
        if _origin(req.full_url) == _origin(newurl):
            return redirected
        for store in (redirected.headers, redirected.unredirected_hdrs):
            for name in [key for key in store if key.lower() in AUTH_HEADER_NAMES]:
                del store[name]
        return redirected



class CortexClient:
    """Thin JSON-over-HTTP client for a Cortex v2 daemon or hub.

    Routes mirror the Cortex v2 tool contract one-to-one, so the REST surface is
    a parity view of MCP::

        POST /v1/record          immutable evidence
        POST /v1/recall          evidence-first, fenced recall
        POST /v1/assert          assert a belief
        POST /v1/forget          retract + tombstone + cascade
        GET  /v1/documents       paginated source documents
        GET  /v1/evidence/by-source  active evidence rows for one sourceUri
        GET  /v1/graph/core      highest-degree entities plus real edges
        POST /v1/enrich          start a background LLM enrichment job
        GET  /v1/enrich/status   job state
        POST /v1/scopes          create (or re-attach to) a scope
        POST /v1/verify          audit-chain verification
        GET  /health             liveness probe
    """

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        api_key: Optional[str] = None,
        scope_id: str = DEFAULT_SCOPE_ID,
        timeout_s: float = DEFAULT_TIMEOUT_S,
    ) -> None:
        base = str(base_url or "").strip().rstrip("/")
        if not base:
            raise CortexError("base_url must be non-empty", code="invalid_options")
        scheme = urllib.parse.urlparse(base).scheme
        if scheme not in {"http", "https"}:
            raise CortexError(f"base_url must be http(s), got {base!r}", code="invalid_options")
        self.base_url = base
        self.api_key = _clean_id(api_key) or None
        self.scope_id = _clean_id(scope_id) or DEFAULT_SCOPE_ID
        self.timeout_s = float(timeout_s)
        # Private opener so credential stripping on redirects is always on and
        # the process-wide urllib opener is never mutated.
        self._opener = urllib.request.build_opener(AuthStrippingRedirectHandler())

    def __repr__(self) -> str:  # never reveal the key
        return (
            f"CortexClient(base_url={self.base_url!r}, scope_id={self.scope_id!r}, "
            f"api_key={'set' if self.api_key else 'none'})"
        )

    # -- introspection -------------------------------------------------------

    def health(self) -> Dict[str, Any]:
        """``GET /health`` — liveness, version and capability lights."""
        return self._request("GET", "/health")

    def verify(self) -> Dict[str, Any]:
        """``POST /v1/verify`` — verify the tamper-evident audit chain."""
        return self._request("POST", "/v1/verify")

    def profile(self, name: str) -> Any:
        """Return a :class:`~cortex_memory.profile.CortexProfile` over this client."""
        from .profile import CortexProfile  # local import keeps the cycle out

        return CortexProfile(self, name)

    # -- scopes --------------------------------------------------------------

    def create_scope(
        self,
        scope_id: str,
        name: str,
        kind: Optional[str] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/scopes`` — idempotent scope creation."""
        identifier = _clean_id(scope_id)
        label = str(name or "").strip()
        if not identifier:
            raise CortexError("scope_id must be non-empty", code="invalid_request")
        if not label:
            raise CortexError("scope name must be non-empty", code="invalid_request")
        body: Dict[str, Any] = {"id": identifier, "name": label}
        if kind:
            body["kind"] = str(kind).strip()
        return self._request("POST", "/v1/scopes", body)

    # -- evidence & beliefs --------------------------------------------------

    def record(
        self,
        content: str,
        *,
        scope_id: Optional[str] = None,
        source_uri: Optional[str] = None,
        source_class: Optional[str] = None,
        valid_at: Any = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/record`` — record immutable evidence."""
        text = str(content or "")
        if not text.strip():
            raise CortexError("record requires non-empty content", code="invalid_request")
        body: Dict[str, Any] = {"scope": self._scope(scope_id), "content": text}
        if _clean_id(source_uri):
            body["source_uri"] = _clean_id(source_uri)
        if _clean_id(source_class):
            body["source_class"] = _clean_id(source_class)
        stamp = _timestamp(valid_at)
        if stamp is not None:
            body["valid_at"] = stamp
        if metadata:
            body["metadata"] = _dict(metadata)
        return self._request("POST", "/v1/record", body)

    def assert_belief(
        self,
        claim_key: str,
        content: str,
        derived_from: Optional[Sequence[str]] = None,
        quotes: Optional[Sequence[str]] = None,
        *,
        scope_id: Optional[str] = None,
        valid_at: Any = None,
        operation: Optional[str] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/assert`` — assert a belief backed by quoted evidence."""
        key = _clean_id(claim_key)
        if not key:
            raise CortexError("claim_key is required", code="belief.empty_claim_key")
        text = str(content or "")
        if not text.strip():
            raise CortexError("assert_belief requires non-empty content", code="belief.empty_content")
        body: Dict[str, Any] = {
            "scope": self._scope(scope_id),
            "claim_key": key,
            "content": text,
            "derived_from": [str(item) for item in (derived_from or [])],
            "quotes": [str(item) for item in (quotes or [])],
        }
        stamp = _timestamp(valid_at)
        if stamp is not None:
            body["valid_at"] = stamp
        if _clean_id(operation):
            body["operation"] = _clean_id(operation)
        return self._request("POST", "/v1/assert", body)

    def recall(
        self,
        query: str,
        *,
        scope_id: Optional[str] = None,
        k: Optional[int] = None,
        max_tokens: Optional[int] = None,
        rerank: Optional[bool] = None,
        as_of_valid: Any = None,
        include_history: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/recall`` — evidence-first, data-fenced recall."""
        body: Dict[str, Any] = {"scope": self._scope(scope_id), "query": str(query or "")}
        if k is not None:
            body["k"] = max(1, int(k))
        if max_tokens is not None:
            body["max_tokens"] = max(1, int(max_tokens))
        if rerank is not None:
            body["rerank"] = bool(rerank)
        stamp = _timestamp(as_of_valid)
        if stamp is not None:
            body["as_of_valid"] = stamp
        if include_history is not None:
            body["include_history"] = bool(include_history)
        return self._request("POST", "/v1/recall", body)

    def forget(
        self,
        *,
        reason: str,
        value: Optional[str] = None,
        evidence_id: Optional[str] = None,
        belief_id: Optional[str] = None,
        scope_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/forget`` — retract, tombstone and cascade.

        ``reason`` is mandatory and must be 3-1000 characters; one of ``value``,
        ``evidence_id`` or ``belief_id`` names the target.
        """
        text = validate_forget_reason(reason)
        target_value = None if value is None else str(value)
        if not (target_value or _clean_id(evidence_id) or _clean_id(belief_id)):
            raise CortexError(
                "forget requires a value, evidence_id or belief_id",
                code="forget.no_target",
            )
        body: Dict[str, Any] = {"scope": self._scope(scope_id), "reason": text}
        if target_value:
            body["value"] = target_value
        if _clean_id(evidence_id):
            body["evidence_id"] = _clean_id(evidence_id)
        if _clean_id(belief_id):
            body["belief_id"] = _clean_id(belief_id)
        return self._request("POST", "/v1/forget", body)

    # -- documents & graph ---------------------------------------------------

    def list_documents(
        self,
        *,
        scope_id: Optional[str] = None,
        q: Optional[str] = None,
        source_type: Optional[str] = None,
        enrichment: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
    ) -> Dict[str, Any]:
        """``GET /v1/documents`` — one row per distinct active source document."""
        params: Dict[str, Any] = {"scope": self._scope(scope_id)}
        if _clean_id(q):
            params["q"] = _clean_id(q)
        if _clean_id(source_type):
            params["sourceType"] = _clean_id(source_type)
        if _clean_id(enrichment):
            params["enrichment"] = _clean_id(enrichment)
        if limit is not None:
            params["limit"] = max(0, int(limit))
        if offset is not None:
            params["offset"] = max(0, int(offset))
        return self._request("GET", f"/v1/documents{_query_string(params)}")

    def evidence_by_source(
        self,
        source_uri: str,
        *,
        scope_id: Optional[str] = None,
        limit: int = 200,
    ) -> Dict[str, Any]:
        """``GET /v1/evidence/by-source`` — active evidence rows for one source.

        Returns the daemon payload ``{"success": true, "scope": …, "sourceUri":
        …, "items": [...]}`` with the rows ordered oldest first (``seq`` order),
        so the last item is the newest active record for that document. This is
        an exact lookup, not a ranked recall: a caller that stores structured
        values under one ``sourceUri`` can resolve the current version without
        similarity scoring.
        """
        uri = _clean_id(source_uri)
        if not uri:
            raise CortexError("source_uri must be non-empty", code="invalid_request")
        params: Dict[str, Any] = {
            "scope": self._scope(scope_id),
            "sourceUri": uri,
            "limit": max(1, int(limit)),
        }
        return self._request("GET", f"/v1/evidence/by-source{_query_string(params)}")

    def graph_core(
        self,
        *,
        scope_id: Optional[str] = None,
        limit: Optional[int] = None,
        connected_only: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """``GET /v1/graph/core`` — highest-degree connected entities + real edges."""
        params: Dict[str, Any] = {"scope": self._scope(scope_id)}
        if limit is not None:
            params["limit"] = max(0, int(limit))
        if connected_only is not None:
            params["connectedOnly"] = "true" if connected_only else "false"
        return self._request("GET", f"/v1/graph/core{_query_string(params)}")

    # -- tiers ---------------------------------------------------------------

    def enrich(
        self,
        *,
        scope_id: Optional[str] = None,
        concurrency: Optional[int] = None,
        source_uri: Optional[str] = None,
        source_uris: Optional[Sequence[str]] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/enrich`` — start (or re-attach to) LLM graph enrichment.

        Pass ``source_uri`` for one document or ``source_uris`` for a bounded
        batch; omit both to enrich the whole scope. The call returns the job id
        immediately — poll :meth:`enrich_status` for progress.
        """
        if _clean_id(source_uri) and source_uris:
            raise CortexError(
                "pass source_uri or source_uris, not both", code="invalid_request"
            )
        body: Dict[str, Any] = {"scope": self._scope(scope_id)}
        if concurrency is not None:
            body["concurrency"] = max(1, int(concurrency))
        if _clean_id(source_uri):
            body["sourceUri"] = _clean_id(source_uri)
        if source_uris:
            body["sourceUris"] = [_clean_id(item) for item in source_uris if _clean_id(item)]
        return self._request("POST", "/v1/enrich", body)

    def enrich_status(
        self,
        *,
        job_id: Optional[str] = None,
        scope_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """``GET /v1/enrich/status`` — job state plus artifact counts."""
        params: Dict[str, Any] = {}
        if _clean_id(job_id):
            params["jobId"] = _clean_id(job_id)
        if scope_id is not None or not _clean_id(job_id):
            params["scope"] = self._scope(scope_id)
        return self._request("GET", f"/v1/enrich/status{_query_string(params)}")

    # -- transport -----------------------------------------------------------

    def _scope(self, scope_id: Optional[str]) -> str:
        return _clean_id(scope_id) or self.scope_id

    def _request(
        self,
        method: str,
        path: str,
        body: Optional[Mapping[str, Any]] = None,
    ) -> Dict[str, Any]:
        url = f"{self.base_url}{path}"
        headers = {
            "Accept": "application/json",
            "User-Agent": f"cortex-python/{SDK_VERSION}",
        }
        data: Optional[bytes] = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            try:
                data = json.dumps(dict(body), ensure_ascii=False).encode("utf-8")
            except (TypeError, ValueError) as exc:
                raise CortexError(
                    f"request body for {method} {path} is not JSON-serializable: {exc}",
                    code="invalid_request",
                ) from exc
        if self.api_key:
            headers["X-API-Key"] = self.api_key
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with self._opener.open(request, timeout=self.timeout_s) as response:
                raw = response.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = exc.read().decode("utf-8", errors="replace")[:2000]
            except Exception:  # pragma: no cover - defensive
                detail = ""
            code, message = _structured_error(detail)
            raise CortexError(
                f"cortex HTTP {exc.code} on {method} {path}: "
                f"{message or detail or exc.reason}",
                status=int(exc.code),
                code=code or "http_error",
                detail=detail[:400],
            ) from exc
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise CortexError(
                f"cortex unreachable at {self.base_url} ({method} {path}): {exc}",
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


def _query_string(params: Mapping[str, Any]) -> str:
    """Encode query params, dropping ``None``/empty values."""
    pairs = []  # list[tuple[str, str]]
    for key, value in params.items():
        if value is None or value == "":
            continue
        pairs.append((key, str(value)))
    if not pairs:
        return ""
    return "?" + urllib.parse.urlencode(pairs)
