"""The ultra-clean five-verb memory surface over one Cortex profile scope.

``CortexProfile(client, "my-project")`` derives the deterministic scope
``scope:profile:my-project``, auto-creates it once, and hands back
``remember`` / ``ingest`` / ``recall`` / ``forget`` / ``list``.

The profile is a translation layer, never a second write path: evidence still
goes through ``record()``, beliefs through ``assert_belief()``, deletion
through ``forget()`` — so Ed25519 signing, the value-keyed tombstones and the
forget cascade keep their guarantees. ``remember()`` accepts no ``assertedBy``
and no ``integrity`` field, and strips those keys out of ``metadata``, so a
caller can forge neither a principal nor a trust level.

Example::

    from cortex_memory import CortexClient

    profile = CortexClient().profile("my-project")
    profile.remember("Deploys run on Fridays.", claim_key="deploy.day")
    hit = profile.recall("deploy cadence")
    print(hit["status"], hit["fenced_context"])
"""

from __future__ import annotations

import hashlib
import threading
import unicodedata
from datetime import datetime, timezone
from typing import Any, Dict, List, Mapping, Optional, Sequence

from .client import CortexClient, CortexError, validate_forget_reason
from .restrictions import UNSET
from .typed_models import _select_proof_response, recall_proof_fields

__all__ = [
    "CortexProfile",
    "PROFILE_SCOPE_PREFIX",
    "RESERVED_METADATA_KEYS",
    "as_profile",
    "normalize_recall",
    "profile_scope_id",
    "recall_for_tool",
    "sanitize_profile_name",
]

#: Prefix every profile scope id starts with.
PROFILE_SCOPE_PREFIX = "scope:profile:"

MAX_SLUG_LENGTH = 64
MAX_QUOTE_LENGTH = 240
SESSION_CHUNK_PROBE_LIMIT = 50

#: Provenance/trust keys a caller must never smuggle in through metadata.
#: ``record()`` decides the principal and the trust level itself, and the
#: engine owns decision screening; anything supplied here is a forgery vector.
RESERVED_METADATA_KEYS = (
    "assertedBy",
    "asserted_by",
    "integrity",
    "standing",
    "decisionScreening",
    "decision_screening",
    "approvedByHuman",
    "approved_by_human",
)

#: Stripping is case-insensitive, so ``"AssertedBy"``/``"INTEGRITY"`` are gone too.
_RESERVED_METADATA_KEYS_LOWER = frozenset(key.lower() for key in RESERVED_METADATA_KEYS)

_ALLOWED_ROLES = ("user", "assistant", "system")
_MAX_DATE_MS = 8.64e15


def sanitize_profile_name(name: str) -> str:
    """Deterministically sanitize a profile name into a scope-id-safe slug.

    ``"My Project!"`` becomes ``my-project``; an all-symbol name still yields a
    stable ``profile-<hash8>`` slug instead of an empty scope id.
    """
    raw = str(name or "").strip().lower()
    ascii_raw = unicodedata.normalize("NFKD", raw).encode("ascii", "ignore").decode("ascii")
    slug_chars: List[str] = []
    for char in ascii_raw:
        if char.isalnum() or char in "._-":
            slug_chars.append(char)
        else:
            slug_chars.append("-")
    slug = "".join(slug_chars)
    for token in ("--", "..", "._", "_-", "-.", "__"):
        while token in slug:
            slug = slug.replace(token, "-")
    slug = slug.strip("._-")[:MAX_SLUG_LENGTH].strip("._-")
    if slug:
        return slug
    digest = hashlib.sha256(raw.encode("utf-8")).hexdigest()[:8]
    return f"profile-{digest}"


def profile_scope_id(name: str) -> str:
    """The deterministic scope id for a profile name."""
    return f"{PROFILE_SCOPE_PREFIX}{sanitize_profile_name(name)}"


# ---------------------------------------------------------------------------
# Payload helpers
# ---------------------------------------------------------------------------


def _field(source: Any, *names: str) -> Any:
    """First present value among ``names`` on a mapping or an object."""
    if isinstance(source, Mapping):
        for name in names:
            if name in source and source[name] is not None:
                return source[name]
        return None
    for name in names:
        value = getattr(source, name, None)
        if value is not None:
            return value
    return None


def _text_field(source: Any, *names: str) -> str:
    return str(_field(source, *names) or "").strip()


