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

Scopes (``cortex/multi-scope@1``):

* **Writes stay strictly single-scope.** ``record``, ``assert_belief``,
  ``forget``, ``forget_by_source``, ``forget_abort``, ``archive``,
  ``unarchive``, ``evidence_by_source``, ``enrich``, ``enrich_abort`` and
  ``enrich_status`` target exactly one concrete scope. Omitting the scope falls
  back to the client's pinned scope, then to ``scope:private``; ``"*"`` and
  scope arrays raise :class:`CortexScopeError` (a ``ValueError``) before a
  request is sent.
* **Reads support one scope, a subset, or the full authorized scope.** A client
  constructed without a pinned ``scope`` (the default) omits the scope
  restriction so the server searches every scope the API key may read — exactly
  like passing ``"*"``. ``CortexClient(scope="scope:team")`` pins the default
  read scope, and an explicit ``scope`` / ``scope_ids`` argument always wins.
* Passing both a concrete ``scope`` and ``scope_ids``, or an empty
  ``scope_ids=[]``, raises :class:`CortexScopeError`.

Day-to-day maintenance of a large instance is first-class on the same client:
``recall`` narrows by source prefix (``sourcePrefix``, ``includeSourcePrefixes``,
``excludeSourcePrefixes``), ``forget_by_source`` retracts a whole source prefix
synchronously or as a background job (``async_mode=True`` → HTTP 202),
``forget_status`` / ``forget_abort`` supervise that job, ``archive`` /
``unarchive`` move evidence out of (and back into) the active set,
``enrich(dry_run=True)`` previews a run before paying for it, and ``stats``
reports the same scope projection as every other read.

Example::

    from cortex_memory import CortexClient

    client = CortexClient()                       # http://127.0.0.1:8787
    ev = client.record("Deploys happen on Fridays.")      # scope:private
    client.assert_belief("deploy.day", "Deploys happen on Fridays.",
                         derived_from=[ev["evidenceId"]],
                         quotes=["Deploys happen on Fridays."])
    print(client.recall("deploy cadence")["fencedContext"])   # all authorized scopes
    print(client.recall("deploy cadence", scope_ids=["scope:repo-a", "scope:repo-b"]))

    team = CortexClient(scope="scope:team-platform")      # pinned default read scope
    print(team.list_documents()["total"])                 # reads scope:team-platform
"""

from __future__ import annotations

import json
import math
import re
import urllib.error
import urllib.parse
import urllib.request
from datetime import date, datetime, timezone
from typing import Any, Dict, Mapping, Optional, Sequence, Union

from .restrictions import (
    RECALL_RESTRICTION_FIELDS,
    RECALL_RESTRICTION_RECEIPT_SCHEMA,
    UNSET,
    decode_recall_restrictions,
    recall_restriction_receipt,
    recall_restriction_receipt_matches,
    requested_recall_restriction_fields,
)

__all__ = [
    "ALL_SCOPES_WILDCARD",
    "AuthStrippingRedirectHandler",
    "CortexClient",
    "CortexError",
    "CortexScopeError",
    "DEFAULT_BASE_URL",
    "DEFAULT_PRIVATE_SCOPE_ID",
    "DEFAULT_SCOPE_ID",
    "DEFAULT_TIMEOUT_S",
    "MAX_REASON_LENGTH",
    "MIN_REASON_LENGTH",
    "RECALL_RESTRICTION_FIELDS",
    "RECALL_RESTRICTION_RECEIPT_SCHEMA",
    "SDK_VERSION",
    "format_evidence_locator",
    "normalize_recall_item",
    "recall_restriction_receipt",
    "recall_restriction_receipt_matches",
    "requested_recall_restriction_fields",
    "validate_forget_reason",
]

#: Bumped in lockstep with the daemon it was cut against.
SDK_VERSION = "2.3.7"

DEFAULT_BASE_URL = "http://127.0.0.1:8787"
DEFAULT_SCOPE_ID = "scope:private"

#: The single scope a write falls back to when nothing else names one.
DEFAULT_PRIVATE_SCOPE_ID = DEFAULT_SCOPE_ID

#: Read wildcard: every scope the caller is authorized to read.
ALL_SCOPES_WILDCARD = "*"

#: Wave 52 opt-in applicability resolution schema (`cortex/resolution@1`).
RESOLUTION_SCHEMA = "cortex/resolution@1"
RESOLUTION_STATES = ("supported", "partial", "contested", "unknown")
RESOLUTION_REASONS = (
    "authorized_grant",
    "applicable_default",
    "missing_support",
    "ambiguous_subject",
    "incomplete_coverage",
    "conflict",
    "budget",
)

#: Wave 94 client-owned cited answer schema (`cortex/answer@1`).
ANSWER_SCHEMA = "cortex/answer@1"
ANSWER_OUTCOMES = ("supported", "partial", "clarify", "contested", "unknown")
ANSWER_STOP_REASONS = (
    "covered",
    "repeated_support",
    "missing_authority",
    "contested",
    "no_gain",
    "deadline",
    "cancelled",
    "budget_exhausted",
    "unsupported_capability",
    "invalid_generation",
)
ANSWER_MAX_RECALL_CALLS = 3
ANSWER_MAX_COMPOSITION_CALLS = 1

#: Wave 54 continuity lifecycle schema (`cortex/continuity@1`).
CONTINUITY_SCHEMA = "cortex/continuity@1"
CONTINUITY_EVENT_TYPES = (
    "checkpoint.append",
    "handoff.resume",
    "ack.advance",
    "feedback.record",
)
CONTINUITY_FEEDBACK_KINDS = ("used", "known", "irrelevant", "outdated")
CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS = 32
CONTINUITY_MAX_REVALIDATION_CHECKPOINTS = 64
CONTINUITY_CURSOR_MAX_AGE_MS = 5 * 60_000
CONTINUITY_MAX_CAPTURE_BYTES = 4096
CONTINUITY_MAX_CAPTURE_TTL_MS = 60 * 60_000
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
CONTINUITY_RETRYABLE_CODES = frozenset(
    {"continuity.interrupted", "continuity.not_delivered"}
)
CONTINUITY_ROUTES = {
    "capabilities": ("GET", "/v1/continuity/capabilities"),
    "append": ("POST", "/v1/continuity/append"),
    "resume": ("POST", "/v1/continuity/resume"),
    "acknowledge": ("POST", "/v1/continuity/acknowledge"),
    "feedback": ("POST", "/v1/continuity/feedback"),
    "deleteCapture": ("POST", "/v1/continuity/delete-capture"),
}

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


class CortexScopeError(CortexError, ValueError):
    """A scope selection rejected locally, before any request is sent.

    Subclasses :class:`CortexError` (so ``code``/``status`` handling and
    ``except CortexError`` keep working) *and* :class:`ValueError`, because an
    invalid scope argument is a programming error the caller can branch on. The
    code is ``invalid_request`` — the same code the daemon would return.
    """

    def __init__(self, message: str, *, code: str = "invalid_request", detail: str = "") -> None:
        super().__init__(message, code=code, status=None, detail=detail)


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


def _clock_epoch_ms(value: Any) -> Optional[int]:
    """Best-effort epoch-ms conversion for request/response clock binding."""
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        if isinstance(value, float) and (not math.isfinite(value) or not value.is_integer()):
            return None
        return int(value)
    if isinstance(value, datetime):
        stamp = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return int(round(stamp.timestamp() * 1000))
    if isinstance(value, date):
        return int(
            round(
                datetime(value.year, value.month, value.day, tzinfo=timezone.utc).timestamp()
                * 1000
            )
        )
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        if re.fullmatch(r"-?\d+", text):
            return int(text)
        try:
            parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return int(round(parsed.timestamp() * 1000))
    return None


def _clean_id(value: Any) -> str:
    return str(value or "").strip()


def _source_prefix(value: Any, field: str = "source_prefix") -> Optional[str]:
    """Normalize one optional source-prefix filter, or ``None`` when omitted.

    A prefix is a single string (``"upload://notes/"``); a sequence is a caller
    error, because a plural prefix selection belongs in
    ``include_source_prefixes`` / ``exclude_source_prefixes``.
    """
    if value is None:
        return None
    if isinstance(value, (bytes, bytearray, list, tuple, set, frozenset, Mapping)):
        raise CortexError(f"{field} must be a single string", code="invalid_request")
    text = str(value).strip()
    return text or None


def _source_prefix_list(value: Any, field: str) -> Optional[list]:
    """Normalize an optional prefix list, dropping blanks and duplicates.

    Accepts one string or a sequence of strings; returns ``None`` when nothing
    concrete remains so the request body stays identical to an older client's.
    Values are never split on commas — a prefix may legitimately contain one
    (``"upload://report, final.md"``).
    """
    if value is None:
        return None
    if isinstance(value, (bytes, bytearray)):
        raise CortexError(f"{field} must be a string or a sequence of strings", code="invalid_request")
    if isinstance(value, str):
        entries: Any = [value]
    elif isinstance(value, Sequence):
        entries = value
    else:
        raise CortexError(f"{field} must be a string or a sequence of strings", code="invalid_request")
    ordered: list = []
    seen = set()
    for entry in entries:
        if not isinstance(entry, str):
            raise CortexError(f"{field} entries must be strings", code="invalid_request")
        text = entry.strip()
        if text and text not in seen:
            seen.add(text)
            ordered.append(text)
    return ordered or None


def _write_source_prefix(value: Any, field: str = "source_prefix") -> str:
    """Return the concrete prefix a mutation targets, or raise locally.

    An empty prefix is a missing target and a bare ``"*"`` is a wildcard that
    would match every document: both are rejected before a request is sent, so
    a write never fans out beyond the prefix the caller actually named.
    """
    text = _source_prefix(value, field)
    if not text:
        raise CortexError(f"{field} is required", code="invalid_request")
    if text == ALL_SCOPES_WILDCARD:
        raise CortexError(
            f'{field} "*" is a wildcard; pass a concrete prefix for a write',
            code="invalid_request",
        )
    return text


def _dict(value: Any) -> Dict[str, Any]:
    return dict(value) if isinstance(value, Mapping) else {}


# ---------------------------------------------------------------------------
# Wave 52 resolution capability / wire helpers
# ---------------------------------------------------------------------------

_ABLATION_KEYS = {
    "source_reservation": "sourceReservation",
    "additional_candidates": "additionalCandidates",
    "reference_followup": "referenceFollowup",
    "exact_lookup": "exactLookup",
    "focused_search": "focusedSearch",
    "global_packing": "globalPacking",
    "conflict_support": "conflictSupport",
    "deadline_at": "deadlineAt",
    "project_id": "projectId",
    "ambiguous_subject": "ambiguousSubject",
    "allowed_evidence_ids": "allowedEvidenceIds",
}


def resolution_capability(supported: bool = True) -> Dict[str, Any]:
    """Return the exact ``cortex/resolution@1`` capability metadata shape."""
    return {"schema": RESOLUTION_SCHEMA, "supported": bool(supported)}


def resolution_unsupported(supported_schemas: Optional[Sequence[str]] = None) -> Dict[str, Any]:
    """Typed old-daemon outcome; a missing extension is never a verified answer."""
    return {
        "schema": RESOLUTION_SCHEMA,
        "status": "unsupported",
        "feature": "resolution",
        "supportedSchemas": [str(entry) for entry in (supported_schemas or [])],
        "instruction": False,
    }


def resolution_capability_from_health(health: Any) -> Dict[str, Any]:
    """Extract ``capabilities.resolution`` from a ``/health`` payload."""
    capabilities = health.get("capabilities") if isinstance(health, Mapping) else None
    marker = capabilities.get("resolution") if isinstance(capabilities, Mapping) else None
    if isinstance(marker, Mapping):
        schema = marker.get("schema")
        resolved_schema = schema if isinstance(schema, str) and schema else RESOLUTION_SCHEMA
        return {
            "schema": resolved_schema,
            "supported": marker.get("supported") is True and resolved_schema == RESOLUTION_SCHEMA,
        }
    if marker is True:
        return {"schema": RESOLUTION_SCHEMA, "supported": True}
    if marker is False:
        return {"schema": RESOLUTION_SCHEMA, "supported": False}
    return {"schema": RESOLUTION_SCHEMA, "supported": False}


def _normalize_resolution(value: Any) -> Dict[str, Any]:
    if not isinstance(value, Mapping):
        raise CortexError("resolution must be a mapping", code="invalid_request")
    out: Dict[str, Any] = {}
    for key, item in value.items():
        out[_ABLATION_KEYS.get(key, key)] = item
    if isinstance(out.get("options"), Mapping):
        options: Dict[str, Any] = {}
        for key, item in out["options"].items():
            options[_ABLATION_KEYS.get(key, key)] = item
        if isinstance(options.get("ablation"), Mapping):
            options["ablation"] = {
                _ABLATION_KEYS.get(key, key): item
                for key, item in options["ablation"].items()
            }
        out["options"] = options
    if isinstance(out.get("ablation"), Mapping):
        out["ablation"] = {
            _ABLATION_KEYS.get(key, key): item for key, item in out["ablation"].items()
        }
    return out


def _nonempty(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _resolution_clock_valid(value: Any) -> bool:
    """A resolution clock is a safe integer (JSON 1.0 allowed, bool/fraction not)."""
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return abs(value) <= _ANSWER_MAX_SAFE_INTEGER
    if isinstance(value, float):
        return (
            math.isfinite(value)
            and value.is_integer()
            and abs(int(value)) <= _ANSWER_MAX_SAFE_INTEGER
        )
    return False


def _looks_like_resolution_context(value: Any) -> bool:
    return (
        isinstance(value, Mapping)
        and "items" not in value
        and "status" not in value
        and any(
            key in value
            for key in ("request", "strictMinimization", "strict_minimization")
        )
    )


def validate_resolution(
    resolution: Any,
    response: Optional[Mapping[str, Any]] = None,
    context: Optional[Mapping[str, Any]] = None,
    *,
    strict_minimization: Optional[bool] = None,
) -> "list[str]":
    """Runtime structural/state validation for ``cortex/resolution@1``.

    Mirrors the core state constraints (all four states, finite missing fields,
    approval receipt on authorized grants, ordinary status compatibility) and
    the transport context (pinned request clocks, requested scope visibility
    and optional strict quote minimization) without third-party dependencies.
    """
    issues: "list[str]" = []
    if not isinstance(resolution, Mapping):
        return ["extension_missing"]
    if context is None and _looks_like_resolution_context(response):
        context = response
        response = None
    ctx: Mapping[str, Any] = context if isinstance(context, Mapping) else {}
    if response is None and isinstance(ctx.get("response"), Mapping):
        response = ctx.get("response")
    request_ctx = ctx.get("request") if isinstance(ctx.get("request"), Mapping) else {}
    strict = (
        ctx.get("strictMinimization") is True
        or ctx.get("strict_minimization") is True
    )
    if strict_minimization is not None:
        strict = bool(strict_minimization)
    if resolution.get("schema") != RESOLUTION_SCHEMA:
        issues.append("schema_invalid")
    state = resolution.get("state")
    reason = resolution.get("reason")
    if state not in RESOLUTION_STATES:
        issues.append("state_invalid")
    if reason not in RESOLUTION_REASONS:
        issues.append("reason_inconsistent")
    allowed_reasons = {
        "supported": ("authorized_grant", "applicable_default"),
        "partial": ("missing_support", "ambiguous_subject", "incomplete_coverage", "budget"),
        "contested": ("conflict",),
        "unknown": ("missing_support", "incomplete_coverage", "budget"),
    }
    if state in allowed_reasons and reason not in allowed_reasons[state]:
        issues.append("reason_inconsistent")
    if resolution.get("instruction") is not False:
        issues.append("instruction_not_false")
    if not _resolution_clock_valid(resolution.get("asOfValid")) or not _resolution_clock_valid(
        resolution.get("asOfRecorded")
    ):
        issues.append("clock_pinned")
    for clock in ("asOfValid", "asOfRecorded"):
        if clock not in request_ctx:
            continue
        requested_clock = request_ctx.get(clock)
        resolved_clock = resolution.get(clock)
        same_clock = (
            not isinstance(requested_clock, bool)
            and not isinstance(resolved_clock, bool)
            and requested_clock == resolved_clock
        )
        if not same_clock and "clock_pinned" not in issues:
            issues.append("clock_pinned")
    if not _nonempty(resolution.get("policyRevision")):
        issues.append("policy_revision_required")
    coverage = resolution.get("coverage")
    if coverage is not None:
        if not isinstance(coverage, Mapping) or coverage.get("method") not in (
            "register",
            "snapshot",
        ):
            issues.append("coverage_invalid")
        elif not _nonempty(coverage.get("revision")):
            issues.append("coverage_revision_missing")
    basis = resolution.get("basis")
    alternatives = resolution.get("alternatives")
    missing = resolution.get("missing")
    basis_list = basis if isinstance(basis, list) else []
    alt_list = alternatives if isinstance(alternatives, list) else []
    missing_list = missing if isinstance(missing, list) else []
    if not isinstance(basis, list) or not isinstance(alternatives, list) or not isinstance(missing, list):
        issues.append("missing_inconsistent")
    for ref in [*basis_list, *alt_list]:
        if not isinstance(ref, Mapping) or not all(
            _nonempty(ref.get(field)) for field in ("scopeId", "evidenceId", "contentHash", "quote")
        ):
            issues.append("citation_incomplete")
    conclusion = resolution.get("conclusion")
    if state == "supported":
        if not isinstance(conclusion, Mapping) or not _nonempty(conclusion.get("value")):
            issues.append("conclusion_required")
        if not basis_list:
            issues.append("basis_required")
        if coverage is None:
            issues.append("coverage_required")
        if alt_list:
            issues.append("alternatives_forbidden")
        if missing_list:
            issues.append("missing_inconsistent")
        if reason == "authorized_grant" and not any(
            isinstance(ref, Mapping) and _nonempty(ref.get("approvalAuditHash"))
            for ref in basis_list
        ):
            issues.append("approval_required")
    elif state == "partial":
        if conclusion is not None:
            issues.append("conclusion_forbidden")
        if not missing_list:
            issues.append("missing_required")
    elif state == "contested":
        if conclusion is not None:
            issues.append("conclusion_forbidden")
        if len(alt_list) < 2:
            issues.append("alternatives_required")
        if missing_list:
            issues.append("missing_inconsistent")
    elif state == "unknown":
        if conclusion is not None:
            issues.append("conclusion_forbidden")
        if basis_list or alt_list:
            issues.append("answer_material_forbidden")
    seen_spans = set()
    items = response.get("items") if isinstance(response, Mapping) else None
    items_list = items if isinstance(items, list) else []

    def scope_visible(scope_id: Any) -> bool:
        if not request_ctx:
            return True
        req_scope = request_ctx.get("scopeId")
        if req_scope is not None and req_scope != ALL_SCOPES_WILDCARD:
            return scope_id == req_scope
        req_scopes = request_ctx.get("scopeIds")
        if isinstance(req_scopes, (list, tuple)):
            return scope_id in req_scopes
        return True

    for ref in [*basis_list, *alt_list]:
        if not isinstance(ref, Mapping):
            continue
        span = (ref.get("scopeId"), ref.get("evidenceId"), ref.get("quote"))
        if span in seen_spans:
            issues.append("citation_duplicate")
        seen_spans.add(span)
        if not all(
            _nonempty(ref.get(field)) for field in ("scopeId", "evidenceId", "contentHash", "quote")
        ):
            continue
        if not scope_visible(ref.get("scopeId")):
            issues.append("citation_scope_not_permitted")
            continue
        if isinstance(response, Mapping):
            quote = ref.get("quote")
            matching = [
                item
                for item in items_list
                if isinstance(item, Mapping)
                and item.get("scopeId") == ref.get("scopeId")
                and (
                    item.get("id") == ref.get("evidenceId")
                    or item.get("contentHash") == ref.get("contentHash")
                )
            ]
            hash_matches = [
                item for item in matching if item.get("contentHash") == ref.get("contentHash")
            ]
            if not hash_matches:
                issues.append("quote_not_in_returned_excerpt")
            else:
                content = str(hash_matches[0].get("content") or "")
                if not isinstance(quote, str) or quote not in content:
                    issues.append("citation_quote_not_verbatim")
                elif strict and len(quote) >= len(content):
                    issues.append("citation_not_minimized")
    if isinstance(response, Mapping):
        status = response.get("status")
        item_count = len(items_list)
        if state in ("supported", "contested"):
            if status != "ok":
                issues.append("status_inconsistent")
        elif state == "partial":
            if item_count > 0:
                if status != "ok":
                    issues.append("status_inconsistent")
            else:
                if status != "nothing_known":
                    issues.append("status_inconsistent")
                if not _nonempty(response.get("abstentionReason")):
                    issues.append("abstention_reason_missing")
        elif state == "unknown":
            if status != "nothing_known":
                issues.append("status_inconsistent")
            if item_count != 0:
                issues.append("items_not_empty")
            if not _nonempty(response.get("abstentionReason")):
                issues.append("abstention_reason_missing")
    return issues


_ANSWER_WORDS = "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve"
_ANSWER_COUNT = rf"(?:\d+|{_ANSWER_WORDS})"
_ANSWER_EXACT_TOTAL_PATTERNS = (
    re.compile(rf"\bexactly\s+{_ANSWER_COUNT}\b", re.IGNORECASE),
    re.compile(
        rf"\btotal\s*(?:is|of|:|=)?\s*{_ANSWER_COUNT}\b|\b{_ANSWER_COUNT}\s+(?:in\s+)?total\b",
        re.IGNORECASE,
    ),
    re.compile(
        rf"\bonly\s+{_ANSWER_COUNT}\b|\bthere\s+(?:is|are)\s+(?:exactly\s+)?{_ANSWER_COUNT}\b",
        re.IGNORECASE,
    ),
    re.compile(
        rf"\b(?:all|count\s+of)\s+{_ANSWER_COUNT}\b",
        re.IGNORECASE,
    ),
)


def _answer_nonempty(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


_ANSWER_MAX_SAFE_INTEGER = 2**53 - 1


def _answer_nonneg_int(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return 0 <= value <= _ANSWER_MAX_SAFE_INTEGER
    if isinstance(value, float):
        return (
            math.isfinite(value)
            and value.is_integer()
            and 0 <= value <= _ANSWER_MAX_SAFE_INTEGER
        )
    return False


def _answer_number(value: Any) -> bool:
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        if -_ANSWER_MAX_SAFE_INTEGER <= value <= _ANSWER_MAX_SAFE_INTEGER:
            return True
        try:
            return math.isfinite(float(value))
        except OverflowError:
            return False
    if isinstance(value, float):
        return math.isfinite(value)
    return False


def _validate_answer_source(value: Any, index: int, errors: "list[str]") -> Optional[str]:
    if not isinstance(value, Mapping):
        errors.append(f"source_{index}_not_object")
        return None
    ref = value.get("ref")
    resolved_ref = ref if _answer_nonempty(ref) else None
    if resolved_ref is None:
        errors.append(f"source_{index}_ref_invalid")
    for field in ("scopeId", "evidenceId", "revision", "quote"):
        if not _answer_nonempty(value.get(field)):
            errors.append(f"source_{index}_{field}_invalid")
    quote = value.get("quote") if _answer_nonempty(value.get("quote")) else None
    locator = value.get("locator")
    if not isinstance(locator, Mapping):
        errors.append(f"source_{index}_locator_invalid")
    else:
        if locator.get("unit") != "utf8_byte":
            errors.append(f"source_{index}_locator_unit_invalid")
        start = locator.get("start")
        end = locator.get("end")
        if not _answer_nonneg_int(start) or not _answer_nonneg_int(end) or end <= start:
            errors.append(f"source_{index}_locator_bounds_invalid")
        elif quote is not None and end - start != len(quote.encode("utf-8")):
            errors.append(f"source_{index}_locator_length_mismatch")
    for clock in ("validAt", "recordedAt"):
        if clock in value:
            stamp = value.get(clock)
            if not _answer_number(stamp) or stamp < 0:
                errors.append(f"source_{index}_{clock}_invalid")
    return str(resolved_ref) if resolved_ref is not None else None


def _validate_answer_claim(
    value: Any,
    label: str,
    source_refs: "set[str]",
    used_refs: "set[str]",
    errors: "list[str]",
) -> Optional[str]:
    if not isinstance(value, Mapping):
        errors.append(f"{label}_not_object")
        return None
    text = value.get("text")
    resolved_text = text if _answer_nonempty(text) else None
    if resolved_text is None:
        errors.append(f"{label}_text_invalid")
    support = value.get("support")
    if not isinstance(support, list) or len(support) == 0:
        errors.append(f"{label}_support_invalid")
    else:
        seen: "set[str]" = set()
        for entry in support:
            if not _answer_nonempty(entry):
                errors.append(f"{label}_support_invalid")
            elif entry not in source_refs:
                errors.append(f"{label}_support_unknown_ref")
            elif entry in seen:
                errors.append(f"{label}_support_duplicate_ref")
            else:
                seen.add(entry)
                used_refs.add(entry)
    return str(resolved_text) if resolved_text is not None else None


def _call_answer_recall(recall: Any, query: str, opts: Dict[str, Any]) -> Any:
    try:
        return recall(query, opts)
    except TypeError:
        return recall(query)


def validate_cortex_answer(answer: Any) -> Dict[str, Any]:
    """Runtime structural validation mirroring TS ``validateCortexAnswer``.

    Returns ``{"ok": bool, "errors": [...]}`` with stable error codes:
    instruction:false, exact source-ref linkage, half-open utf8_byte locator
    byte lengths, no exact total on an incomplete register, clarification for
    clarify, and >=2 cited alternatives for contested answers.
    """
    if not isinstance(answer, Mapping):
        return {"ok": False, "errors": ["answer_not_object"]}
    errors: "list[str]" = []
    if answer.get("schema") != ANSWER_SCHEMA:
        errors.append("schema_invalid")
    if answer.get("instruction") is not False:
        errors.append("instruction_must_be_false")
    outcome = answer.get("outcome")
    if not isinstance(outcome, str) or outcome not in ANSWER_OUTCOMES:
        errors.append("outcome_invalid")
    stop = answer.get("stop")
    if not isinstance(stop, str) or stop not in ANSWER_STOP_REASONS:
        errors.append("stop_invalid")
    source_refs: "set[str]" = set()
    sources = answer.get("sources")
    source_count = 0
    if not isinstance(sources, list):
        errors.append("sources_not_array")
    else:
        source_count = len(sources)
        for index, entry in enumerate(sources):
            ref = _validate_answer_source(entry, index, errors)
            if ref is None:
                continue
            if ref in source_refs:
                errors.append(f"source_ref_duplicate:{ref}")
            source_refs.add(ref)
    used_refs: "set[str]" = set()
    claim_texts: "list[str]" = []
    claim_count = 0
    claims = answer.get("claims")
    if not isinstance(claims, list):
        errors.append("claims_not_array")
    else:
        claim_count = len(claims)
        for index, entry in enumerate(claims):
            text = _validate_answer_claim(
                entry, f"claim_{index}", source_refs, used_refs, errors
            )
            if text is not None:
                claim_texts.append(text)
    alternative_count = 0
    alternative_texts: "set[str]" = set()
    alternative_support_refs: "set[str]" = set()
    if "alternatives" in answer:
        alternatives = answer.get("alternatives")
        if not isinstance(alternatives, list):
            errors.append("alternatives_not_array")
        else:
            alternative_count = len(alternatives)
            for index, entry in enumerate(alternatives):
                text = _validate_answer_claim(
                    entry, f"alternative_{index}", source_refs, used_refs, errors
                )
                if text is not None:
                    claim_texts.append(text)
                    alternative_texts.add(" ".join(text.split()).lower())
                if isinstance(entry, Mapping) and isinstance(entry.get("support"), list):
                    for ref in entry.get("support"):
                        if isinstance(ref, str) and ref:
                            alternative_support_refs.add(ref)
    for ref in source_refs:
        if ref not in used_refs:
            errors.append(f"source_ref_unreferenced:{ref}")
    missing = answer.get("missing")
    missing_count = 0
    if not isinstance(missing, list):
        errors.append("missing_not_array")
    else:
        missing_count = len(missing)
        if any(not _answer_nonempty(entry) for entry in missing):
            errors.append("missing_entry_invalid")
    if outcome == "supported" and missing_count > 0:
        errors.append("supported_missing_not_empty")
    if outcome == "supported" and claim_count == 0:
        errors.append("supported_requires_claim")
    if outcome == "supported" and source_count == 0:
        errors.append("supported_requires_source")
    if outcome == "partial" and missing_count == 0:
        errors.append("partial_missing_required")
    if outcome == "contested" and alternative_count < 2:
        errors.append("contested_requires_two_alternatives")
    if outcome == "contested" and alternative_count >= 2 and len(alternative_texts) < 2:
        errors.append("contested_alternatives_not_distinct")
    if (
        outcome == "contested"
        and alternative_count >= 2
        and len(alternative_support_refs) < 2
    ):
        errors.append("contested_alternatives_need_distinct_support")
    if outcome != "contested" and alternative_count > 0:
        errors.append("alternatives_not_allowed")
    if missing_count > 0 and any(
        pattern.search(text)
        for text in claim_texts
        for pattern in _ANSWER_EXACT_TOTAL_PATTERNS
    ):
        errors.append("exact_total_on_incomplete_register")
    if "clarification" in answer:
        clarification = answer.get("clarification")
        if not _answer_nonempty(clarification):
            errors.append("clarification_invalid")
    elif outcome == "clarify":
        errors.append("clarify_requires_question")
    calls = answer.get("calls")
    if not isinstance(calls, Mapping):
        errors.append("calls_invalid")
    else:
        recall = calls.get("recall")
        composition = calls.get("composition")
        if not _answer_nonneg_int(recall) or recall > ANSWER_MAX_RECALL_CALLS:
            errors.append("calls_recall_invalid")
        if (
            not _answer_nonneg_int(composition)
            or composition > ANSWER_MAX_COMPOSITION_CALLS
        ):
            errors.append("calls_composition_invalid")
    return {"ok": not errors, "errors": errors}


def validate_answer(answer: Any) -> Dict[str, Any]:
    """Alias for :func:`validate_cortex_answer`."""
    return validate_cortex_answer(answer)


# ---------------------------------------------------------------------------
# Wave 54 continuity lifecycle helpers (cortex/continuity@1)
# ---------------------------------------------------------------------------


def continuity_unsupported(
    reason: str = "older_daemon",
    *,
    received_schema: Optional[str] = None,
) -> Dict[str, Any]:
    """Typed unsupported outcome; a missing extension is never ``ok``."""
    if reason not in {"older_daemon", "schema_mismatch", "missing_capability"}:
        reason = "older_daemon"
    outcome: Dict[str, Any] = {
        "status": "unsupported",
        "reason": reason,
        "supportedSchema": CONTINUITY_SCHEMA,
    }
    if isinstance(received_schema, str):
        outcome["receivedSchema"] = received_schema
    return outcome


def continuity_capabilities_v1(capture: bool = True) -> Dict[str, Any]:
    """Advertised capabilities for a continuity-v1 daemon."""
    return {
        "schema": CONTINUITY_SCHEMA,
        "events": list(CONTINUITY_EVENT_TYPES),
        "capture": bool(capture),
        "maxRevalidationCheckpoints": CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS,
    }


def negotiate_continuity_capabilities(payload: Any) -> Dict[str, Any]:
    """Python twin of ``negotiateContinuityCapabilities`` (typed unsupported)."""
    if not isinstance(payload, Mapping):
        return continuity_unsupported("older_daemon")
    schema = payload.get("schema")
    if not isinstance(schema, str):
        return continuity_unsupported("older_daemon")
    if schema != CONTINUITY_SCHEMA:
        return continuity_unsupported("schema_mismatch", received_schema=schema)
    events = payload.get("events")
    if (
        not isinstance(events, list)
        or any(not isinstance(event, str) for event in events)
        or any(required not in events for required in CONTINUITY_EVENT_TYPES)
    ):
        return continuity_unsupported("missing_capability", received_schema=schema)
    capture = payload.get("capture")
    if not isinstance(capture, bool):
        return continuity_unsupported("missing_capability", received_schema=schema)
    max_checkpoints = payload.get("maxRevalidationCheckpoints")
    if (
        isinstance(max_checkpoints, bool)
        or not isinstance(max_checkpoints, int)
        or max_checkpoints < 1
        or max_checkpoints > CONTINUITY_MAX_REVALIDATION_CHECKPOINTS
    ):
        return continuity_unsupported("missing_capability", received_schema=schema)
    return {
        "status": "ok",
        "capabilities": {
            "schema": CONTINUITY_SCHEMA,
            "events": list(CONTINUITY_EVENT_TYPES),
            "capture": capture,
            "maxRevalidationCheckpoints": max_checkpoints,
        },
    }


def _normalize_continuity_unsupported(raw: Mapping[str, Any]) -> Dict[str, Any]:
    return continuity_unsupported(
        str(raw.get("reason") or "older_daemon"),
        received_schema=(
            raw.get("receivedSchema")
            if isinstance(raw.get("receivedSchema"), str)
            else raw.get("schema")
            if isinstance(raw.get("schema"), str) and raw.get("schema") != CONTINUITY_SCHEMA
            else None
        ),
    )


def _normalize_continuity_capabilities_response(raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, Mapping):
        return negotiate_continuity_capabilities(raw)
    status = raw.get("status")
    if status == "unsupported":
        return _normalize_continuity_unsupported(raw)
    if status == "ok":
        capabilities = raw.get("capabilities")
        if isinstance(capabilities, Mapping):
            return negotiate_continuity_capabilities(capabilities)
        payload = {
            key: value
            for key, value in raw.items()
            if key not in {"status", "success"}
        }
        return negotiate_continuity_capabilities(payload)
    capabilities = raw.get("capabilities")
    if isinstance(capabilities, Mapping):
        return negotiate_continuity_capabilities(capabilities)
    return negotiate_continuity_capabilities(raw)


def _continuity_rejected(
    code: str,
    message: str,
    retryable: Optional[bool] = None,
    details: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    resolved_code = code if code in CONTINUITY_ERROR_CODES else "continuity.invalid_request"
    outcome: Dict[str, Any] = {
        "status": "rejected",
        "code": resolved_code,
        "message": message or resolved_code,
        "retryable": (
            bool(retryable)
            if isinstance(retryable, bool)
            else resolved_code in CONTINUITY_RETRYABLE_CODES
        ),
    }
    if isinstance(details, Mapping):
        outcome["details"] = dict(details)
    return outcome


def _normalize_continuity_outcome(method: str, raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, Mapping):
        if raw is None:
            return continuity_unsupported("older_daemon")
        return {"status": "ok", "result": raw}
    status = raw.get("status")
    if status == "unsupported":
        return _normalize_continuity_unsupported(raw)
    if status == "rejected":
        code = raw.get("code")
        if not isinstance(code, str) or not code:
            code = "continuity.invalid_request"
        message = raw.get("message")
        if not isinstance(message, str) or not message:
            message = raw.get("error")
        if not isinstance(message, str) or not message:
            message = f"{method} request rejected"
        retryable = raw.get("retryable")
        details = raw.get("details") if isinstance(raw.get("details"), Mapping) else None
        return _continuity_rejected(
            code,
            message,
            retryable if isinstance(retryable, bool) else None,
            details,
        )
    if status == "ok":
        if "result" in raw:
            return {"status": "ok", "result": raw.get("result")}
        payload = {
            key: value
            for key, value in raw.items()
            if key not in {"status", "success"}
        }
        return {"status": "ok", "result": payload}
    if "result" in raw:
        return {"status": "ok", "result": raw.get("result")}
    return {"status": "ok", "result": dict(raw)}


def _parse_continuity_detail(detail: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(detail, str) or not detail.strip():
        return None
    try:
        parsed = json.loads(detail)
    except ValueError:
        return None
    return dict(parsed) if isinstance(parsed, Mapping) else None


# ---------------------------------------------------------------------------
# Structured evidence locators (stdlib-only mirror of core formatEvidenceLocator)
# ---------------------------------------------------------------------------

_LOCATOR_FIELD_SEP = " \u00b7 "
_LOCATOR_RANGE_DASH = "\u2013"
_LOCATOR_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*$")
_LOCATOR_MATRIX_SESSION_RE = re.compile(
    r"^(?:jsessionid|sessionid|phpsessid|sid)\b", re.IGNORECASE
)
_LOCATOR_USERINFO_RE = re.compile(r"^[^@/\s]+:[^@/\s]*@")
_LOCATOR_ANSI_RE = re.compile(r"\u001b\[[0-9;?]*[ -/]*[@-~]")
_LOCATOR_C1_ANSI_RE = re.compile(r"\u009b[0-9;?]*[ -/]*[@-~]")
_LOCATOR_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f-\x9f]+")
_LOCATOR_WHITESPACE_RE = re.compile(r"\s+")


def _locator_sanitize(value: Any) -> str:
    """Strip ANSI escapes and control characters; collapse whitespace."""
    text = str(value if value is not None else "")
    text = _LOCATOR_ANSI_RE.sub(" ", text)
    text = _LOCATOR_C1_ANSI_RE.sub(" ", text)
    text = _LOCATOR_CONTROL_RE.sub(" ", text)
    return _LOCATOR_WHITESPACE_RE.sub(" ", text).strip()


def _locator_int(value: Any) -> Optional[int]:
    """Exact parity with JS ``Number.isInteger(n) && n >= 1``.

    Strings (``"17"``) are rejected and ``bool`` is never an int here.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 1 else None
    if isinstance(value, float):
        if math.isfinite(value) and value.is_integer():
            parsed = int(value)
            return parsed if parsed >= 1 else None
    return None