def _payload_id(payload: Mapping[str, Any], nested: str, *keys: str) -> str:
    """Resolve an id from a daemon payload, tolerating both alias families."""
    for key in keys:
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    child = payload.get(nested)
    if isinstance(child, Mapping):
        for key in keys:
            value = child.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return ""


def evidence_id_of(payload: Mapping[str, Any]) -> str:
    """Evidence id from a ``/v1/record`` payload (any alias family)."""
    return _payload_id(payload, "evidence", "evidenceId", "evidence_id", "id")


def belief_id_of(payload: Mapping[str, Any]) -> str:
    """Belief id from a ``/v1/assert`` payload (any alias family)."""
    return _payload_id(payload, "belief", "beliefId", "belief_id", "id")


def _documents(payload: Mapping[str, Any]) -> List[Dict[str, Any]]:
    documents = payload.get("documents")
    if not isinstance(documents, list):
        return []
    return [dict(item) for item in documents if isinstance(item, Mapping)]


def normalize_recall(payload: Mapping[str, Any]) -> Dict[str, Any]:
    """Normalize a ``/v1/recall`` payload into the profile-shaped result.

    Returns ``{"status", "items", "texts", "fenced_context", "stats", "raw"}``
    plus ``abstention_reason`` when the daemon reported one, and the additive
    proof fields ``clarification_needed``, ``living_blocks`` and
    ``legacy_server_mode``. ``"nothing_known"`` is preserved verbatim and never
    upgraded to an invented answer.
    """
    source = payload if isinstance(payload, Mapping) else {}
    selected = _select_proof_response(source)
    items = selected.get("items")
    item_list: List[Dict[str, Any]] = (
        [dict(item) for item in items if isinstance(item, Mapping)]
        if isinstance(items, list)
        else []
    )
    status = _text_field(selected, "status") or ("ok" if item_list else "nothing_known")
    abstention = _text_field(selected, "abstentionReason", "abstention_reason")
    result: Dict[str, Any] = {
        "status": status,
        "items": item_list,
        "texts": [_text_field(item, "content") for item in item_list],
        "fenced_context": _field(selected, "fencedContext", "fenced_context") or "",
        "stats": selected.get("stats") if isinstance(selected.get("stats"), Mapping) else {},
        "raw": payload,
    }
    if abstention:
        result["abstention_reason"] = abstention
    if isinstance(selected.get("resolution"), Mapping):
        result["resolution"] = dict(selected["resolution"])
    for key in (
        "resolutionSubject",
        "resolutionCandidateIds",
        "resolutionTelemetry",
        "recallRestrictions",
        "timeInterpretation",
    ):
        if selected.get(key) is not None:
            result[key] = selected[key]
    clarification_needed, living_blocks, legacy_server_mode = recall_proof_fields(source)
    result["clarification_needed"] = clarification_needed
    result["living_blocks"] = living_blocks
    result["legacy_server_mode"] = legacy_server_mode
    return result


def recall_for_tool(
    profile: "CortexProfile",
    topic: str,
    *,
    k: int,
    max_tokens: Optional[int] = None,
    rerank: Optional[bool] = None,
    scope_ids: Any = None,
    **restrictions: Any,
) -> Dict[str, Any]:
    """Recall through a profile, widening only when ``scope_ids`` is given.

    Without ``scope_ids`` the call stays strictly pinned to the profile's own
    scope. With ``scope_ids`` (a list of scope ids, a comma-separated string or
    ``"*"``) it goes through the client's multi-scope read and the profile scope
    is *not* silently added — the caller asked for exactly those scopes. Any
    read-restriction keyword arguments are forwarded through the same decoder.
    """
    if scope_ids is None:
        return profile.recall(
            topic, k=k, max_tokens=max_tokens, rerank=rerank, **restrictions
        )
    payload = profile.client.recall(
        topic,
        scope_ids=scope_ids,
        k=k,
        max_tokens=max_tokens,
        rerank=rerank,
        **restrictions,
    )
    return normalize_recall(payload)