def _locator_file_name(uri: Any) -> str:
    """Clean display filename from a URI (query/fragment, credentials stripped)."""
    if not isinstance(uri, str):
        return ""
    current = uri.strip()
    if not current:
        return ""
    for index, char in enumerate(current):
        if char in "?#":
            current = current[:index]
            break
    for _ in range(4):
        separator = current.find("://")
        if separator < 0:
            break
        if not _LOCATOR_SCHEME_RE.match(current[:separator]):
            break
        current = current[separator + 3 :]
    current = current.replace("\\", "/")
    segments = [segment for segment in current.split("/") if segment]
    last = segments[-1] if segments else current
    if "://" in last:
        nested = _locator_file_name(last)
        if nested:
            return nested
    for index, char in enumerate(last):
        if char == ";":
            rest = last[index + 1 :]
            if "=" in rest or _LOCATOR_MATRIX_SESSION_RE.match(rest):
                last = last[:index]
                break
    last = _LOCATOR_USERINFO_RE.sub("", last)
    try:
        last = urllib.parse.unquote(last)
    except Exception:
        pass
    return _locator_sanitize(last)


def _locator_heading_label(locator: Mapping[str, Any]) -> str:
    path = locator.get("headingPath")
    if isinstance(path, (list, tuple)):
        segments = [
            _locator_sanitize(segment)
            for segment in path
            if isinstance(segment, str)
        ]
        segments = [segment for segment in segments if segment]
        if segments:
            return " > ".join(segments)
    section = locator.get("section")
    if isinstance(section, str):
        clean = _locator_sanitize(section)
        if clean:
            return clean
    return ""


def _locator_cell_label(locator: Mapping[str, Any]) -> str:
    cell_range = locator.get("cellRange")
    if isinstance(cell_range, str):
        clean = _locator_sanitize(cell_range).upper()
        if clean:
            return clean
    row = _locator_int(locator.get("row"))
    raw_column = locator.get("column")
    column = _locator_sanitize(raw_column) if isinstance(raw_column, str) else ""
    if row is not None and column:
        if re.fullmatch(r"[A-Za-z]{1,3}", column):
            return f"{column.upper()}{row}"
        return f"{column}{row}"
    if row is not None:
        return f"row {row}"
    return column