def _profile_restriction_kwargs(
    *,
    as_of_recorded: Any = UNSET,
    page_slug: Any = UNSET,
    reference_time: Any = UNSET,
    time_zone: Any = UNSET,
    event_interval: Any = UNSET,
    labels: Any = UNSET,
    source_context_tokens: Any = UNSET,
    asOfRecorded: Any = UNSET,
    pageSlug: Any = UNSET,
    referenceTime: Any = UNSET,
    timeZone: Any = UNSET,
    eventInterval: Any = UNSET,
    sourceContextTokens: Any = UNSET,
) -> Dict[str, Any]:
    values = {
        "as_of_recorded": as_of_recorded,
        "page_slug": page_slug,
        "reference_time": reference_time,
        "time_zone": time_zone,
        "event_interval": event_interval,
        "labels": labels,
        "source_context_tokens": source_context_tokens,
        "asOfRecorded": asOfRecorded,
        "pageSlug": pageSlug,
        "referenceTime": referenceTime,
        "timeZone": timeZone,
        "eventInterval": eventInterval,
        "sourceContextTokens": sourceContextTokens,
    }
    return {key: value for key, value in values.items() if value is not UNSET}


def _iso_from_ms(stamp: float) -> str:
    return (
        datetime.fromtimestamp(stamp / 1000.0, tz=timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


# ---------------------------------------------------------------------------
# Profile
# ---------------------------------------------------------------------------


class CortexProfile:
    """Durable-by-scope memory facade with exactly five verbs.

    Construct it with ``client.profile("my-project")`` (or
    ``CortexProfile(client, "my-project")``). The scope is created lazily on
    the first call and only once; a transient failure does not poison the
    profile for later calls.
    """

    def __init__(self, client: CortexClient, name: str, *, scope_id: Optional[str] = None) -> None:
        label = str(name or "").strip()
        if not label:
            raise CortexError("profile name must be non-empty", code="invalid_request")
        self.client = client
        self.name = label
        self.scope_id = str(scope_id or "").strip() or profile_scope_id(label)
        self._scope_ready = False
        self._scope_lock = threading.Lock()

    def __repr__(self) -> str:
        return f"CortexProfile(name={self.name!r}, scope_id={self.scope_id!r})"

    # -- writes --------------------------------------------------------------

    def remember(
        self,
        content: str,
        *,
        title: Optional[str] = None,
        source_uri: Optional[str] = None,
        claim_key: Optional[str] = None,
        valid_at: Any = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> Dict[str, Any]:
        """Record one durable memory; optionally assert a quote-backed belief.

        Only known fields are forwarded, and reserved provenance keys (matched
        case-insensitively) are stripped out of ``metadata``, so
        ``assertedBy``/``integrity`` can never arrive from a caller. With
        ``claim_key`` the call also asserts a belief whose quote is the verbatim
        evidence prefix, so the derivation is provable rather than asserted.
        """
        self._ensure_scope()
        text = str(content or "")
        if not text.strip():
            raise CortexError("remember requires non-empty content", code="profile.empty_content")

        clean_metadata: Dict[str, Any] = {
            key: value
            for key, value in dict(metadata or {}).items()
            if str(key).lower() not in _RESERVED_METADATA_KEYS_LOWER
        }
        if title is not None and str(title).strip():
            clean_metadata["title"] = str(title).strip()

        evidence = self.client.record(
            text,
            scope_id=self.scope_id,
            source_uri=source_uri,
            valid_at=valid_at,
            metadata=clean_metadata or None,
        )
        evidence_id = evidence_id_of(evidence)
        result: Dict[str, Any] = {"evidence_id": evidence_id, "evidence": evidence}

        key = str(claim_key or "").strip()
        if key:
            belief = self.client.assert_belief(
                key,
                text,
                derived_from=[evidence_id] if evidence_id else [],
                quotes=[text[:MAX_QUOTE_LENGTH]],
                scope_id=self.scope_id,
                valid_at=valid_at,
            )
            result["belief"] = belief
            result["belief_id"] = belief_id_of(belief)
        return result

    def ingest(
        self,
        messages: Sequence[Mapping[str, Any]],
        *,
        session_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Record a conversation transcript as one deterministic session document.

        The rendered transcript depends only on the messages, so replaying the
        same conversation addresses the same evidence row and
        ``deduplicated`` reports it honestly.
        """
        self._ensure_scope()
        normalized = self._normalize_messages(messages)
        transcript = "\n".join(self._format_message(message) for message in normalized)
        transcript_hash = hashlib.sha256(transcript.encode("utf-8")).hexdigest()
        requested = str(session_id or "").strip()
        session = requested or f"session-{transcript_hash[:16]}"
        source_uri = f"session://{session}"

        before = self._count_session_chunks(source_uri)
        evidence = self.client.record(
            transcript,
            scope_id=self.scope_id,
            source_uri=source_uri,
            source_class="conversation",
            metadata={
                "kind": "conversation",
                "sessionId": session,
                "messageCount": len(normalized),
                "transcriptHash": transcript_hash,
            },
        )
        after = self._count_session_chunks(source_uri)
        return {
            "evidence_id": evidence_id_of(evidence),
            "session_id": session,
            "source_uri": source_uri,
            "message_count": len(normalized),
            "deduplicated": after <= before,
        }

    def forget(
        self,
        *,
        reason: str,
        value: Optional[str] = None,
        evidence_id: Optional[str] = None,
        belief_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Retract one memory through the tombstone + cascade path."""
        self._ensure_scope()
        text = validate_forget_reason(reason)
        if value is None and not str(evidence_id or "").strip() and not str(belief_id or "").strip():
            raise CortexError(
                "forget requires a value, evidence_id or belief_id",
                code="forget.empty_target",
            )
        return self.client.forget(
            reason=text,
            value=value,
            evidence_id=evidence_id,
            belief_id=belief_id,
            scope_id=self.scope_id,
        )

    # -- reads ---------------------------------------------------------------

    def recall(
        self,
        query: str,
        *,
        budget: Optional[str] = None,
        k: Optional[int] = None,
        max_tokens: Optional[int] = None,
        rerank: Optional[bool] = None,
        as_of_valid: Any = None,
        as_of_recorded: Any = UNSET,
        include_history: Optional[bool] = None,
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
        """Recall from this profile scope, preserving ``nothing_known`` verbatim.

        A profile is **one named scope**, so the recall is strictly pinned to
        ``self.scope_id``: it never widens to the client's other scopes even when
        the client is unpinned. ``budget`` is the ergonomic ``low|mid|high``
        preset (explicit ``k`` / ``max_tokens`` / ``rerank`` win). All seven
        read restrictions are forwarded through the client's one decoder and
        receipt check. Returns ``{"status", "items", "texts", "fenced_context",
        "abstention_reason", "stats", "raw"}``; ``status == "nothing_known"`` is
        never upgraded to an invented answer.
        """
        self._ensure_scope()
        params: Dict[str, Any] = {
            "k": k,
            "max_tokens": max_tokens,
            "rerank": rerank,
        }
        if budget is not None:
            from .async_client import resolve_budget  # lazy: avoids import cycle

            params = resolve_budget(
                budget,
                k=k,
                max_tokens=max_tokens,
                rerank=rerank,
            )
        restrictions = _profile_restriction_kwargs(
            as_of_recorded=as_of_recorded,
            page_slug=page_slug,
            reference_time=reference_time,
            time_zone=time_zone,
            event_interval=event_interval,
            labels=labels,
            source_context_tokens=source_context_tokens,
            asOfRecorded=asOfRecorded,
            pageSlug=pageSlug,
            referenceTime=referenceTime,
            timeZone=timeZone,
            eventInterval=eventInterval,
            sourceContextTokens=sourceContextTokens,
        )
        payload = self.client.recall(
            str(query or ""),
            scope=self.scope_id,
            k=params["k"],
            max_tokens=params["max_tokens"],
            rerank=params["rerank"],
            as_of_valid=as_of_valid,
            include_history=include_history,
            recall_restrictions=recall_restrictions,
            **restrictions,
        )
        return normalize_recall(payload)

    # -- learning profile / staged events ------------------------------------

    def configure_learning(
        self,
        profile: Mapping[str, Any],
        *,
        dry_run: Optional[bool] = None,
        expected_revision: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Preview or apply this profile scope's learning profile."""
        self._ensure_scope()
        return self.client.configure_learning(
            self.scope_id,
            profile,
            dry_run=dry_run,
            expected_revision=expected_revision,
        )

    def append_learning_events(
        self,
        events: Sequence[Mapping[str, Any]],
        *,
        session_id: Optional[str] = None,
        consent: Optional[bool] = None,
        purpose: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Stage final turn events in this profile scope."""
        self._ensure_scope()
        return self.client.append_learning_events(
            self.scope_id,
            events,
            session_id=session_id,
            consent=consent,
            purpose=purpose,
        )

    def promote_learning_event(
        self,
        *,
        session_id: Optional[str] = None,
        event_id: Optional[str] = None,
        revision: Optional[str] = None,
        consent: Optional[bool] = None,
    ) -> Dict[str, Any]:
        """Promote one staged event in this profile scope by reference."""
        self._ensure_scope()
        return self.client.promote_learning_event(
            self.scope_id,
            session_id=session_id,
            event_id=event_id,
            revision=revision,
            consent=consent,
        )

    def list(
        self,
        *,
        q: Optional[str] = None,
        limit: Optional[int] = None,
        offset: Optional[int] = None,
    ) -> Dict[str, Any]:
        """List this profile's source documents, paginated and searchable."""
        self._ensure_scope()
        payload = self.client.list_documents(
            scope=self.scope_id,
            q=q,
            limit=limit,
            offset=offset,
        )
        documents = _documents(payload)
        return {
            "scope_id": _text_field(payload, "scopeId", "scope_id") or self.scope_id,
            "documents": documents,
            "total": int(payload.get("total") or len(documents)),
            "limit": int(payload.get("limit") or (limit if limit is not None else len(documents))),
            "offset": int(payload.get("offset") or (offset if offset is not None else 0)),
            "coverage": payload.get("coverage")
            if isinstance(payload.get("coverage"), Mapping)
            else {},
            "raw": payload,
        }

    # -- internals -----------------------------------------------------------

    def _ensure_scope(self) -> None:
        """Create the deterministic scope exactly once (idempotent on the daemon)."""
        if self._scope_ready:
            return
        with self._scope_lock:
            if self._scope_ready:
                return
            self.client.create_scope(self.scope_id, self.name, "private")
            self._scope_ready = True

    def _count_session_chunks(self, source_uri: str) -> int:
        page = self.client.list_documents(
            scope=self.scope_id,
            q=source_uri,
            limit=SESSION_CHUNK_PROBE_LIMIT,
        )
        for document in _documents(page):
            if _text_field(document, "sourceUri", "source_uri") == source_uri:
                try:
                    return int(document.get("chunkCount") or document.get("chunk_count") or 0)
                except (TypeError, ValueError):
                    return 0
        return 0

    @staticmethod
    def _normalize_messages(messages: Sequence[Mapping[str, Any]]) -> List[Dict[str, Any]]:
        if not messages:
            raise CortexError("ingest requires at least one message", code="profile.empty_ingest")
        normalized: List[Dict[str, Any]] = []
        for index, message in enumerate(messages):
            if not isinstance(message, Mapping):
                raise CortexError(
                    f"message {index} is not an object", code="profile.invalid_message"
                )
            role = str(message.get("role") or "").strip()
            if role not in _ALLOWED_ROLES:
                raise CortexError(
                    f"message {index} has an invalid role", code="profile.invalid_message"
                )
            content = message.get("content")
            if not isinstance(content, str) or not content.strip():
                raise CortexError(
                    f"message {index} has empty content", code="profile.invalid_message"
                )
            entry: Dict[str, Any] = {"role": role, "content": content}
            if message.get("timestamp") is not None:
                stamp = message.get("timestamp")
                if (
                    isinstance(stamp, bool)
                    or not isinstance(stamp, (int, float))
                    or abs(float(stamp)) > _MAX_DATE_MS
                ):
                    raise CortexError(
                        f"message {index} has an invalid timestamp", code="invalid_request"
                    )
                entry["timestamp"] = float(stamp)
            normalized.append(entry)
        return normalized

    @staticmethod
    def _format_message(message: Mapping[str, Any]) -> str:
        stamp = message.get("timestamp")
        prefix = f"[{_iso_from_ms(float(stamp))}] " if stamp is not None else ""
        return f"{prefix}{message['role']}: {message['content']}"


def as_profile(target: Any, *, scope_id: Optional[str] = None) -> CortexProfile:
    """Normalize a profile or a plain client into a :class:`CortexProfile`.

    A profile is returned unchanged unless another ``scope_id`` is requested;
    a client becomes a non-owning view at ``scope_id`` (its own default scope
    when omitted).
    """
    if isinstance(target, CortexProfile):
        if scope_id is None or scope_id == target.scope_id:
            return target
        return CortexProfile(target.client, scope_id, scope_id=scope_id)
    if isinstance(target, CortexClient):
        identifier = str(scope_id or target.scope_id).strip()
        if identifier.startswith(PROFILE_SCOPE_PREFIX):
            name = identifier[len(PROFILE_SCOPE_PREFIX):]
        else:
            name = identifier.split(":")[-1] or identifier
        return CortexProfile(target, name or identifier, scope_id=identifier)
    raise CortexError(
        "target must be a CortexProfile or a CortexClient",
        code="invalid_options",
    )