def format_evidence_locator(locator: Mapping[str, Any]) -> str:
    """Render a compact, deterministic citation label (core parity).

    Mirrors the TypeScript ``formatEvidenceLocator`` with only the standard
    library: PDF pages and sections, spreadsheet sheets and cell ranges, XML
    hierarchy paths, Markdown headings and line spans, and vision captions
    (explicitly marked ``image (derived caption)``). Control characters and
    URI query/fragment/credential fragments are never emitted.
    """
    mapping: Mapping[str, Any] = locator if isinstance(locator, Mapping) else {}
    parts: list = []
    kind = str(mapping.get("kind") or "document")
    raw_source = mapping.get("sourceUri")
    raw_parent = mapping.get("parentSourceUri")
    source_uri = raw_source if isinstance(raw_source, str) else ""
    parent_uri = raw_parent if isinstance(raw_parent, str) else ""
    name_source = (
        parent_uri if kind == "image" and parent_uri else (source_uri or parent_uri)
    )
    file_name = _locator_file_name(name_source)
    if not file_name and source_uri and source_uri != name_source:
        file_name = _locator_file_name(source_uri)
    if file_name:
        parts.append(file_name)

    page = _locator_int(mapping.get("page"))
    page_end = _locator_int(mapping.get("pageEnd"))
    if kind == "image":
        if page is not None:
            if page_end is not None and page_end > page:
                parts.append(f"pp. {page}{_LOCATOR_RANGE_DASH}{page_end}")
            else:
                parts.append(f"p. {page}")
        parts.append(
            "image (derived caption)"
            if mapping.get("derivedCaption") is True
            else "image"
        )
    elif kind == "page":
        if page is not None:
            if page_end is not None and page_end > page:
                parts.append(f"pp. {page}{_LOCATOR_RANGE_DASH}{page_end}")
            else:
                parts.append(f"p. {page}")
        section_source = mapping.get("section")
        if section_source is None:
            path = mapping.get("headingPath")
            if isinstance(path, (list, tuple)) and path:
                last_segment = path[-1]
                if isinstance(last_segment, str):
                    section_source = last_segment
        if isinstance(section_source, str):
            clean = _locator_sanitize(section_source)
            if clean:
                parts.append(
                    clean if clean.startswith("\u00a7") else f"\u00a7{clean}"
                )
    elif kind == "table_cell":
        sheet = mapping.get("sheet")
        if isinstance(sheet, str):
            clean = _locator_sanitize(sheet)
            if clean:
                parts.append(clean)
        cell = _locator_cell_label(mapping)
        if cell:
            parts.append(cell)
    elif kind == "xml_path":
        xml_path = mapping.get("xmlPath")
        if isinstance(xml_path, str):
            clean = _locator_sanitize(xml_path)
            if clean:
                parts.append(clean)
        else:
            heading = _locator_heading_label(mapping)
            if heading:
                parts.append(heading)
    else:
        heading = _locator_heading_label(mapping)
        if heading:
            parts.append(heading)
        start = _locator_int(mapping.get("startLine"))
        end = _locator_int(mapping.get("endLine"))
        if start is not None or end is not None:
            if start is not None and end is not None:
                parts.append(
                    f"L{start}"
                    if start == end
                    else f"L{start}{_LOCATOR_RANGE_DASH}L{end}"
                )
            else:
                parts.append(f"L{start if start is not None else end}")
    if not parts:
        return "document"
    return _LOCATOR_FIELD_SEP.join(parts)


def normalize_recall_item(item: Mapping[str, Any]) -> Dict[str, Any]:
    """Preserve a recall item's ``locator`` / ``locator_label`` safely.

    Locator-less items are returned unchanged (no extra keys are injected),
    so callers stay 100% backwards-compatible. An explicit label is
    sanitized (ANSI/control chars stripped); when only a structured locator
    is present the label is derived via :func:`format_evidence_locator`.
    """
    result: Dict[str, Any] = dict(item) if isinstance(item, Mapping) else {}
    raw_locator = result.get("locator")
    locator = dict(raw_locator) if isinstance(raw_locator, Mapping) else {}
    raw_label = result.get("locator_label")
    if not isinstance(raw_label, str) or not raw_label.strip():
        raw_label = result.get("locatorLabel")
    locator_label = _locator_sanitize(raw_label) if isinstance(raw_label, str) else ""
    if not locator_label and locator:
        locator_label = format_evidence_locator(locator)
    if locator:
        result["locator"] = locator
    elif "locator" in result:
        result.pop("locator", None)
    if locator_label:
        result["locator_label"] = locator_label
    elif "locator_label" in result:
        result.pop("locator_label", None)
    if "locatorLabel" in result:
        result.pop("locatorLabel", None)
    return result


# ---------------------------------------------------------------------------
# Scope normalization (cortex/multi-scope@1, rules R1/R3/R5)
# ---------------------------------------------------------------------------


def _singular_scope(value: Any) -> Optional[str]:
    """Normalize one singular scope argument, or ``None`` when omitted.

    A collection is rejected: a plural selection must arrive through
    ``scope_ids`` (or a comma-separated string), never through ``scope``.
    """
    if value is None:
        return None
    if isinstance(value, (bytes, bytearray, list, tuple, set, frozenset, Mapping)):
        raise CortexScopeError(
            "scope must be a single scope id (or '*' on a read); "
            "pass plural scopes through scope_ids",
            code="invalid_request",
        )
    text = str(value).strip()
    return text or None


def _plural_scope(value: Any) -> Any:
    """Normalize a plural read selection to ``"*"`` or an ordered id list.

    Accepts ``"*"``, a comma-separated string (``"scope:a,scope:b"``), or a
    sequence of scope ids. Empty input is rejected rather than silently widened
    to every scope, and duplicates are dropped while caller order is kept.
    """
    if value is None:
        return None
    if isinstance(value, (bytes, bytearray)):
        raise CortexScopeError("scope_ids must be a sequence of strings or '*'", code="invalid_request")
    if isinstance(value, str):
        text = value.strip()
        if not text:
            raise CortexScopeError(
                "scope_ids must be '*' or a non-empty list of scope ids", code="invalid_request"
            )
        if text == ALL_SCOPES_WILDCARD:
            return ALL_SCOPES_WILDCARD
        entries: Sequence[Any] = text.split(",")
    elif isinstance(value, Sequence):
        entries = value
    else:
        raise CortexScopeError(
            "scope_ids must be a sequence of strings or '*'", code="invalid_request"
        )
    ordered: list = []
    seen = set()
    for entry in entries:
        if not isinstance(entry, str):
            raise CortexScopeError("scope_ids entries must be strings", code="invalid_request")
        text = entry.strip()
        if not text:
            continue
        if text == ALL_SCOPES_WILDCARD:
            return ALL_SCOPES_WILDCARD
        if text not in seen:
            seen.add(text)
            ordered.append(text)
    if not ordered:
        raise CortexScopeError("scope_ids must not be empty", code="invalid_request")
    return ordered


def _resolve_read_scope(
    scope: Any,
    scope_ids: Any,
    scope_id: Any = None,
) -> "tuple[Optional[str], Any]":
    """Resolve a multi-scope read into a ``(body_key, value)`` pair.

    Returns ``("scope", id)`` for one concrete scope (including ``"*"``),
    ``("scopeIds", "*" | [ids])`` for a plural selection, or ``(None, None)``
    when the caller asked for no restriction (the server searches every
    authorized scope). ``scope_id`` is the backwards-compatible alias of the
    singular ``scope`` argument.
    """
    singular = _singular_scope(scope)
    alias = _singular_scope(scope_id)
    if singular is not None and alias is not None and singular != alias:
        raise CortexScopeError(
            "pass either scope or scope_id, not both with different values",
            code="invalid_request",
        )
    single = singular if singular is not None else alias
    plural = _plural_scope(scope_ids)
    if plural is not None:
        if single is not None and single != ALL_SCOPES_WILDCARD:
            raise CortexScopeError(
                "pass either a concrete scope or scope_ids, not both",
                code="invalid_request",
            )
        return ("scopeIds", plural)
    if single is not None:
        return ("scope", single)
    return (None, None)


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
        POST /v1/forget/by-source    retract a whole source prefix (sync or async)
        GET  /v1/forget/status   source-prefix forget job state
        POST /v1/forget/abort    abort the in-flight source-prefix forget job
        POST /v1/archive         archive one evidence row (or a source prefix)
        POST /v1/archive/by-source   archive a whole source prefix
        POST /v1/unarchive       unarchive one row (or a source prefix)
        GET  /v1/documents       paginated source documents
        GET  /v1/evidence/by-source  active evidence rows for one sourceUri
        GET  /v1/graph/core      highest-degree entities plus real edges
        POST /v1/enrich          start a background LLM enrichment job
        GET  /v1/enrich/status   job state
        POST /v1/enrich/abort    abort the in-flight enrichment job
        GET  /v1/stats           evidence/belief/entity counts for a scope read
        POST /v1/scopes          create (or re-attach to) a scope
        POST /v1/verify          audit-chain verification
        GET  /health             liveness probe

    Reads are multi-scope (`recall`, `list_documents`, `graph_core`,
    `lookup_entity`, `search_communities`); writes are strictly single-scope.
    """

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        api_key: Optional[str] = None,
        scope_id: Optional[str] = None,
        timeout_s: float = DEFAULT_TIMEOUT_S,
        *,
        scope: Optional[str] = None,
    ) -> None:
        base = str(base_url or "").strip().rstrip("/")
        if not base:
            raise CortexError("base_url must be non-empty", code="invalid_options")
        scheme = urllib.parse.urlparse(base).scheme
        if scheme not in {"http", "https"}:
            raise CortexError(f"base_url must be http(s), got {base!r}", code="invalid_options")
        pinned = _singular_scope(scope_id)
        alias = _singular_scope(scope)
        if pinned is not None and alias is not None and pinned != alias:
            raise CortexScopeError(
                "pass either scope or scope_id, not both with different values",
                code="invalid_options",
            )
        requested = pinned if pinned is not None else alias
        if requested == ALL_SCOPES_WILDCARD:
            requested = None
        self.base_url = base
        self.api_key = _clean_id(api_key) or None
        #: The pinned default read scope; ``None`` means every authorized scope.
        self.scope = requested
        self._pinned_scope = requested
        #: The concrete single scope writes and profiles fall back to.
        self.scope_id = requested or DEFAULT_SCOPE_ID
        self.timeout_s = float(timeout_s)
        # Private opener so credential stripping on redirects is always on and
        # the process-wide urllib opener is never mutated.
        self._opener = urllib.request.build_opener(AuthStrippingRedirectHandler())

    def __repr__(self) -> str:  # never reveal the key
        return (
            f"CortexClient(base_url={self.base_url!r}, scope_id={self.scope!r}, "
            f"api_key={'set' if self.api_key else 'none'})"
        )

    @classmethod
    def local(cls, *args: Any, **kwargs: Any) -> "CortexClient":
        """Open/discover the local Cortex daemon as a typed sync client."""
        from .local import open_local_cortex

        return open_local_cortex(*args, **kwargs)

    # -- introspection -------------------------------------------------------

    def health(self) -> Dict[str, Any]:
        """``GET /health`` — liveness, version and capability lights."""
        return self._request("GET", "/health")

    def resolution_capability(self) -> Dict[str, Any]:
        """Discover the daemon's ``capabilities.resolution`` over ``GET /health``."""
        return resolution_capability_from_health(self.health())

    def supports_resolution(self) -> bool:
        """True only when the daemon advertises an enabled resolution capability."""
        return bool(self.resolution_capability().get("supported"))

    def verify(self) -> Dict[str, Any]:
        """``POST /v1/verify`` — verify the tamper-evident audit chain."""
        return self._request("POST", "/v1/verify")

    # -- continuity lifecycle (`cortex/continuity@1`) -------------------------

    def continuity_capabilities(self) -> Dict[str, Any]:
        """``GET /v1/continuity/capabilities`` — typed capability negotiation.

        An older daemon that lacks the extension (404/405/501 or an old payload
        with no continuity schema) yields typed ``unsupported`` and never
        ``ok``.
        """
        try:
            raw = self._request("GET", CONTINUITY_ROUTES["capabilities"][1])
        except CortexError as exc:
            parsed = _parse_continuity_detail(exc.detail)
            if parsed is not None:
                outcome = _normalize_continuity_capabilities_response(parsed)
                if outcome.get("status") == "unsupported":
                    return outcome
            return continuity_unsupported("older_daemon")
        return _normalize_continuity_capabilities_response(raw)

    def continuity_append(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        """``POST /v1/continuity/append`` — idempotent signed checkpoint append."""
        return self._continuity_post("append", request)

    def continuity_resume(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        """``POST /v1/continuity/resume`` — recipient/grant-checked resume (read-only)."""
        return self._continuity_post("resume", request)

    def continuity_acknowledge(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        """``POST /v1/continuity/acknowledge`` — explicit delivery acknowledgment."""
        return self._continuity_post("acknowledge", request)

    def continuity_feedback(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        """``POST /v1/continuity/feedback`` — scoped idempotent feedback event."""
        return self._continuity_post("feedback", request)

    def continuity_delete_capture(self, request: Mapping[str, Any]) -> Dict[str, Any]:
        """``POST /v1/continuity/delete-capture`` — sender-only capture scrub."""
        return self._continuity_post("deleteCapture", request)

    # -- scoped recipient grants (Wave 58) -----------------------------------

    def grant_continuity(
        self,
        scope_id: Any = None,
        recipient_principal_id: Optional[str] = None,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        """``POST /v1/continuity/grants`` — explicit scoped recipient grant.

        Accepts either a mapping of grant fields (camelCase or snake_case) or
        keyword arguments (``scope_id``, ``sender_principal_id``,
        ``recipient_principal_id``, ``task_key``, ``ttl_ms``, ``expires_at``,
        ``now``, ``issued_at``, or an exact ``grant`` object). The daemon
        validates bounded TTL, single-scope auth and
        ``approvalAuthorityTransferred: false`` before granting continuity to
        sender and recipient.
        """
        body: Dict[str, Any] = {}
        if isinstance(scope_id, Mapping):
            body.update(dict(scope_id))
        elif scope_id is not None:
            body["scopeId"] = scope_id
        if isinstance(recipient_principal_id, Mapping):
            body.update(dict(recipient_principal_id))
        elif recipient_principal_id is not None:
            body["recipientPrincipalId"] = recipient_principal_id
        key_map = {
            "scope": "scopeId",
            "scopeId": "scopeId",
            "scope_id": "scopeId",
            "sender": "sender",
            "senderPrincipalId": "senderPrincipalId",
            "sender_principal_id": "senderPrincipalId",
            "recipient": "recipient",
            "recipientPrincipalId": "recipientPrincipalId",
            "recipient_principal_id": "recipientPrincipalId",
            "targetPrincipalId": "targetPrincipalId",
            "target_principal_id": "targetPrincipalId",
            "taskKey": "taskKey",
            "task_key": "taskKey",
            "issuedAt": "issuedAt",
            "issued_at": "issuedAt",
            "now": "now",
            "ttlMs": "ttlMs",
            "ttl_ms": "ttlMs",
            "ttl": "ttlMs",
            "expiresAt": "expiresAt",
            "expires_at": "expiresAt",
            "grant": "grant",
        }
        for key, value in kwargs.items():
            if value is None:
                continue
            body[key_map.get(key, key)] = value
        # An exact grant mapping passed directly as the sole positional arg.
        if (
            isinstance(body.get("schema"), str)
            and body.get("schema") == CONTINUITY_SCHEMA.replace("continuity@1", "recipient-grant@1")
            and body.get("grantId") is not None
            and body.get("grant") is None
        ):
            body["grant"] = {
                key: value
                for key, value in body.items()
                if key != "grant"
            }
        response = self._request("POST", "/v1/continuity/grants", body)
        return dict(response) if isinstance(response, Mapping) else {"result": response}

    #: camelCase alias matching the TypeScript client surface.
    def grantContinuity(self, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        return self.grant_continuity(*args, **kwargs)

    def list_continuity_grants(
        self,
        scope_id: Optional[str] = None,
        *,
        principal: Optional[str] = None,
        recipient_principal_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """``GET /v1/continuity/grants`` — current grants in one scope."""
        params: Dict[str, Any] = {}
        if scope_id is not None:
            params["scope"] = scope_id
        if principal is not None:
            params["principal"] = principal
        if recipient_principal_id is not None:
            params["recipientPrincipalId"] = recipient_principal_id
        path = "/v1/continuity/grants"
        if params:
            path += "?" + urllib.parse.urlencode(params)
        response = self._request("GET", path)
        return dict(response) if isinstance(response, Mapping) else {"result": response}

    def listContinuityGrants(self, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        return self.list_continuity_grants(*args, **kwargs)

    def _continuity_post(
        self,
        method: str,
        request: Mapping[str, Any],
    ) -> Dict[str, Any]:
        route_method, path = CONTINUITY_ROUTES[method]
        if not isinstance(request, Mapping):
            return _continuity_rejected(
                "continuity.invalid_request",
                f"{method} request must be an object",
            )
        try:
            raw = self._request(route_method, path, dict(request))
            expected_keys = {
                "append": ("ack", "duplicate"),
                "resume": ("checkpoints", "headRevision"),
                "acknowledge": ("advanced", "cursor"),
                "feedback": ("reviewOpened", "standingChanged"),
                "deleteCapture": ("deleted",),
            }.get(method, ())
            if (
                isinstance(raw, Mapping)
                and "status" not in raw
                and "result" not in raw
                and any(key not in raw for key in expected_keys)
            ):
                return continuity_unsupported("older_daemon")
        except CortexError as exc:
            status = exc.status
            if status in {404, 405, 501}:
                return continuity_unsupported("older_daemon")
            if isinstance(exc.code, str) and exc.code in CONTINUITY_ERROR_CODES:
                parsed = _parse_continuity_detail(exc.detail)
                details = (
                    parsed.get("details")
                    if parsed is not None and isinstance(parsed.get("details"), Mapping)
                    else None
                )
                message = (
                    parsed.get("message")
                    if parsed is not None and isinstance(parsed.get("message"), str)
                    else None
                )
                retryable = (
                    parsed.get("retryable")
                    if parsed is not None and isinstance(parsed.get("retryable"), bool)
                    else exc.code in CONTINUITY_RETRYABLE_CODES
                )
                return _continuity_rejected(
                    exc.code,
                    message or str(exc) or exc.code,
                    retryable,
                    details,
                )
            parsed = _parse_continuity_detail(exc.detail)
            if parsed is not None:
                if parsed.get("status") == "unsupported":
                    return _normalize_continuity_unsupported(parsed)
                if parsed.get("status") == "rejected":
                    return _normalize_continuity_outcome(method, parsed)
                code = parsed.get("code")
                if isinstance(code, str) and code in CONTINUITY_ERROR_CODES:
                    return _continuity_rejected(
                        code,
                        str(
                            parsed.get("message")
                            or parsed.get("error")
                            or code
                        ),
                        parsed.get("retryable")
                        if isinstance(parsed.get("retryable"), bool)
                        else None,
                        parsed.get("details")
                        if isinstance(parsed.get("details"), Mapping)
                        else None,
                    )
            if status in {401, 403}:
                return _continuity_rejected(
                    "continuity.unauthorized",
                    str(exc) or "continuity request is not authorized",
                    False,
                    {"httpStatus": status},
                )
            if status == 409:
                return _continuity_rejected(
                    "continuity.payload_conflict",
                    str(exc) or "continuity conflict",
                    False,
                    {"httpStatus": status},
                )
            if status == 400:
                return _continuity_rejected(
                    "continuity.invalid_request",
                    str(exc) or "continuity request is invalid",
                    False,
                    {"httpStatus": status},
                )
            if exc.code == "invalid_json":
                return _continuity_rejected(
                    "continuity.invalid_request",
                    str(exc) or "continuity response was not JSON",
                )
            if status is None or status >= 500 or exc.code in {"unreachable", "http_error"}:
                return _continuity_rejected(
                    "continuity.interrupted",
                    str(exc) or "continuity transport interrupted",
                    True,
                )
            return _continuity_rejected(
                "continuity.not_delivered",
                str(exc) or type(exc).__name__,
                True,
            )
        return _normalize_continuity_outcome(method, raw)

    # -- learning profile and staged events (Spec 27 §91) ---------------------

    def configure_learning(
        self,
        scope_id: Any = None,
        profile: Optional[Mapping[str, Any]] = None,
        *,
        dry_run: Optional[bool] = None,
        expected_revision: Optional[str] = None,
        learning_profile: Optional[Mapping[str, Any]] = None,
        dryRun: Optional[bool] = None,
        expectedRevision: Optional[str] = None,
        **fields: Any,
    ) -> Dict[str, Any]:
        """``PATCH /v1/scopes/:id`` — preview or apply a scope learning profile.

        ``dry_run=True`` returns the effective diff without mutating; a stale
        ``expected_revision`` is rejected by the daemon (HTTP 409 with code
        ``scope.revision_conflict``).  Accepts a request mapping as the sole
        positional argument as well as the snake_case/camelCase keywords.
        """
        if isinstance(scope_id, Mapping):
            if isinstance(profile, str):
                scope_id, profile = profile, scope_id
            else:
                request_map = dict(scope_id)
                scope_id = (
                    request_map.pop("scopeId", None)
                    or request_map.pop("scope_id", None)
                    or request_map.pop("scope", None)
                )
                if profile is None:
                    profile = request_map.pop(
                        "learning_profile",
                        request_map.pop("learningProfile", request_map.pop("profile", None)),
                    )
                else:
                    request_map.pop("learning_profile", None)
                    request_map.pop("learningProfile", None)
                    request_map.pop("profile", None)
                if dry_run is None:
                    dry_run = request_map.pop("dry_run", request_map.pop("dryRun", None))
                if expected_revision is None:
                    expected_revision = request_map.pop(
                        "expected_revision", request_map.pop("expectedRevision", None)
                    )
                for key, value in request_map.items():
                    fields.setdefault(key, value)
        if profile is None:
            profile = learning_profile
        if profile is None:
            profile = fields.pop("profile", fields.pop("learningProfile", None))
        if dry_run is None:
            dry_run = dryRun
        if expected_revision is None:
            expected_revision = expectedRevision
        if profile is None or not isinstance(profile, Mapping):
            raise CortexError(
                "configure_learning requires a learning profile mapping",
                code="invalid_request",
            )
        identifier = self._write_scope(scope_id, fields.pop("scope", None))
        profile_body = dict(profile)
        if "ttl_ms" in profile_body and "ttlMs" not in profile_body:
            profile_body["ttlMs"] = profile_body.pop("ttl_ms")
        body: Dict[str, Any] = {"learning_profile": profile_body}
        if dry_run is not None:
            if not isinstance(dry_run, bool):
                raise CortexError("dry_run must be a boolean", code="invalid_request")
            body["dry_run"] = dry_run
        if expected_revision is not None:
            if not isinstance(expected_revision, str):
                raise CortexError(
                    "expected_revision must be a string", code="invalid_request"
                )
            body["expected_revision"] = expected_revision
        return self._request(
            "PATCH",
            f"/v1/scopes/{urllib.parse.quote(identifier, safe='')}",
            body,
        )

    def append_learning_events(
        self,
        scope_id: Any = None,
        events: Any = None,
        session_id: Any = None,
        *,
        consent: Optional[bool] = None,
        purpose: Optional[str] = None,
        scope: Optional[str] = None,
        **fields: Any,
    ) -> Dict[str, Any]:
        """``POST /v1/continuity/events`` — stage final turn events.

        Accepts a request mapping as the sole positional argument, or
        ``(scope_id, events, session_id=..., consent=...)``.  Events are
        forwarded unchanged as the canonical ``events`` array after a shallow
        defensive copy; the daemon owns admission, cursors and receipts.
        """
        if isinstance(scope_id, Mapping):
            request_map = dict(scope_id)
            scope_id = (
                request_map.pop("scopeId", None)
                or request_map.pop("scope_id", None)
                or request_map.pop("scope", None)
            )
            mapped_events = request_map.pop("events", None)
            if events is None:
                events = mapped_events
            if session_id is None:
                session_id = request_map.pop(
                    "sessionId", request_map.pop("session_id", None)
                )
            if consent is None:
                consent = request_map.pop("consent", None)
            if purpose is None:
                purpose = request_map.pop("purpose", None)
            for key, value in request_map.items():
                fields.setdefault(key, value)
        if isinstance(events, str) and isinstance(session_id, (list, tuple)):
            events, session_id = session_id, events
        if session_id is None:
            session_id = fields.pop("sessionId", fields.pop("session_id", None))
        if scope is None:
            scope = fields.pop("scope", None)
        if scope_id is None:
            scope_id = fields.pop("scopeId", None)
        if events is None and "events" in fields:
            events = fields.pop("events")
        if consent is None and "consent" in fields:
            consent = fields.pop("consent")
        identifier = self._write_scope(scope_id, scope)
        if not isinstance(events, (list, tuple)):
            raise CortexError(
                "append_learning_events requires an events sequence",
                code="invalid_request",
            )
        event_list = [
            dict(entry) if isinstance(entry, Mapping) else entry for entry in events
        ]
        body: Dict[str, Any] = {"scopeId": identifier, "events": event_list}
        if session_id is not None and str(session_id).strip():
            body["sessionId"] = str(session_id).strip()
        if consent is not None:
            if not isinstance(consent, bool):
                raise CortexError("consent must be a boolean", code="invalid_request")
            body["consent"] = consent
        if purpose is not None:
            body["purpose"] = str(purpose)
        return self._request("POST", "/v1/continuity/events", body)

    def promote_learning_event(
        self,
        scope_id: Any = None,
        session_id: Any = None,
        event_id: Any = None,
        revision: Any = None,
        *,
        consent: Optional[bool] = None,
        scope: Optional[str] = None,
        expected_revision: Any = None,
        **fields: Any,
    ) -> Dict[str, Any]:
        """``POST /v1/continuity/promote`` — promote one staged event by reference."""
        if isinstance(scope_id, Mapping):
            request_map = dict(scope_id)
            scope_id = (
                request_map.pop("scopeId", None)
                or request_map.pop("scope_id", None)
                or request_map.pop("scope", None)
            )
            if session_id is None:
                session_id = request_map.pop(
                    "sessionId", request_map.pop("session_id", None)
                )
            if event_id is None:
                event_id = request_map.pop(
                    "eventId", request_map.pop("event_id", None)
                )
            if revision is None:
                revision = request_map.pop(
                    "revision", request_map.pop("expectedRevision", None)
                )
            if consent is None:
                consent = request_map.pop("consent", None)
            for key, value in request_map.items():
                fields.setdefault(key, value)
        if session_id is None:
            session_id = fields.pop("sessionId", fields.pop("session_id", None))
        if event_id is None:
            event_id = fields.pop("eventId", fields.pop("event_id", None))
        if revision is None:
            revision = fields.pop(
                "expectedRevision", fields.pop("expected_revision", expected_revision)
            )
        if scope is None:
            scope = fields.pop("scope", None)
        if scope_id is None:
            scope_id = fields.pop("scopeId", None)
        if consent is None and "consent" in fields:
            consent = fields.pop("consent")
        identifier = self._write_scope(scope_id, scope)
        if event_id is None or not str(event_id).strip():
            raise CortexError("event_id is required", code="invalid_request")
        body: Dict[str, Any] = {
            "scopeId": identifier,
            "eventId": str(event_id).strip(),
        }
        if session_id is not None:
            body["sessionId"] = str(session_id)
        if revision is not None:
            body["revision"] = str(revision)
        if consent is not None:
            if not isinstance(consent, bool):
                raise CortexError("consent must be a boolean", code="invalid_request")
            body["consent"] = consent
        return self._request("POST", "/v1/continuity/promote", body)

    def configureLearning(self, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        return self.configure_learning(*args, **kwargs)

    def appendLearningEvents(self, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        return self.append_learning_events(*args, **kwargs)

    def promoteLearningEvent(self, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        return self.promote_learning_event(*args, **kwargs)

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

    def update_scope(
        self,
        scope_id: str,
        patch: Optional[Mapping[str, Any]] = None,
        **fields: Any,
    ) -> Dict[str, Any]:
        """``PATCH /v1/scopes/:id`` — persist scope policy and resolution config.

        Accepts a patch mapping and/or keyword fields, including
        ``resolution_policies`` / ``resolutionPolicies`` and
        ``resolution_registers`` / ``resolutionRegisters``. Validation of the
        policy/register shape is performed by the daemon before persistence.
        """
        identifier = _clean_id(scope_id)
        if not identifier:
            raise CortexError("scope_id must be non-empty", code="invalid_request")
        body: Dict[str, Any] = {}
        if patch is not None:
            if not isinstance(patch, Mapping):
                raise CortexError("scope patch must be a mapping", code="invalid_request")
            for key, value in patch.items():
                if value is not None:
                    body[_scope_patch_key(str(key))] = value
                elif str(key) == "ontology":
                    body["ontology"] = None
        for key, value in fields.items():
            if value is None:
                continue
            if key == "ontology" and value is None:
                body["ontology"] = None
                continue
            body[_scope_patch_key(key)] = value
        if "ontology" in fields and fields.get("ontology") is None:
            body["ontology"] = None
        return self._request(
            "PATCH",
            f"/v1/scopes/{urllib.parse.quote(identifier, safe='')}",
            body,
        )

    # -- evidence & beliefs --------------------------------------------------

    def record(
        self,
        content: str,
        *,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
        source_uri: Optional[str] = None,
        source_class: Optional[str] = None,
        valid_at: Any = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/record`` — record immutable evidence in exactly one scope."""
        text = str(content or "")
        if not text.strip():
            raise CortexError("record requires non-empty content", code="invalid_request")
        body: Dict[str, Any] = {"scope": self._write_scope(scope_id, scope), "content": text}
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

    @staticmethod
    def _normalize_assert_quotes(
        quotes: Optional[Sequence[Any]],
    ) -> List[Any]:
        if quotes is None:
            return []
        if isinstance(quotes, str):
            quotes = [quotes]
        normalized: List[Any] = []
        for item in quotes:
            if isinstance(item, str):
                normalized.append(item)
                continue
            if isinstance(item, Mapping):
                quote = item.get("quote")
                evidence_id = item.get("evidence_id", item.get("evidenceId"))
                if not isinstance(quote, str) or not quote:
                    raise CortexError(
                        "canonical quote requires non-empty quote",
                        code="invalid_request",
                    )
                if not isinstance(evidence_id, str) or not evidence_id.strip():
                    raise CortexError(
                        "canonical quote requires evidence_id",
                        code="invalid_request",
                    )
                normalized.append(
                    {"evidence_id": evidence_id.strip(), "quote": quote}
                )
                continue
            raise CortexError(
                "quotes must be strings or {evidence_id, quote} objects",
                code="invalid_request",
            )
        return normalized

    def assert_belief(
        self,
        claim_key: str,
        content: str,
        derived_from: Optional[Sequence[str]] = None,
        quotes: Optional[Sequence[Any]] = None,
        *,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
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
            "scope": self._write_scope(scope_id, scope),
            "claim_key": key,
            "content": text,
            "derived_from": [str(item) for item in (derived_from or [])],
            "quotes": self._normalize_assert_quotes(quotes),
        }
        stamp = _timestamp(valid_at)
        if stamp is not None:
            body["valid_at"] = stamp
        if _clean_id(operation):
            body["operation"] = _clean_id(operation)
        return self._request("POST", "/v1/assert", body)

    def answer_session(
        self,
        query: str,
        *,
        max_tokens: Optional[int] = None,
        deadline_ms: Optional[float] = None,
        signal: Any = None,
        reader: Optional[Any] = None,
        now: Optional[Any] = None,
        recall: Optional[Any] = None,
        **recall_options: Any,
    ) -> Dict[str, Any]:
        """Run the bounded cited answer session over this client's recall."""
        from .answer_session import run_answer_session

        def default_recall(recall_query: str, opts: Optional[Mapping[str, Any]] = None) -> Any:
            options = dict(opts or {})
            kwargs: Dict[str, Any] = dict(recall_options)
            token_budget = options.get("maxTokens")
            if token_budget is not None:
                kwargs["max_tokens"] = token_budget
            return self.recall(recall_query, **kwargs)

        if recall is not None:
            if not callable(recall):
                raise CortexError("recall must be callable", code="invalid_options")

            def custom_recall(recall_query: str, opts: Optional[Mapping[str, Any]] = None) -> Any:
                return _call_answer_recall(recall, recall_query, dict(opts or {}))

            callback = custom_recall
        else:
            callback = default_recall
        return run_answer_session(
            query,
            callback,
            max_tokens=max_tokens,
            deadline_ms=deadline_ms,
            signal=signal,
            reader=reader,
            now=now,
        )

    def recall(
        self,
        query: str,
        *,
        scope: Optional[str] = None,
        scope_ids: Optional[Union[Sequence[str], str]] = None,
        scope_id: Optional[str] = None,
        k: Optional[int] = None,
        max_tokens: Optional[int] = None,
        rerank: Optional[bool] = None,
        as_of_valid: Any = None,
        as_of_recorded: Any = UNSET,
        include_history: Optional[bool] = None,
        source_prefix: Optional[str] = None,
        include_source_prefixes: Optional[Union[Sequence[str], str]] = None,
        exclude_source_prefixes: Optional[Union[Sequence[str], str]] = None,
        resolution: Optional[Mapping[str, Any]] = None,
        page_slug: Any = UNSET,
        reference_time: Any = UNSET,
        time_zone: Any = UNSET,
        event_interval: Any = UNSET,
        labels: Any = UNSET,
        source_context_tokens: Any = UNSET,
        pageSlug: Any = UNSET,
        referenceTime: Any = UNSET,
        timeZone: Any = UNSET,
        eventInterval: Any = UNSET,
        sourceContextTokens: Any = UNSET,
        asOfRecorded: Any = UNSET,
        recall_restrictions: Optional[Mapping[str, Any]] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/recall`` — evidence-first, data-fenced, multi-scope recall.

        Omitting both ``scope`` and ``scope_ids`` searches every scope the
        caller is authorized to read (unless the client pinned one). Pass a
        concrete ``scope`` for one scope, ``scope_ids=[...]`` for a subset,
        or either ``"*"`` for the full authorized scope. Sending a concrete
        ``scope`` together with ``scope_ids`` raises :class:`CortexScopeError`.

        The seven additive read restrictions (``as_of_recorded``, ``page_slug``,
        ``reference_time``, ``time_zone``, ``event_interval``, ``labels``,
        ``source_context_tokens``) accept either Python snake_case or wire
        camelCase spellings, are normalized once through
        :func:`cortex_memory.restrictions.decode_recall_restrictions`, and are
        forwarded as snake_case body fields. A restricted recall is only
        returned when the daemon's ``recallRestrictions`` receipt covers every
        forwarded field; otherwise :class:`CortexError` with code
        ``recall.unsupported`` is raised. A plain recall with no restrictions
        sends the unchanged legacy body and preserves the old response verbatim.

        Source narrowing is a separate axis from scope: ``source_prefix``
        restricts recall to one ``sourceUri`` prefix, while
        ``include_source_prefixes`` / ``exclude_source_prefixes`` accept one
        prefix or a list. All three are forwarded as the daemon's camelCase
        ``sourcePrefix`` / ``includeSourcePrefixes`` / ``excludeSourcePrefixes``
        body fields; blank values are omitted, so a recall that names none of
        them sends exactly the body an older client sent.
        """
        body: Dict[str, Any] = {"query": str(query or "")}
        key, value = self._read_scope(scope, scope_ids, scope_id)
        if key is not None:
            body[key] = value
        prefix = _source_prefix(source_prefix)
        if prefix is not None:
            body["sourcePrefix"] = prefix
        include = _source_prefix_list(include_source_prefixes, "include_source_prefixes")
        if include is not None:
            body["includeSourcePrefixes"] = include
        exclude = _source_prefix_list(exclude_source_prefixes, "exclude_source_prefixes")
        if exclude is not None:
            body["excludeSourcePrefixes"] = exclude
        if k is not None:
            body["k"] = max(1, int(k))
        if max_tokens is not None:
            body["max_tokens"] = max(1, int(max_tokens))
        if rerank is not None:
            body["rerank"] = bool(rerank)
        stamp = _timestamp(as_of_valid)
        if stamp is not None:
            body["as_of_valid"] = stamp
        restriction_values: Dict[str, Any] = {}
        for name, item in (
            ("as_of_recorded", as_of_recorded),
            ("page_slug", page_slug),
            ("reference_time", reference_time),
            ("time_zone", time_zone),
            ("event_interval", event_interval),
            ("labels", labels),
            ("source_context_tokens", source_context_tokens),
            ("pageSlug", pageSlug),
            ("referenceTime", referenceTime),
            ("timeZone", timeZone),
            ("eventInterval", eventInterval),
            ("sourceContextTokens", sourceContextTokens),
            ("asOfRecorded", asOfRecorded),
        ):
            if item is not UNSET:
                restriction_values[name] = item
        if recall_restrictions is not None:
            if not isinstance(recall_restrictions, Mapping):
                raise CortexError(
                    "recall_restrictions must be a mapping", code="invalid_request"
                )
            for name, item in recall_restrictions.items():
                restriction_values[str(name)] = item
        restriction_fields, requested_fields = decode_recall_restrictions(
            restriction_values
        )
        body.update(restriction_fields)
        if include_history is not None:
            body["include_history"] = bool(include_history)
        resolution_body: Optional[Dict[str, Any]] = None
        if resolution is not None:
            resolution_body = _normalize_resolution(resolution)
            body["resolution"] = resolution_body
        payload = self._request("POST", "/v1/recall", body)
        receipt_fields = [
            field
            for field in requested_fields
            if not (field == "asOfRecorded" and resolution_body is not None)
        ]
        if not recall_restriction_receipt_matches(receipt_fields, payload):
            raise CortexError(
                "recall endpoint did not acknowledge the requested restrictions",
                code="recall.unsupported",
                detail=json.dumps({"fields": receipt_fields}, ensure_ascii=False),
            )
        if receipt_fields and isinstance(payload, Mapping) and (
            payload.get("status") == "unsupported"
            or payload.get("unsupported") is True
        ):
            raise CortexError(
                "recall endpoint does not support the requested restrictions",
                code="recall.unsupported",
                detail=json.dumps({"fields": receipt_fields}, ensure_ascii=False),
            )
        if resolution_body is not None:
            response_resolution = payload.get("resolution") if isinstance(payload, Mapping) else None
            if not isinstance(response_resolution, Mapping):
                # Legacy daemon ignored the extension (even on a successful
                # ordinary recall): typed unsupported, never a verified answer.
                return resolution_unsupported()
            request_context: Dict[str, Any] = {}
            requested_valid = _clock_epoch_ms(body.get("as_of_valid"))
            if requested_valid is not None:
                request_context["asOfValid"] = requested_valid
            requested_recorded = _clock_epoch_ms(restriction_fields.get("as_of_recorded"))
            if requested_recorded is not None:
                request_context["asOfRecorded"] = requested_recorded
            scope_value = body.get("scope")
            if isinstance(scope_value, str):
                request_context["scopeId"] = scope_value
            scope_ids_value = body.get("scopeIds")
            if isinstance(scope_ids_value, str):
                request_context["scopeIds"] = scope_ids_value
            elif isinstance(scope_ids_value, (list, tuple)):
                request_context["scopeIds"] = list(scope_ids_value)
            resolution_context: Dict[str, Any] = {
                "request": request_context,
                "response": payload,
            }
            if validate_resolution(
                response_resolution, payload, resolution_context
            ):
                return resolution_unsupported()
        return payload

    def forget(
        self,
        *,
        reason: str,
        value: Optional[str] = None,
        evidence_id: Optional[str] = None,
        belief_id: Optional[str] = None,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/forget`` — retract, tombstone and cascade in one scope.

        ``reason`` is mandatory and must be 3-1000 characters; one of ``value``,
        ``evidence_id`` or ``belief_id`` names the target. ``scope="*"`` and
        scope arrays are rejected locally: a mutation is strictly single-scope.
        """
        text = validate_forget_reason(reason)
        target_value = None if value is None else str(value)
        if not (target_value or _clean_id(evidence_id) or _clean_id(belief_id)):
            raise CortexError(
                "forget requires a value, evidence_id or belief_id",
                code="forget.no_target",
            )
        body: Dict[str, Any] = {"scope": self._write_scope(scope_id, scope), "reason": text}
        if target_value:
            body["value"] = target_value
        if _clean_id(evidence_id):
            body["evidence_id"] = _clean_id(evidence_id)
        if _clean_id(belief_id):
            body["belief_id"] = _clean_id(belief_id)
        return self._request("POST", "/v1/forget", body)

    # -- source-prefix lifecycle (forget / archive) --------------------------

    def forget_by_source(
        self,
        *,
        source_prefix: str,
        reason: Optional[str] = None,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
        limit: Optional[int] = None,
        crypto_shred: Optional[bool] = None,
        async_mode: bool = False,
    ) -> Dict[str, Any]:
        """``POST /v1/forget/by-source`` — retract every row under one prefix.

        ``source_prefix`` is mandatory and concrete: an empty value and a bare
        ``"*"`` wildcard are rejected locally, so one call can never retract a
        scope it did not name. The scope is strictly single (``"*"``/arrays
        raise :class:`CortexScopeError` before the request).

        ``async_mode=True`` asks the daemon for the background path: the body
        carries ``async: true`` and the daemon answers 202 with a job id. The
        decoded payload is returned unchanged either way — a sync answer is the
        published ``ForgetBySourceResult`` (``matched``, ``retracted``,
        ``failed``, ``evidenceIds``), an async answer carries
        ``jobId``/``status`` — so the caller can branch on the payload, not on
        the HTTP status it never sees. Supervise an async run with
        :meth:`forget_status` / :meth:`forget_abort`.

        ``crypto_shred`` is omitted from the body when left as ``None`` (the
        faithful default for ``ForgetBySourceRequest``); pass ``True``/``False``
        to send ``cryptoShred`` explicitly.
        """
        body: Dict[str, Any] = {
            "scope": self._write_scope(scope_id, scope),
            "sourcePrefix": _write_source_prefix(source_prefix),
        }
        if crypto_shred is not None:
            body["cryptoShred"] = bool(crypto_shred)
        if reason is not None:
            body["reason"] = validate_forget_reason(reason)
        if limit is not None:
            body["limit"] = max(1, int(limit))
        if async_mode:
            body["async"] = True
        return self._request("POST", "/v1/forget/by-source", body)

    def forget_status(
        self,
        *,
        job_id: Optional[str] = None,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
    ) -> Dict[str, Any]:
        """``GET /v1/forget/status`` — source-prefix forget job state.

        ``job_id`` names one job; without it the daemon reports the newest
        source-prefix forgot job of the (single) write scope. The scope is
        resolved exactly like every other write — a wildcard or an array is
        rejected before the request.
        """
        params: Dict[str, Any] = {}
        if _clean_id(job_id):
            params["jobId"] = _clean_id(job_id)
        if scope_id is not None or scope is not None or not _clean_id(job_id):
            params["scope"] = self._write_scope(scope_id, scope)
        return self._request("GET", f"/v1/forget/status{_query_string(params)}")

    def forget_abort(
        self,
        *,
        job_id: Optional[str] = None,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/forget/abort`` — abort the in-flight prefix forget job.

        With ``job_id`` the named job is aborted; without it the daemon aborts
        whatever is running in the (single) write scope. The daemon's answer is
        idempotent — ``{"success": true, "status": "aborted" | "idle", ...}`` —
        and is returned unchanged.
        """
        body: Dict[str, Any] = {}
        job = _clean_id(job_id)
        if job:
            body["jobId"] = job
        if scope_id is not None or scope is not None or not job:
            body["scope"] = self._write_scope(scope_id, scope)
        return self._request("POST", "/v1/forget/abort", body)

    # -- unified background jobs --------------------------------------------

    def list_jobs(
        self,
        kind: Optional[str] = None,
        status: Optional[str] = None,
        scope_id: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
    ) -> Dict[str, Any]:
        """``GET /v1/jobs`` — newest-first page of durable + live daemon jobs.

        ``kind`` (``ingest|enrich|reembed|forget``) and ``status``
        (``queued|running|completed|failed|aborted|interrupted``) are validated
        by the daemon; ``scope_id`` narrows to one scope and is rejected with
        ``scope_forbidden`` when a scoped API key does not own it. Pagination
        is returned unchanged (``jobs``, ``total``, ``limit``, ``offset``,
        ``hasMore``).
        """
        params: Dict[str, Any] = {}
        if kind is not None:
            value = str(kind).strip()
            if value:
                params["kind"] = value
        if status is not None:
            value = str(status).strip()
            if value:
                params["status"] = value
        if scope_id is not None:
            scope = _singular_scope(scope_id)
            if scope is not None:
                params["scopeId"] = scope
        for field, value in (("limit", limit), ("offset", offset)):
            if value is None:
                continue
            try:
                params[field] = int(value)
            except (TypeError, ValueError) as exc:
                raise CortexError(
                    f"{field} must be an integer", code="invalid_request"
                ) from exc
        return self._request("GET", f"/v1/jobs{_query_string(params)}")

    def get_job(self, job_id: str) -> Dict[str, Any]:
        """``GET /v1/jobs/:id`` — one live or durable job by id.

        The id is path-encoded; an unknown id (or one outside a scoped API
        key's allowlist) surfaces the daemon's ``404 not_found`` as
        :class:`CortexError` with ``status == 404``.
        """
        identifier = _clean_id(job_id)
        if not identifier:
            raise CortexError("job_id must be non-empty", code="invalid_request")
        return self._request(
            "GET", f"/v1/jobs/{urllib.parse.quote(identifier, safe='')}"
        )

    def archive(
        self,
        *,
        evidence_id: Optional[str] = None,
        source_prefix: Optional[str] = None,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
        reason: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> Dict[str, Any]:
        """Archive evidence without forgetting it.

        Exactly one target is required: ``evidence_id`` posts ``POST /v1/archive``
        while ``source_prefix`` posts ``POST /v1/archive/by-source``; passing
        both (or neither) raises locally. Archival keeps the signed row and its
        provenance but removes it from the default active read set, so it is the
        right tool for "stop answering from this" as opposed to
        :meth:`forget`'s "retract and tombstone".

        The scope is strictly single (``"*"``/arrays raise before the request)
        and a wildcard ``source_prefix="*"`` is rejected, because a write never
        fans out beyond the target the caller named.
        """
        body: Dict[str, Any] = {"scope": self._write_scope(scope_id, scope)}
        target = _clean_id(evidence_id)
        prefix = _source_prefix(source_prefix)
        if target and prefix:
            raise CortexError(
                "pass evidence_id or source_prefix, not both", code="invalid_request"
            )
        if not target and not prefix:
            raise CortexError(
                "archive requires evidence_id or source_prefix",
                code="archive.no_target",
            )
        if target:
            body["evidenceId"] = target
            route = "/v1/archive"
        else:
            body["sourcePrefix"] = _write_source_prefix(source_prefix)
            route = "/v1/archive/by-source"
        if reason is not None:
            body["reason"] = validate_forget_reason(reason)
        if limit is not None:
            body["limit"] = max(1, int(limit))
        return self._request("POST", route, body)

    def unarchive(
        self,
        *,
        evidence_id: Optional[str] = None,
        source_prefix: Optional[str] = None,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/unarchive`` — return archived evidence to the active set.

        Exactly one target is required, the same way as :meth:`archive`:
        ``evidence_id`` for one row or ``source_prefix`` for a whole prefix.
        The scope is strictly single and a wildcard prefix is rejected before
        the request.
        """
        body: Dict[str, Any] = {"scope": self._write_scope(scope_id, scope)}
        target = _clean_id(evidence_id)
        prefix = _source_prefix(source_prefix)
        if target and prefix:
            raise CortexError(
                "pass evidence_id or source_prefix, not both", code="invalid_request"
            )
        if not target and not prefix:
            raise CortexError(
                "unarchive requires evidence_id or source_prefix",
                code="archive.no_target",
            )
        if target:
            body["evidenceId"] = target
        else:
            body["sourcePrefix"] = _write_source_prefix(source_prefix)
        if limit is not None:
            body["limit"] = max(1, int(limit))
        return self._request("POST", "/v1/unarchive", body)

    # -- documents & graph ---------------------------------------------------

    def list_documents(
        self,
        *,
        scope: Optional[str] = None,
        scope_ids: Optional[Union[Sequence[str], str]] = None,
        scope_id: Optional[str] = None,
        q: Optional[str] = None,
        source_type: Optional[str] = None,
        enrichment: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
    ) -> Dict[str, Any]:
        """``GET /v1/documents`` — one row per distinct active source document.

        Multi-scope: ``scope`` (including ``"*"``) or ``scope_ids``; omitted on
        an unpinned client searches every authorized scope.
        """
        params: Dict[str, Any] = {}
        self._apply_read_scope(params, scope, scope_ids, scope_id)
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
        scope: Optional[str] = None,
        limit: int = 200,
    ) -> Dict[str, Any]:
        """``GET /v1/evidence/by-source`` — active evidence rows for one source.

        Returns the daemon payload ``{"success": true, "scope": …, "sourceUri":
        …, "items": [...]}`` with the rows ordered oldest first (``seq`` order),
        so the last item is the newest active record for that document. This is
        an exact lookup, not a ranked recall: a caller that stores structured
        values under one ``sourceUri`` can resolve the current version without
        similarity scoring. It is strictly single-scope (``"*"`` is rejected).
        """
        uri = _clean_id(source_uri)
        if not uri:
            raise CortexError("source_uri must be non-empty", code="invalid_request")
        params: Dict[str, Any] = {
            "scope": self._write_scope(scope_id, scope),
            "sourceUri": uri,
            "limit": max(1, int(limit)),
        }
        return self._request("GET", f"/v1/evidence/by-source{_query_string(params)}")

    def graph_core(
        self,
        *,
        scope: Optional[str] = None,
        scope_ids: Optional[Union[Sequence[str], str]] = None,
        scope_id: Optional[str] = None,
        limit: Optional[int] = None,
        connected_only: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """``GET /v1/graph/core`` — highest-degree connected entities + real edges.

        Multi-scope: ``scope`` (including ``"*"``) or ``scope_ids``; omitted on
        an unpinned client searches every authorized scope. Merged nodes carry
        their ``scopeId`` and never gain synthetic cross-scope edges.
        """
        params: Dict[str, Any] = {}
        self._apply_read_scope(params, scope, scope_ids, scope_id)
        if limit is not None:
            params["limit"] = max(0, int(limit))
        if connected_only is not None:
            params["connectedOnly"] = "true" if connected_only else "false"
        return self._request("GET", f"/v1/graph/core{_query_string(params)}")

    def lookup_entity(
        self,
        query: str,
        *,
        scope: Optional[str] = None,
        scope_ids: Optional[Union[Sequence[str], str]] = None,
        scope_id: Optional[str] = None,
        limit: Optional[int] = None,
        neighbor_limit: Optional[int] = None,
        evidence_limit: Optional[int] = None,
    ) -> Dict[str, Any]:
        """``GET /v1/graph/entity`` — indexed entity lookup across scopes.

        Multi-scope like :meth:`recall`: omitted on an unpinned client searches
        every authorized scope and every match carries its ``scopeId``.
        """
        name = _clean_id(query)
        if not name:
            raise CortexError("query must be non-empty", code="invalid_request")
        params: Dict[str, Any] = {}
        self._apply_read_scope(params, scope, scope_ids, scope_id)
        params["q"] = name
        if limit is not None:
            params["limit"] = max(0, int(limit))
        if neighbor_limit is not None:
            params["neighbor_limit"] = max(0, int(neighbor_limit))
        if evidence_limit is not None:
            params["evidence_limit"] = max(0, int(evidence_limit))
        return self._request("GET", f"/v1/graph/entity{_query_string(params)}")

    def search_communities(
        self,
        query: str = "",
        *,
        scope: Optional[str] = None,
        scope_ids: Optional[Union[Sequence[str], str]] = None,
        scope_id: Optional[str] = None,
        limit: Optional[int] = None,
    ) -> Dict[str, Any]:
        """``GET /v1/graph/communities/search`` — memoized community search.

        Multi-scope like :meth:`recall`: omitted on an unpinned client searches
        every authorized scope and every hit carries its ``scopeId``.
        """
        params: Dict[str, Any] = {}
        self._apply_read_scope(params, scope, scope_ids, scope_id)
        text = _clean_id(query)
        if text:
            params["q"] = text
        if limit is not None:
            params["limit"] = max(0, int(limit))
        return self._request("GET", f"/v1/graph/communities/search{_query_string(params)}")

    def stats(
        self,
        *,
        scope: Optional[str] = None,
        scope_ids: Optional[Union[Sequence[str], str]] = None,
        scope_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """``GET /v1/stats`` — evidence/belief/entity counts for a scope read.

        The scope projection is the same one every other read uses (rules
        R1–R3): one concrete ``scope`` (including ``"*"``), an explicit
        ``scope_ids`` subset, or — on an unpinned client with neither argument —
        every scope the API key may read. A concrete ``scope`` together with
        ``scope_ids``, or an empty/invalid selection, raises
        :class:`CortexScopeError` before the request.
        """
        params: Dict[str, Any] = {}
        self._apply_read_scope(params, scope, scope_ids, scope_id)
        return self._request("GET", f"/v1/stats{_query_string(params)}")

    # -- tiers ---------------------------------------------------------------

    def enrich(
        self,
        *,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
        concurrency: Optional[int] = None,
        source_uri: Optional[str] = None,
        source_uris: Optional[Sequence[str]] = None,
        dry_run: bool = False,
        chunks_per_call: Optional[int] = None,
        max_batch_chars: Optional[int] = None,
        max_cross_doc_pack_chars: Optional[int] = None,
        long_document_trigger_chars: Optional[int] = None,
        pack_windowed_docs: Optional[bool] = None,
        include_source_prefixes: Optional[Union[Sequence[str], str]] = None,
        exclude_source_prefixes: Optional[Union[Sequence[str], str]] = None,
        force: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/enrich`` — start (or re-attach to) LLM graph enrichment.

        Pass ``source_uri`` for one document or ``source_uris`` for a bounded
        batch; omit both to enrich the whole (single) scope. The call returns the
        job id immediately — poll :meth:`enrich_status` for progress.

        ``dry_run=True`` asks for the decision set and the cost estimate without
        mutating anything (the daemon answers 202 with ``dryRun: true``). The
        batching knobs (``chunks_per_call``, ``max_batch_chars``,
        ``max_cross_doc_pack_chars``, ``long_document_trigger_chars``,
        ``pack_windowed_docs``) tune one large-document pass, and
        ``include_source_prefixes`` / ``exclude_source_prefixes`` bound it to a
        slice of the scope. Every knob is optional: omitting them all sends the
        exact body an older client sent, and ``force=True`` re-runs a scope the
        daemon would otherwise consider enriched.
        """
        if _clean_id(source_uri) and source_uris:
            raise CortexError(
                "pass source_uri or source_uris, not both", code="invalid_request"
            )
        body: Dict[str, Any] = {"scope": self._write_scope(scope_id, scope)}
        if concurrency is not None:
            body["concurrency"] = max(1, int(concurrency))
        if _clean_id(source_uri):
            body["sourceUri"] = _clean_id(source_uri)
        if source_uris:
            body["sourceUris"] = [_clean_id(item) for item in source_uris if _clean_id(item)]
        if dry_run:
            body["dryRun"] = True
        if chunks_per_call is not None:
            body["chunksPerCall"] = max(1, int(chunks_per_call))
        if max_batch_chars is not None:
            body["maxBatchChars"] = max(1, int(max_batch_chars))
        if max_cross_doc_pack_chars is not None:
            body["maxCrossDocPackChars"] = max(1, int(max_cross_doc_pack_chars))
        if long_document_trigger_chars is not None:
            body["longDocumentTriggerChars"] = max(1, int(long_document_trigger_chars))
        if pack_windowed_docs is not None:
            body["packWindowedDocs"] = bool(pack_windowed_docs)
        include = _source_prefix_list(include_source_prefixes, "include_source_prefixes")
        if include is not None:
            body["includeSourcePrefixes"] = include
        exclude = _source_prefix_list(exclude_source_prefixes, "exclude_source_prefixes")
        if exclude is not None:
            body["excludeSourcePrefixes"] = exclude
        if force is not None:
            body["force"] = bool(force)
        return self._request("POST", "/v1/enrich", body)

    def enrich_status(
        self,
        *,
        job_id: Optional[str] = None,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
    ) -> Dict[str, Any]:
        """``GET /v1/enrich/status`` — job state plus artifact counts."""
        params: Dict[str, Any] = {}
        if _clean_id(job_id):
            params["jobId"] = _clean_id(job_id)
        if scope_id is not None or scope is not None or not _clean_id(job_id):
            params["scope"] = self._write_scope(scope_id, scope)
        return self._request("GET", f"/v1/enrich/status{_query_string(params)}")

    def enrich_abort(
        self,
        *,
        job_id: Optional[str] = None,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
    ) -> Dict[str, Any]:
        """``POST /v1/enrich/abort`` — abort the in-flight enrichment job.

        With ``job_id`` the named job is aborted; without it the daemon aborts
        whatever is running in the (single) write scope. Idempotent on an idle
        daemon: the answer is ``{"success": true, "status": "aborted" | "idle",
        ...}`` and is returned unchanged.
        """
        body: Dict[str, Any] = {}
        job = _clean_id(job_id)
        if job:
            body["jobId"] = job
        if scope_id is not None or scope is not None or not job:
            body["scope"] = self._write_scope(scope_id, scope)
        return self._request("POST", "/v1/enrich/abort", body)

    # -- generic governed impact ---------------------------------------------

    def impact_preview(
        self,
        request: Optional[Mapping[str, Any]] = None,
        **fields: Any,
    ) -> Dict[str, Any]:
        """``POST /v1/impact/preview`` — read-only generic impact preview."""
        body = _impact_body(request, fields)
        return self._request("POST", "/v1/impact/preview", body)

    def impact_confirm(
        self,
        request: Optional[Union[Mapping[str, Any], str]] = None,
        **fields: Any,
    ) -> Dict[str, Any]:
        """``POST /v1/impact/confirm`` — governed confirmation of a preview."""
        if isinstance(request, str):
            body: Dict[str, Any] = {"previewId": request}
            body.update(_impact_fields(fields))
        else:
            body = _impact_body(request, fields)
        return self._request("POST", "/v1/impact/confirm", body)

    def impact_cancel(
        self,
        request: Optional[Union[Mapping[str, Any], str]] = None,
        **fields: Any,
    ) -> Dict[str, Any]:
        """``POST /v1/impact/cancel`` — cancel a preview with zero writes."""
        if isinstance(request, str):
            body: Dict[str, Any] = {"previewId": request}
            body.update(_impact_fields(fields))
        else:
            body = _impact_body(request, fields)
        return self._request("POST", "/v1/impact/cancel", body)

    # -- quote-based decision authoring -------------------------------------

    def author_decision(
        self,
        request: Optional[Union[Mapping[str, Any], str]] = None,
        **fields: Any,
    ) -> Dict[str, Any]:
        """``POST /v1/decisions/author`` — author a decision from a live quote.

        Pass a mapping and/or keyword fields such as ``scope_id``/``scopeId``,
        ``role``, ``subject``, ``setting``, ``value``, ``unit``,
        ``evidence_id``/``evidenceId``, ``quote``, ``valid_from``/``validFrom``,
        ``valid_until``, ``target_reference``, ``reference``, ``approve`` and
        ``approver_id``. Snake_case keys are normalized to the camelCase wire
        fields accepted by the daemon; the canonical statement JSON is built
        server-side (never hand-authored by the caller).
        """
        body = _decision_body(request, fields)
        if "scope" not in body and "scopeId" not in body and self.scope:
            body["scope"] = self.scope
        if "scopeId" in body and "scope" not in body:
            body["scope"] = body["scopeId"]
        if "scope" in body and "scopeId" not in body:
            body["scopeId"] = body["scope"]
        return self._request("POST", "/v1/decisions/author", body)

    def revoke_decision(
        self,
        request: Optional[Union[Mapping[str, Any], str]] = None,
        **fields: Any,
    ) -> Dict[str, Any]:
        """``POST /v1/decisions/revoke`` — author a revocation from a quote.

        The target grant is resolved by ``target_reference``/``targetReference``
        or ``grant_belief_id``/``grantBeliefId`` inside the scope's live
        signed decision beliefs.
        """
        body = _decision_body(request, fields)
        if "scope" not in body and "scopeId" not in body and self.scope:
            body["scope"] = self.scope
        if "scopeId" in body and "scope" not in body:
            body["scope"] = body["scopeId"]
        if "scope" in body and "scopeId" not in body:
            body["scopeId"] = body["scope"]
        return self._request("POST", "/v1/decisions/revoke", body)

    # -- transport -----------------------------------------------------------

    def _write_scope(self, scope_id: Optional[str], scope: Optional[str] = None) -> str:
        """Resolve the single concrete scope a mutation targets.

        Explicit ``scope_id``/``scope`` wins, then the client's pinned scope,
        then ``scope:private``. A wildcard or an array is a local, non-retryable
        error — a write never fans out across scopes (rule R5).
        """
        explicit = _singular_scope(scope_id)
        alias = _singular_scope(scope)
        if explicit is not None and alias is not None and explicit != alias:
            raise CortexScopeError(
                "pass either scope or scope_id, not both with different values",
                code="invalid_request",
            )
        chosen = explicit if explicit is not None else alias
        if chosen == ALL_SCOPES_WILDCARD:
            raise CortexScopeError(
                "writes require exactly one concrete scope; '*' is read-only",
                code="invalid_request",
            )
        return chosen or self._pinned_scope or DEFAULT_SCOPE_ID

    def _read_scope(
        self,
        scope: Optional[str],
        scope_ids: Any = None,
        scope_id: Optional[str] = None,
    ) -> "tuple[Optional[str], Any]":
        """Resolve a read's scope parameters, applying the pinned default."""
        key, value = _resolve_read_scope(scope, scope_ids, scope_id)
        if key is None and self._pinned_scope:
            return ("scope", self._pinned_scope)
        return (key, value)

    def _apply_read_scope(
        self,
        params: Dict[str, Any],
        scope: Optional[str],
        scope_ids: Any = None,
        scope_id: Optional[str] = None,
    ) -> None:
        """Encode a resolved read scope as query parameters (``scope``/``scopes``)."""
        key, value = self._read_scope(scope, scope_ids, scope_id)
        if key == "scopeIds":
            if value == ALL_SCOPES_WILDCARD:
                params["scope"] = ALL_SCOPES_WILDCARD
            else:
                params["scopes"] = ",".join(value)
        elif key == "scope":
            params["scope"] = value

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
            finally:
                try:
                    exc.close()
                except Exception:  # pragma: no cover - defensive
                    pass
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


_SCOPE_PATCH_ALIASES = {
    "minDistinctPrincipals": "min_distinct_principals",
    "minDistinctEvidenceRoots": "min_distinct_evidence_roots",
    "requireHumanApproval": "require_human_approval",
    "allowedModels": "allowed_models",
    "allowedEndpoints": "allowed_endpoints",
    "resolutionPolicies": "resolution_policies",
    "resolutionRegisters": "resolution_registers",
}

_IMPACT_KEY_ALIASES = {
    "preview_id": "previewId",
    "scope_id": "scopeId",
    "actor_id": "actorId",
    "producer_id": "producerId",
    "mutation_kind": "mutationKind",
    "mutation_id": "mutationId",
    "target_id": "targetId",
    "evidence_id": "evidenceId",
    "belief_id": "beliefId",
    "expected_revision": "expectedRevision",
    "expected_digest": "expectedDigest",
    "as_of_valid": "asOfValid",
    "as_of_recorded": "asOfRecorded",
    "valid_at": "validAt",
    "invalid_at": "invalidAt",
    "replacement_evidence_id": "replacementEvidenceId",
    "replacement_belief_id": "replacementBeliefId",
    "withdrawn_ids": "withdrawnIds",
    "replacement_ids": "replacementIds",
    "approver_id": "approverId",
    "content_hash": "contentHash",
}


_DECISION_KEY_ALIASES = {
    "scope_id": "scopeId",
    "evidence_id": "evidenceId",
    "valid_from": "validFrom",
    "valid_until": "validUntil",
    "valid_to": "validUntil",
    "target_reference": "targetReference",
    "grant_reference": "grantReference",
    "grant_belief_id": "grantBeliefId",
    "target_grant_id": "targetGrantId",
    "belief_id": "beliefId",
    "author_principal_id": "authorPrincipalId",
    "approver_id": "approverId",
    "approver_principal_id": "approverPrincipalId",
    "builder_model": "builderModel",
    "builder_endpoint": "builderEndpoint",
}


def _decision_body(
    request: Optional[Union[Mapping[str, Any], str]],
    fields: Mapping[str, Any],
) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    if isinstance(request, str):
        cleaned = _clean_id(request)
        if cleaned:
            out["scope"] = cleaned
    elif request is not None:
        if not isinstance(request, Mapping):
            raise CortexError("decision request must be a mapping", code="invalid_request")
        for key, value in request.items():
            if value is not None:
                out[_DECISION_KEY_ALIASES.get(str(key), str(key))] = value
    for key, value in fields.items():
        if value is None:
            continue
        out[_DECISION_KEY_ALIASES.get(str(key), str(key))] = value
    if "scopeId" in out and "scope" not in out:
        out["scope"] = out["scopeId"]
    elif "scope" in out and "scopeId" not in out:
        out["scopeId"] = out["scope"]
    return out


def _scope_patch_key(key: str) -> str:
    return _SCOPE_PATCH_ALIASES.get(key, key)


def _impact_fields(fields: Mapping[str, Any]) -> Dict[str, Any]:
    out: Dict[str, Any] = {}
    for key, value in fields.items():
        if value is None:
            continue
        out[_IMPACT_KEY_ALIASES.get(key, key)] = value
    return out


def _impact_body(
    request: Optional[Mapping[str, Any]],
    fields: Mapping[str, Any],
) -> Dict[str, Any]:
    if request is not None and not isinstance(request, Mapping):
        raise CortexError("impact request must be a mapping", code="invalid_request")
    out: Dict[str, Any] = {}
    for key, value in (request or {}).items():
        if value is not None:
            out[_IMPACT_KEY_ALIASES.get(str(key), str(key))] = value
    out.update(_impact_fields(fields))
    return out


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
