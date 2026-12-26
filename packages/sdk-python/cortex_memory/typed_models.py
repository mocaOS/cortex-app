"""Frozen, zero-dependency typed models for Cortex v2 responses.

Every model is a standard-library :func:`dataclasses.dataclass` with
``frozen=True``. ``from_dict`` accepts both the daemon's camelCase ``/v1/*``
wire payloads and the snake_case profile-normalized payloads; unknown fields
are retained losslessly in ``extra`` and ``to_dict(wire=True)`` returns the
exact mapping the daemon sent.

The recall model never upgrades an abstention: ``status`` is preserved
verbatim (``"ok"`` / ``"nothing_known"`` / ``"unsupported"``),
``abstention_reason`` and verbatim ``fenced_context`` survive, every item
keeps ``instruction: false``, citations, standing and locators, and the
optional ``cortex/resolution@1`` result keeps its state, basis, alternatives,
missing list, conclusion and ``instruction: false`` flag.
"""

from __future__ import annotations

import copy
import json
from dataclasses import dataclass, field
from typing import Any, Dict, Mapping, Optional, Tuple

from .client import RESOLUTION_SCHEMA, format_evidence_locator

__all__ = [
    "RecallCitation",
    "RecallItemModel",
    "RecallStatsModel",
    "ResolutionModel",
    "RecallResultModel",
    "RecordResultModel",
    "AssertResultModel",
    "ForgetResultModel",
    "ImpactPreviewModel",
]


# ---------------------------------------------------------------------------
# Coercion helpers (stdlib only)
# ---------------------------------------------------------------------------


def _mapping(payload: Any, model_name: str) -> Dict[str, Any]:
    if isinstance(payload, Mapping):
        return dict(payload)
    raise TypeError(f"{model_name}.from_dict expects a mapping, got {type(payload).__name__}")


def _first(source: Mapping[str, Any], *keys: str, default: Any = None) -> Any:
    for key in keys:
        if key in source and source[key] is not None:
            return source[key]
    return default


def _text(source: Mapping[str, Any], *keys: str, default: str = "") -> str:
    value = _first(source, *keys)
    if value is None:
        return default
    return value if isinstance(value, str) else str(value)


def _opt_text(source: Mapping[str, Any], *keys: str) -> Optional[str]:
    value = _first(source, *keys)
    if value is None:
        return None
    return value if isinstance(value, str) else str(value)


def _non_empty_text(source: Mapping[str, Any], *keys: str) -> Optional[str]:
    value = _first(source, *keys)
    return value if isinstance(value, str) and len(value) > 0 else None


def _first_own_pair(
    source: Mapping[str, Any], camel: str, snake: str
) -> Tuple[bool, Any]:
    if camel in source:
        return True, source[camel]
    if snake in source:
        return True, source[snake]
    return False, None


_RECALL_SHAPE_KEYS = (
    "status",
    "items",
    "citations",
    "clarificationNeeded",
    "clarification_needed",
    "livingBlocks",
    "living_blocks",
)
_PROOF_PRESENCE_KEYS = (
    "clarificationNeeded",
    "clarification_needed",
    "livingBlocks",
    "living_blocks",
)


def _select_proof_response(payload: Any) -> Dict[str, Any]:
    if not isinstance(payload, Mapping):
        return {}
    structured = payload.get("structuredContent")
    if isinstance(structured, Mapping):
        return dict(structured)
    if any(key in payload for key in _RECALL_SHAPE_KEYS):
        return dict(payload)
    for key in ("recall", "result", "data"):
        nested = payload.get(key)
        if isinstance(nested, Mapping):
            return dict(nested)
    return dict(payload)


def _raw_citation_records(response: Mapping[str, Any]) -> list:
    records: list = []
    top = response.get("citations")
    if isinstance(top, (list, tuple)):
        for entry in top:
            if isinstance(entry, Mapping):
                records.append(entry)
    items = response.get("items")
    if isinstance(items, (list, tuple)):
        for item in items:
            if isinstance(item, Mapping):
                citations = item.get("citations")
                if isinstance(citations, (list, tuple)):
                    for entry in citations:
                        if isinstance(entry, Mapping):
                            records.append(entry)
    return records


def _proof_fields_from_source(
    source: Mapping[str, Any],
) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]], bool]:
    found, raw_clarification = _first_own_pair(
        source, "clarificationNeeded", "clarification_needed"
    )
    if not found or raw_clarification is None:
        explanation = source.get("explanation")
        if isinstance(explanation, Mapping):
            inner_found, inner_value = _first_own_pair(
                explanation, "clarificationNeeded", "clarification_needed"
            )
            raw_clarification = inner_value if inner_found and inner_value is not None else None
        else:
            raw_clarification = None
    clarification_needed = (
        copy.deepcopy(dict(raw_clarification))
        if isinstance(raw_clarification, Mapping)
        else None
    )

    _, raw_living = _first_own_pair(source, "livingBlocks", "living_blocks")
    living_blocks = (
        copy.deepcopy(dict(raw_living))
        if isinstance(raw_living, Mapping)
        else None
    )

    has_proof_key = any(key in source for key in _PROOF_PRESENCE_KEYS)
    has_verified_key = any(
        ("verifiedAt" in citation) or ("verified_at" in citation)
        for citation in _raw_citation_records(source)
    )
    legacy_server_mode = not (has_proof_key or has_verified_key)
    return clarification_needed, living_blocks, legacy_server_mode


def recall_proof_fields(
    payload: Any,
) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]], bool]:
    """Return (clarification_needed, living_blocks, legacy_server_mode)."""
    if not isinstance(payload, Mapping):
        return None, None, True
    source = _select_proof_response(payload)
    clarification_needed, living_blocks, computed_legacy = _proof_fields_from_source(source)
    explicit = _opt_bool(_first(source, "legacyServerMode", "legacy_server_mode"))
    if explicit is None:
        explicit = _opt_bool(_first(payload, "legacyServerMode", "legacy_server_mode"))
    legacy_server_mode = explicit if explicit is not None else computed_legacy
    return clarification_needed, living_blocks, legacy_server_mode


def _as_bool(value: Any, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    return bool(value)


def _opt_bool(value: Any) -> Optional[bool]:
    if isinstance(value, bool):
        return value
    return None


def _as_int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool) or value is None:
        return default
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value)
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _opt_int(value: Any) -> Optional[int]:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float):
        return int(value)
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _as_float(value: Any, default: float = 0.0) -> float:
    if isinstance(value, bool) or value is None:
        return default
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def _opt_float(value: Any) -> Optional[float]:
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _str_tuple(value: Any) -> Tuple[str, ...]:
    if value is None:
        return ()
    if isinstance(value, str):
        return (value,) if value else ()
    if isinstance(value, (list, tuple, set, frozenset)):
        return tuple(item if isinstance(item, str) else str(item) for item in value)
    return (str(value),)


def _any_tuple(value: Any) -> Tuple[Any, ...]:
    if value is None:
        return ()
    if isinstance(value, (list, tuple)):
        return tuple(copy.deepcopy(item) for item in value)
    return (copy.deepcopy(value),)


def _map_tuple(value: Any) -> Tuple[Mapping[str, Any], ...]:
    if not isinstance(value, (list, tuple)):
        return ()
    return tuple(copy.deepcopy(dict(item)) for item in value if isinstance(item, Mapping))


def _mapping_copy(value: Any) -> Optional[Dict[str, Any]]:
    if isinstance(value, Mapping):
        return copy.deepcopy(dict(value))
    return None


def _extras(source: Mapping[str, Any], known: frozenset) -> Dict[str, Any]:
    return {
        key: copy.deepcopy(value)
        for key, value in source.items()
        if key not in known
    }


def _merge_extras(out: Dict[str, Any], extra: Mapping[str, Any]) -> Dict[str, Any]:
    for key, value in extra.items():
        if key not in out:
            out[key] = copy.deepcopy(value)
    return out


def _wire_or(raw: Mapping[str, Any]) -> Optional[Dict[str, Any]]:
    return copy.deepcopy(dict(raw)) if raw else None


# ---------------------------------------------------------------------------
# RecallCitation
# ---------------------------------------------------------------------------

_CITATION_KEYS = frozenset(
    {
        "evidenceId",
        "evidence_id",
        "id",
        "contentHash",
        "content_hash",
        "quote_digest",
        "quoteDigest",
        "digest",
        "quote",
        "sourceUri",
        "source_uri",
        "locator",
        "locatorLabel",
        "locator_label",
        "scopeId",
        "scope_id",
        "beliefId",
        "belief_id",
        "approvalAuditHash",
        "approval_audit_hash",
        "sourceClass",
        "source_class",
        "verifiedAt",
        "verified_at",
        "offset",
        "offsets",
    }
)


@dataclass(frozen=True)
class RecallCitation:
    """One verbatim evidence citation attached to a recall item or resolution."""

    evidence_id: str = ""
    content_hash: str = ""
    quote_digest: Optional[str] = None
    quote: str = ""
    source_uri: Optional[str] = None
    locator: Optional[Mapping[str, Any]] = None
    locator_label: Optional[str] = None
    scope_id: Optional[str] = None
    belief_id: Optional[str] = None
    approval_audit_hash: Optional[str] = None
    source_class: Optional[str] = None
    verified_at: Optional[Any] = None
    offset: Optional[Any] = None
    extra: Mapping[str, Any] = field(default_factory=dict, repr=False)
    _raw: Mapping[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @classmethod
    def from_dict(cls, payload: Any) -> "RecallCitation":
        if isinstance(payload, cls):
            return payload
        source = _mapping(payload, "RecallCitation")
        raw_quote = _first(source, "quote")
        quote = "" if raw_quote is None else (raw_quote if isinstance(raw_quote, str) else str(raw_quote))
        locator = _mapping_copy(_first(source, "locator"))
        label = _opt_text(source, "locator_label", "locatorLabel")
        if label is None and locator:
            derived = format_evidence_locator(locator)
            label = derived if derived != "document" else None
        return cls(
            evidence_id=_text(source, "evidenceId", "evidence_id", "id"),
            content_hash=_text(
                source, "contentHash", "content_hash", "quote_digest", "quoteDigest", "digest"
            ),
            quote_digest=_non_empty_text(source, "quoteDigest", "quote_digest"),
            quote=quote,
            source_uri=_opt_text(source, "sourceUri", "source_uri"),
            locator=locator,
            locator_label=label,
            scope_id=_opt_text(source, "scopeId", "scope_id"),
            belief_id=_opt_text(source, "beliefId", "belief_id"),
            approval_audit_hash=_opt_text(source, "approvalAuditHash", "approval_audit_hash"),
            source_class=_opt_text(source, "sourceClass", "source_class"),
            verified_at=copy.deepcopy(_first(source, "verifiedAt", "verified_at")),
            offset=copy.deepcopy(_first(source, "offset", "offsets")),
            extra=_extras(source, _CITATION_KEYS),
            _raw=copy.deepcopy(source),
        )

    def to_dict(self, wire: bool = False) -> Dict[str, Any]:
        if wire:
            raw = _wire_or(self._raw)
            if raw is not None:
                return raw
        out: Dict[str, Any] = {
            "evidence_id": self.evidence_id,
            "content_hash": self.content_hash,
            "quote": self.quote,
        }
        if self.quote_digest is not None:
            out["quote_digest"] = self.quote_digest
        if self.source_uri is not None:
            out["source_uri"] = self.source_uri
        if self.locator is not None:
            out["locator"] = copy.deepcopy(dict(self.locator))
        if self.locator_label is not None:
            out["locator_label"] = self.locator_label
        if self.scope_id is not None:
            out["scope_id"] = self.scope_id
        if self.belief_id is not None:
            out["belief_id"] = self.belief_id
        if self.approval_audit_hash is not None:
            out["approval_audit_hash"] = self.approval_audit_hash
        if self.source_class is not None:
            out["source_class"] = self.source_class
        if self.verified_at is not None:
            out["verified_at"] = copy.deepcopy(self.verified_at)
        if self.offset is not None:
            out["offset"] = copy.deepcopy(self.offset)
        return _merge_extras(out, self.extra)

    def to_wire_dict(self) -> Dict[str, Any]:
        return self.to_dict(wire=True)

    def as_dict(self) -> Dict[str, Any]:
        return self.to_dict()

    def to_json(self, wire: bool = False) -> str:
        return json.dumps(self.to_dict(wire=wire), ensure_ascii=False, sort_keys=True)

    @property
    def quoteDigest(self) -> Optional[str]:
        return self.quote_digest


# ---------------------------------------------------------------------------
# RecallItemModel
# ---------------------------------------------------------------------------

_ITEM_KEYS = frozenset(
    {
        "id",
        "type",
        "scopeId",
        "scope_id",
        "score",
        "content",
        "text",
        "instruction",
        "contentHash",
        "content_hash",
        "integrity",
        "integrity_level",
        "integrityLevel",
        "standing",
        "recordedAt",
        "recorded_at",
        "sourceUri",
        "source_uri",
        "kind",
        "claimKey",
        "claim_key",
        "validAt",
        "valid_at",
        "invalidAt",
        "invalid_at",
        "citations",
        "contestedAlternatives",
        "contested_alternatives",
        "derivedFrom",
        "derived_from",
        "locator",
        "locatorLabel",
        "locator_label",
    }
)


def _item_score(value: Any) -> float:
    if isinstance(value, Mapping):
        value = _first(value, "fused", "score", default=0.0)
    return _as_float(value, 0.0)


@dataclass(frozen=True)
class RecallItemModel:
    """One evidence or belief hit from recall, with citations and standing."""

    id: str = ""
    type: str = "evidence"
    scope_id: str = ""
    score: float = 0.0
    content: str = ""
    instruction: bool = False
    content_hash: str = ""
    integrity: Optional[str] = None
    standing: Optional[str] = None
    recorded_at: Optional[Any] = None
    source_uri: Optional[str] = None
    kind: Optional[str] = None
    claim_key: Optional[str] = None
    valid_at: Optional[Any] = None
    invalid_at: Optional[Any] = None
    citations: Tuple[RecallCitation, ...] = ()
    contested_alternatives: Tuple[Mapping[str, Any], ...] = ()
    derived_from: Tuple[str, ...] = ()
    locator: Optional[Mapping[str, Any]] = None
    locator_label: Optional[str] = None
    extra: Mapping[str, Any] = field(default_factory=dict, repr=False)
    _raw: Mapping[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @classmethod
    def from_dict(cls, payload: Any) -> "RecallItemModel":
        if isinstance(payload, cls):
            return payload
        source = _mapping(payload, "RecallItemModel")
        raw_citations = _first(source, "citations")
        citations: Tuple[RecallCitation, ...] = ()
        if isinstance(raw_citations, Mapping):
            citations = (RecallCitation.from_dict(raw_citations),)
        elif isinstance(raw_citations, (list, tuple)):
            citations = tuple(
                RecallCitation.from_dict(entry)
                if (isinstance(entry, Mapping) or isinstance(entry, RecallCitation))
                else RecallCitation(quote=str(entry))
                for entry in raw_citations
            )
        raw_derived = _first(source, "derivedFrom", "derived_from")
        derived = _str_tuple(raw_derived) if raw_derived is not None else ()
        locator = _mapping_copy(_first(source, "locator"))
        label = _opt_text(source, "locator_label", "locatorLabel")
        if label is None and locator:
            derived_label = format_evidence_locator(locator)
            label = derived_label if derived_label != "document" else None
        content = _first(source, "content", "text", default="")
        content_text = "" if content is None else (content if isinstance(content, str) else str(content))
        return cls(
            id=_text(source, "id", "evidenceId", "evidence_id"),
            type=_text(source, "type", default="evidence") or "evidence",
            scope_id=_text(source, "scopeId", "scope_id"),
            score=_item_score(_first(source, "score")),
            content=content_text,
            instruction=_as_bool(_first(source, "instruction"), False),
            content_hash=_text(source, "contentHash", "content_hash"),
            integrity=_opt_text(source, "integrity", "integrity_level", "integrityLevel"),
            standing=_opt_text(source, "standing"),
            recorded_at=copy.deepcopy(_first(source, "recordedAt", "recorded_at")),
            source_uri=_opt_text(source, "sourceUri", "source_uri"),
            kind=_opt_text(source, "kind"),
            claim_key=_opt_text(source, "claimKey", "claim_key"),
            valid_at=copy.deepcopy(_first(source, "validAt", "valid_at")),
            invalid_at=copy.deepcopy(_first(source, "invalidAt", "invalid_at")),
            citations=citations,
            contested_alternatives=_map_tuple(
                _first(source, "contestedAlternatives", "contested_alternatives")
            ),
            derived_from=derived,
            locator=locator,
            locator_label=label,
            extra=_extras(source, _ITEM_KEYS),
            _raw=copy.deepcopy(source),
        )

    def to_dict(self, wire: bool = False) -> Dict[str, Any]:
        if wire:
            raw = _wire_or(self._raw)
            if raw is not None:
                return raw
        out: Dict[str, Any] = {
            "id": self.id,
            "type": self.type,
            "scope_id": self.scope_id,
            "score": self.score,
            "content": self.content,
            "instruction": bool(self.instruction),
            "content_hash": self.content_hash,
        }
        if self.integrity is not None:
            out["integrity"] = self.integrity
        if self.standing is not None:
            out["standing"] = self.standing
        if self.recorded_at is not None:
            out["recorded_at"] = copy.deepcopy(self.recorded_at)
        if self.source_uri is not None:
            out["source_uri"] = self.source_uri
        if self.kind is not None:
            out["kind"] = self.kind
        if self.claim_key is not None:
            out["claim_key"] = self.claim_key
        if self.valid_at is not None:
            out["valid_at"] = copy.deepcopy(self.valid_at)
        if self.invalid_at is not None:
            out["invalid_at"] = copy.deepcopy(self.invalid_at)
        out["citations"] = [citation.to_dict() for citation in self.citations]
        if self.contested_alternatives:
            out["contested_alternatives"] = [
                copy.deepcopy(dict(entry)) for entry in self.contested_alternatives
            ]
        if self.derived_from:
            out["derived_from"] = list(self.derived_from)
        if self.locator is not None:
            out["locator"] = copy.deepcopy(dict(self.locator))
        if self.locator_label is not None:
            out["locator_label"] = self.locator_label
        return _merge_extras(out, self.extra)

    def to_wire_dict(self) -> Dict[str, Any]:
        return self.to_dict(wire=True)

    def as_dict(self) -> Dict[str, Any]:
        return self.to_dict()

    @property
    def citations_count(self) -> int:
        return len(self.citations)


# ---------------------------------------------------------------------------
# RecallStatsModel
# ---------------------------------------------------------------------------

_STATS_KEYS = frozenset(
    {
        "scopeId",
        "scope_id",
        "query",
        "k",
        "returned",
        "fusedCandidates",
        "fused_candidates",
        "abstained",
        "abstentionReason",
        "abstention_reason",
        "abstain_reason",
        "abstainReason",
        "elapsedMs",
        "elapsed_ms",
        "reranked",
        "rerankMs",
        "rerank_ms",
        "scopesQueried",
        "scopes_queried",
        "scopesScreened",
        "scopes_screened",
        "crossScopeScoring",
        "cross_scope_scoring",
        "phases",
        "router",
        "traversal",
    }
)


@dataclass(frozen=True)
class RecallStatsModel:
    """Typed view of recall telemetry; every extra stat field is preserved."""

    scope_id: str = ""
    query: str = ""
    k: int = 0
    returned: int = 0
    fused_candidates: int = 0
    abstained: bool = False
    abstention_reason: Optional[str] = None
    elapsed_ms: float = 0.0
    reranked: Optional[bool] = None
    rerank_ms: Optional[float] = None
    scopes_queried: Tuple[str, ...] = ()
    scopes_screened: Optional[int] = None
    cross_scope_scoring: Optional[str] = None
    phases: Optional[Mapping[str, Any]] = None
    router: Optional[Mapping[str, Any]] = None
    traversal: Optional[Mapping[str, Any]] = None
    extra: Mapping[str, Any] = field(default_factory=dict, repr=False)
    _raw: Mapping[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @classmethod
    def from_dict(cls, payload: Any) -> "RecallStatsModel":
        if isinstance(payload, cls):
            return payload
        source = _mapping(payload, "RecallStatsModel")
        return cls(
            scope_id=_text(source, "scopeId", "scope_id"),
            query=_text(source, "query"),
            k=_as_int(_first(source, "k"), 0),
            returned=_as_int(_first(source, "returned"), 0),
            fused_candidates=_as_int(
                _first(source, "fusedCandidates", "fused_candidates"), 0
            ),
            abstained=_as_bool(_first(source, "abstained"), False),
            abstention_reason=_opt_text(
                source, "abstentionReason", "abstention_reason", "abstain_reason", "abstainReason"
            ),
            elapsed_ms=_as_float(_first(source, "elapsedMs", "elapsed_ms"), 0.0),
            reranked=_opt_bool(_first(source, "reranked")),
            rerank_ms=_opt_float(_first(source, "rerankMs", "rerank_ms")),
            scopes_queried=_str_tuple(_first(source, "scopesQueried", "scopes_queried")),
            scopes_screened=_opt_int(_first(source, "scopesScreened", "scopes_screened")),
            cross_scope_scoring=_opt_text(
                source, "crossScopeScoring", "cross_scope_scoring"
            ),
            phases=_mapping_copy(_first(source, "phases")),
            router=_mapping_copy(_first(source, "router")),
            traversal=_mapping_copy(_first(source, "traversal")),
            extra=_extras(source, _STATS_KEYS),
            _raw=copy.deepcopy(source),
        )

    def to_dict(self, wire: bool = False) -> Dict[str, Any]:
        if wire:
            raw = _wire_or(self._raw)
            if raw is not None:
                return raw
        out: Dict[str, Any] = {
            "scope_id": self.scope_id,
            "query": self.query,
            "k": self.k,
            "returned": self.returned,
            "fused_candidates": self.fused_candidates,
            "abstained": self.abstained,
            "elapsed_ms": self.elapsed_ms,
        }
        if self.abstention_reason is not None:
            out["abstention_reason"] = self.abstention_reason
        if self.reranked is not None:
            out["reranked"] = self.reranked
        if self.rerank_ms is not None:
            out["rerank_ms"] = self.rerank_ms
        if self.scopes_queried:
            out["scopes_queried"] = list(self.scopes_queried)
        if self.scopes_screened is not None:
            out["scopes_screened"] = self.scopes_screened
        if self.cross_scope_scoring is not None:
            out["cross_scope_scoring"] = self.cross_scope_scoring
        if self.phases is not None:
            out["phases"] = copy.deepcopy(dict(self.phases))
        if self.router is not None:
            out["router"] = copy.deepcopy(dict(self.router))
        if self.traversal is not None:
            out["traversal"] = copy.deepcopy(dict(self.traversal))
        return _merge_extras(out, self.extra)

    def to_wire_dict(self) -> Dict[str, Any]:
        return self.to_dict(wire=True)

    def as_dict(self) -> Dict[str, Any]:
        return self.to_dict()


# ---------------------------------------------------------------------------
# ResolutionModel (cortex/resolution@1)
# ---------------------------------------------------------------------------

_RESOLUTION_KEYS = frozenset(
    {
        "schema",
        "state",
        "reason",
        "status",
        "feature",
        "supported",
        "supportedSchemas",
        "supported_schemas",
        "asOfValid",
        "as_of_valid",
        "asOfRecorded",
        "as_of_recorded",
        "policyRevision",
        "policy_revision",
        "coverage",
        "basis",
        "alternatives",
        "missing",
        "conclusion",
        "instruction",
        "subject",
    }
)


def _citation_tuple(value: Any) -> Tuple[RecallCitation, ...]:
    if isinstance(value, Mapping):
        return (RecallCitation.from_dict(value),)
    if isinstance(value, (list, tuple)):
        return tuple(
            RecallCitation.from_dict(entry)
            if (isinstance(entry, Mapping) or isinstance(entry, RecallCitation))
            else RecallCitation(quote=str(entry))
            for entry in value
        )
    return ()


@dataclass(frozen=True)
class ResolutionModel:
    """Lossless view of a ``cortex/resolution@1`` result or unsupported marker."""

    schema: str = RESOLUTION_SCHEMA
    state: Optional[str] = None
    reason: Optional[str] = None
    status: Optional[str] = None
    feature: Optional[str] = None
    supported: Optional[bool] = None
    supported_schemas: Tuple[str, ...] = ()
    as_of_valid: Optional[Any] = None
    as_of_recorded: Optional[Any] = None
    policy_revision: str = ""
    coverage: Optional[Mapping[str, Any]] = None
    basis: Tuple[RecallCitation, ...] = ()
    alternatives: Tuple[RecallCitation, ...] = ()
    missing: Tuple[str, ...] = ()
    conclusion: Optional[Mapping[str, Any]] = None
    instruction: bool = False
    subject: Optional[str] = None
    extra: Mapping[str, Any] = field(default_factory=dict, repr=False)
    _raw: Mapping[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @classmethod
    def from_dict(cls, payload: Any) -> "ResolutionModel":
        if isinstance(payload, cls):
            return payload
        source = _mapping(payload, "ResolutionModel")
        return cls(
            schema=_opt_text(source, "schema") or RESOLUTION_SCHEMA,
            state=_opt_text(source, "state"),
            reason=_opt_text(source, "reason"),
            status=_opt_text(source, "status"),
            feature=_opt_text(source, "feature"),
            supported=_opt_bool(_first(source, "supported")),
            supported_schemas=_str_tuple(
                _first(source, "supportedSchemas", "supported_schemas")
            ),
            as_of_valid=copy.deepcopy(_first(source, "asOfValid", "as_of_valid")),
            as_of_recorded=copy.deepcopy(
                _first(source, "asOfRecorded", "as_of_recorded")
            ),
            policy_revision=_text(source, "policyRevision", "policy_revision"),
            coverage=_mapping_copy(_first(source, "coverage")),
            basis=_citation_tuple(_first(source, "basis")),
            alternatives=_citation_tuple(_first(source, "alternatives")),
            missing=_str_tuple(_first(source, "missing")),
            conclusion=_mapping_copy(_first(source, "conclusion")),
            instruction=_as_bool(_first(source, "instruction"), False),
            subject=_opt_text(source, "subject"),
            extra=_extras(source, _RESOLUTION_KEYS),
            _raw=copy.deepcopy(source),
        )

    def to_dict(self, wire: bool = False) -> Dict[str, Any]:
        if wire:
            raw = _wire_or(self._raw)
            if raw is not None:
                return raw
        out: Dict[str, Any] = {
            "schema": self.schema,
            "instruction": bool(self.instruction),
            "basis": [citation.to_dict() for citation in self.basis],
            "alternatives": [citation.to_dict() for citation in self.alternatives],
            "missing": list(self.missing),
        }
        if self.state is not None:
            out["state"] = self.state
        if self.reason is not None:
            out["reason"] = self.reason
        if self.status is not None:
            out["status"] = self.status
        if self.feature is not None:
            out["feature"] = self.feature
        if self.supported is not None:
            out["supported"] = self.supported
        if self.supported_schemas:
            out["supported_schemas"] = list(self.supported_schemas)
        if self.as_of_valid is not None:
            out["as_of_valid"] = copy.deepcopy(self.as_of_valid)
        if self.as_of_recorded is not None:
            out["as_of_recorded"] = copy.deepcopy(self.as_of_recorded)
        if self.policy_revision:
            out["policy_revision"] = self.policy_revision
        if self.coverage is not None:
            out["coverage"] = copy.deepcopy(dict(self.coverage))
        if self.conclusion is not None:
            out["conclusion"] = copy.deepcopy(dict(self.conclusion))
        if self.subject is not None:
            out["subject"] = self.subject
        return _merge_extras(out, self.extra)

    def to_wire_dict(self) -> Dict[str, Any]:
        return self.to_dict(wire=True)

    def as_dict(self) -> Dict[str, Any]:
        return self.to_dict()

    @property
    def policyRevision(self) -> str:  # camelCase alias for wire readers
        return self.policy_revision

    @property
    def is_supported(self) -> bool:
        return self.state == "supported" and self.instruction is False


# ---------------------------------------------------------------------------
# RecallResultModel
# ---------------------------------------------------------------------------

_RECALL_KEYS = frozenset(
    {
        "status",
        "items",
        "fencedContext",
        "fenced_context",
        "fenced",
        "stats",
        "abstentionReason",
        "abstention_reason",
        "abstain_reason",
        "abstainReason",
        "instruction",
        "resolution",
        "resolutionSubject",
        "resolution_subject",
        "resolutionCandidateIds",
        "resolution_candidate_ids",
        "resolutionTelemetry",
        "resolution_telemetry",
        "scopesQueried",
        "scopes_queried",
        "scopeFacets",
        "scope_facets",
        "explanation",
        "clarificationNeeded",
        "clarification_needed",
        "livingBlocks",
        "living_blocks",
        "legacyServerMode",
        "legacy_server_mode",
        "watchDeltas",
        "watch_deltas",
        "schema",
        "feature",
        "supportedSchemas",
        "supported_schemas",
    }
)


@dataclass(frozen=True)
class RecallResultModel:
    """Typed, lossless recall result."""

    status: str = "ok"
    items: Tuple[RecallItemModel, ...] = ()
    fenced_context: str = ""
    stats: Optional[RecallStatsModel] = None
    abstention_reason: Optional[str] = None
    instruction: bool = False
    resolution: Optional[ResolutionModel] = None
    resolution_subject: Optional[str] = None
    resolution_candidate_ids: Tuple[str, ...] = ()
    resolution_telemetry: Optional[Mapping[str, Any]] = None
    scopes_queried: Tuple[str, ...] = ()
    scope_facets: Tuple[Mapping[str, Any], ...] = ()
    explanation: Optional[Mapping[str, Any]] = None
    clarification_needed: Optional[Mapping[str, Any]] = None
    living_blocks: Optional[Mapping[str, Any]] = None
    legacy_server_mode: bool = True
    watch_deltas: Tuple[Mapping[str, Any], ...] = ()
    schema: Optional[str] = None
    feature: Optional[str] = None
    supported_schemas: Tuple[str, ...] = ()
    extra: Mapping[str, Any] = field(default_factory=dict, repr=False)
    _raw: Mapping[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @classmethod
    def from_dict(cls, payload: Any) -> "RecallResultModel":
        if isinstance(payload, cls):
            return payload
        raw_source = _mapping(payload, "RecallResultModel")
        source = _select_proof_response(raw_source)
        raw_items = _first(source, "items")
        items: Tuple[RecallItemModel, ...] = ()
        if isinstance(raw_items, Mapping):
            items = (RecallItemModel.from_dict(raw_items),)
        elif isinstance(raw_items, (list, tuple)):
            items = tuple(
                RecallItemModel.from_dict(entry)
                if (isinstance(entry, Mapping) or isinstance(entry, RecallItemModel))
                else RecallItemModel(id=str(entry), content=str(entry))
                for entry in raw_items
            )
        raw_stats = _first(source, "stats")
        stats: Optional[RecallStatsModel] = None
        if isinstance(raw_stats, RecallStatsModel):
            stats = raw_stats
        elif isinstance(raw_stats, Mapping):
            stats = RecallStatsModel.from_dict(raw_stats)
        raw_status = _first(source, "status")
        if isinstance(raw_status, str) and raw_status:
            status = raw_status
        else:
            status = "ok" if items else "nothing_known"
        abstention = _opt_text(
            source, "abstentionReason", "abstention_reason", "abstain_reason", "abstainReason"
        )
        if abstention is None and isinstance(raw_stats, Mapping):
            abstention = _opt_text(
                raw_stats,
                "abstentionReason",
                "abstention_reason",
                "abstain_reason",
                "abstainReason",
            )
        resolution: Optional[ResolutionModel] = None
        raw_resolution = source.get("resolution")
        if isinstance(raw_resolution, ResolutionModel):
            resolution = raw_resolution
        elif isinstance(raw_resolution, Mapping):
            resolution = ResolutionModel.from_dict(raw_resolution)
        else:
            schema_value = _opt_text(source, "schema")
            if schema_value == RESOLUTION_SCHEMA and (
                status == "unsupported"
                or "feature" in source
                or "supportedSchemas" in source
                or "supported_schemas" in source
            ):
                resolution = ResolutionModel.from_dict(source)
        fenced_raw = _first(source, "fencedContext", "fenced_context", "fenced")
        fenced = "" if fenced_raw is None else (fenced_raw if isinstance(fenced_raw, str) else str(fenced_raw))
        explanation = _mapping_copy(_first(source, "explanation"))
        proof_clarification, proof_living, computed_legacy = _proof_fields_from_source(source)
        explicit_legacy = _opt_bool(_first(source, "legacyServerMode", "legacy_server_mode"))
        if explicit_legacy is None:
            explicit_legacy = _opt_bool(
                _first(raw_source, "legacyServerMode", "legacy_server_mode")
            )
        proof_legacy = explicit_legacy if explicit_legacy is not None else computed_legacy
        return cls(
            status=status,
            items=items,
            fenced_context=fenced,
            stats=stats,
            abstention_reason=abstention,
            instruction=_as_bool(_first(source, "instruction"), False),
            resolution=resolution,
            resolution_subject=_opt_text(
                source, "resolutionSubject", "resolution_subject"
            ),
            resolution_candidate_ids=_str_tuple(
                _first(source, "resolutionCandidateIds", "resolution_candidate_ids")
            ),
            resolution_telemetry=_mapping_copy(
                _first(source, "resolutionTelemetry", "resolution_telemetry")
            ),
            scopes_queried=_str_tuple(_first(source, "scopesQueried", "scopes_queried")),
            scope_facets=_map_tuple(_first(source, "scopeFacets", "scope_facets")),
            explanation=explanation,
            clarification_needed=proof_clarification,
            living_blocks=proof_living,
            legacy_server_mode=proof_legacy,
            watch_deltas=_map_tuple(_first(source, "watchDeltas", "watch_deltas")),
            schema=_opt_text(source, "schema"),
            feature=_opt_text(source, "feature"),
            supported_schemas=_str_tuple(
                _first(source, "supportedSchemas", "supported_schemas")
            ),
            extra=_extras(source, _RECALL_KEYS),
            _raw=copy.deepcopy(raw_source),
        )

    def to_dict(self, wire: bool = False) -> Dict[str, Any]:
        if wire:
            raw = _wire_or(self._raw)
            if raw is not None:
                return raw
        out: Dict[str, Any] = {
            "status": self.status,
            "items": [item.to_dict() for item in self.items],
            "fenced_context": self.fenced_context,
            "instruction": bool(self.instruction),
        }
        if self.stats is not None:
            out["stats"] = self.stats.to_dict()
        if self.abstention_reason is not None:
            out["abstention_reason"] = self.abstention_reason
        if self.resolution is not None:
            out["resolution"] = self.resolution.to_dict()
        if self.resolution_subject is not None:
            out["resolution_subject"] = self.resolution_subject
        if self.resolution_candidate_ids:
            out["resolution_candidate_ids"] = list(self.resolution_candidate_ids)
        if self.resolution_telemetry is not None:
            out["resolution_telemetry"] = copy.deepcopy(dict(self.resolution_telemetry))
        if self.scopes_queried:
            out["scopes_queried"] = list(self.scopes_queried)
        if self.scope_facets:
            out["scope_facets"] = [copy.deepcopy(dict(entry)) for entry in self.scope_facets]
        if self.explanation is not None:
            out["explanation"] = copy.deepcopy(dict(self.explanation))
        out["clarification_needed"] = (
            copy.deepcopy(dict(self.clarification_needed))
            if self.clarification_needed is not None
            else None
        )
        out["living_blocks"] = (
            copy.deepcopy(dict(self.living_blocks))
            if self.living_blocks is not None
            else None
        )
        out["legacy_server_mode"] = bool(self.legacy_server_mode)
        if self.watch_deltas:
            out["watch_deltas"] = [copy.deepcopy(dict(entry)) for entry in self.watch_deltas]
        if self.schema is not None:
            out["schema"] = self.schema
        if self.feature is not None:
            out["feature"] = self.feature
        if self.supported_schemas:
            out["supported_schemas"] = list(self.supported_schemas)
        return _merge_extras(out, self.extra)

    def to_wire_dict(self) -> Dict[str, Any]:
        return self.to_dict(wire=True)

    def as_dict(self) -> Dict[str, Any]:
        return self.to_dict()

    @property
    def is_abstention(self) -> bool:
        return self.status == "nothing_known"

    @property
    def texts(self) -> Tuple[str, ...]:
        return tuple(item.content for item in self.items)

    @property
    def citations(self) -> Tuple[RecallCitation, ...]:
        collected = [citation for item in self.items for citation in item.citations]
        if self.resolution is not None:
            collected.extend(self.resolution.basis)
            collected.extend(self.resolution.alternatives)
        return tuple(collected)

    @property
    def fencedContext(self) -> str:
        return self.fenced_context

    @property
    def abstentionReason(self) -> Optional[str]:
        return self.abstention_reason

    @property
    def clarificationNeeded(self) -> Optional[Mapping[str, Any]]:
        return self.clarification_needed

    @property
    def livingBlocks(self) -> Optional[Mapping[str, Any]]:
        return self.living_blocks

    @property
    def legacyServerMode(self) -> bool:
        return self.legacy_server_mode


# ---------------------------------------------------------------------------
# RecordResultModel
# ---------------------------------------------------------------------------

_RECORD_KEYS = frozenset(
    {
        "success",
        "status",
        "evidenceId",
        "evidence_id",
        "id",
        "scope",
        "scopeId",
        "scope_id",
        "deduplicated",
        "contentHash",
        "content_hash",
        "recordedAt",
        "recorded_at",
        "validAt",
        "valid_at",
        "evidence",
        "beliefId",
        "belief_id",
        "belief",
        "claimKey",
        "claim_key",
        "standing",
        "integrity",
        "integrityLevel",
        "integrity_level",
    }
)


@dataclass(frozen=True)
class RecordResultModel:
    """Typed view of ``/v1/record`` and profile-remember payloads."""

    success: bool = True
    status: str = ""
    evidence_id: str = ""
    scope_id: str = ""
    deduplicated: bool = False
    content_hash: Optional[str] = None
    recorded_at: Optional[Any] = None
    valid_at: Optional[Any] = None
    evidence: Optional[Mapping[str, Any]] = None
    belief_id: Optional[str] = None
    belief: Optional[Mapping[str, Any]] = None
    claim_key: Optional[str] = None
    standing: Optional[str] = None
    integrity: Optional[str] = None
    extra: Mapping[str, Any] = field(default_factory=dict, repr=False)
    _raw: Mapping[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @classmethod
    def from_dict(cls, payload: Any) -> "RecordResultModel":
        if isinstance(payload, cls):
            return payload
        source = _mapping(payload, "RecordResultModel")
        evidence = _mapping_copy(_first(source, "evidence"))
        nested = evidence or {}
        belief = _mapping_copy(_first(source, "belief"))
        nested_belief = belief or {}
        inner_belief = (
            _mapping_copy(nested_belief.get("belief")) or {}
            if isinstance(nested_belief.get("belief"), Mapping)
            else {}
        )
        evidence_id = _text(
            source, "evidenceId", "evidence_id", "id"
        ) or _text(nested, "id", "evidenceId", "evidence_id")
        scope_id = _text(source, "scope", "scopeId", "scope_id") or _text(
            nested, "scope", "scopeId", "scope_id"
        )
        belief_id = (
            _opt_text(source, "beliefId", "belief_id")
            or _opt_text(nested_belief, "id", "beliefId", "belief_id")
            or _opt_text(inner_belief, "id", "beliefId", "belief_id")
        )
        status = _text(source, "status")
        if not status and evidence_id:
            status = "recorded"
        return cls(
            success=_as_bool(_first(source, "success"), True),
            status=status,
            evidence_id=evidence_id,
            scope_id=scope_id,
            deduplicated=_as_bool(_first(source, "deduplicated"), False),
            content_hash=_opt_text(source, "contentHash", "content_hash")
            or _opt_text(nested, "contentHash", "content_hash"),
            recorded_at=copy.deepcopy(
                _first(source, "recordedAt", "recorded_at")
                if _first(source, "recordedAt", "recorded_at") is not None
                else _first(nested, "recordedAt", "recorded_at")
            ),
            valid_at=copy.deepcopy(
                _first(source, "validAt", "valid_at")
                if _first(source, "validAt", "valid_at") is not None
                else _first(nested, "validAt", "valid_at")
            ),
            evidence=evidence,
            belief_id=belief_id,
            belief=belief,
            claim_key=_opt_text(source, "claimKey", "claim_key")
            or _opt_text(nested_belief, "claimKey", "claim_key")
            or _opt_text(inner_belief, "claimKey", "claim_key"),
            standing=_opt_text(source, "standing")
            or _opt_text(nested_belief, "standing")
            or _opt_text(inner_belief, "standing"),
            integrity=_opt_text(source, "integrity", "integrityLevel", "integrity_level")
            or _opt_text(nested_belief, "integrity", "integrity_level", "integrityLevel")
            or _opt_text(inner_belief, "integrity", "integrity_level", "integrityLevel"),
            extra=_extras(source, _RECORD_KEYS),
            _raw=copy.deepcopy(source),
        )

    def to_dict(self, wire: bool = False) -> Dict[str, Any]:
        if wire:
            raw = _wire_or(self._raw)
            if raw is not None:
                return raw
        out: Dict[str, Any] = {
            "success": self.success,
            "status": self.status,
            "evidence_id": self.evidence_id,
            "scope_id": self.scope_id,
            "deduplicated": self.deduplicated,
        }
        if self.content_hash is not None:
            out["content_hash"] = self.content_hash
        if self.recorded_at is not None:
            out["recorded_at"] = copy.deepcopy(self.recorded_at)
        if self.valid_at is not None:
            out["valid_at"] = copy.deepcopy(self.valid_at)
        if self.evidence is not None:
            out["evidence"] = copy.deepcopy(dict(self.evidence))
        if self.belief_id is not None:
            out["belief_id"] = self.belief_id
        if self.belief is not None:
            out["belief"] = copy.deepcopy(dict(self.belief))
        if self.claim_key is not None:
            out["claim_key"] = self.claim_key
        if self.standing is not None:
            out["standing"] = self.standing
        if self.integrity is not None:
            out["integrity"] = self.integrity
        return _merge_extras(out, self.extra)

    def to_wire_dict(self) -> Dict[str, Any]:
        return self.to_dict(wire=True)

    def as_dict(self) -> Dict[str, Any]:
        return self.to_dict()


# ---------------------------------------------------------------------------
# AssertResultModel
# ---------------------------------------------------------------------------

_ASSERT_KEYS = frozenset(
    {
        "success",
        "status",
        "beliefId",
        "belief_id",
        "id",
        "scope",
        "scopeId",
        "scope_id",
        "claimKey",
        "claim_key",
        "standing",
        "integrity",
        "integrityLevel",
        "integrity_level",
        "content",
        "derivedFrom",
        "derived_from",
        "quotes",
        "belief",
        "approvedBy",
        "approved_by",
        "approved",
        "auditHash",
        "audit_hash",
        "payloadHash",
        "payload_hash",
    }
)


@dataclass(frozen=True)
class AssertResultModel:
    """Typed view of ``/v1/assert`` and ``/v1/approve`` payloads."""

    success: bool = True
    status: str = ""
    belief_id: str = ""
    scope_id: str = ""
    claim_key: str = ""
    standing: Optional[str] = None
    integrity: Optional[str] = None
    content: Optional[str] = None
    derived_from: Tuple[str, ...] = ()
    quotes: Tuple[Any, ...] = ()
    belief: Optional[Mapping[str, Any]] = None
    approved_by: Optional[str] = None
    approved: Optional[bool] = None
    audit_hash: Optional[str] = None
    payload_hash: Optional[str] = None
    extra: Mapping[str, Any] = field(default_factory=dict, repr=False)
    _raw: Mapping[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @classmethod
    def from_dict(cls, payload: Any) -> "AssertResultModel":
        if isinstance(payload, cls):
            return payload
        source = _mapping(payload, "AssertResultModel")
        belief = _mapping_copy(_first(source, "belief"))
        nested = belief or {}
        return cls(
            success=_as_bool(_first(source, "success"), True),
            status=_text(source, "status"),
            belief_id=_text(source, "beliefId", "belief_id", "id")
            or _text(nested, "id", "beliefId", "belief_id"),
            scope_id=_text(source, "scope", "scopeId", "scope_id")
            or _text(nested, "scope", "scopeId", "scope_id"),
            claim_key=_text(source, "claimKey", "claim_key")
            or _text(nested, "claimKey", "claim_key"),
            standing=_opt_text(source, "standing") or _opt_text(nested, "standing"),
            integrity=_opt_text(source, "integrity", "integrityLevel", "integrity_level")
            or _opt_text(nested, "integrity", "integrity_level", "integrityLevel"),
            content=_opt_text(source, "content") or _opt_text(nested, "content"),
            derived_from=_str_tuple(
                _first(source, "derivedFrom", "derived_from")
                if _first(source, "derivedFrom", "derived_from") is not None
                else _first(nested, "derivedFrom", "derived_from")
            ),
            quotes=_any_tuple(
                _first(source, "quotes")
                if _first(source, "quotes") is not None
                else _first(nested, "quotes")
            ),
            belief=belief,
            approved_by=_opt_text(source, "approvedBy", "approved_by"),
            approved=_opt_bool(_first(source, "approved")),
            audit_hash=_opt_text(source, "auditHash", "audit_hash"),
            payload_hash=_opt_text(source, "payloadHash", "payload_hash")
            or _opt_text(nested, "payloadHash", "payload_hash"),
            extra=_extras(source, _ASSERT_KEYS),
            _raw=copy.deepcopy(source),
        )

    def to_dict(self, wire: bool = False) -> Dict[str, Any]:
        if wire:
            raw = _wire_or(self._raw)
            if raw is not None:
                return raw
        out: Dict[str, Any] = {
            "success": self.success,
            "belief_id": self.belief_id,
            "scope_id": self.scope_id,
            "claim_key": self.claim_key,
        }
        if self.status:
            out["status"] = self.status
        if self.standing is not None:
            out["standing"] = self.standing
        if self.integrity is not None:
            out["integrity"] = self.integrity
        if self.content is not None:
            out["content"] = self.content
        if self.derived_from:
            out["derived_from"] = list(self.derived_from)
        if self.quotes:
            out["quotes"] = copy.deepcopy(list(self.quotes))
        if self.belief is not None:
            out["belief"] = copy.deepcopy(dict(self.belief))
        if self.approved_by is not None:
            out["approved_by"] = self.approved_by
        if self.approved is not None:
            out["approved"] = self.approved
        if self.audit_hash is not None:
            out["audit_hash"] = self.audit_hash
        if self.payload_hash is not None:
            out["payload_hash"] = self.payload_hash
        return _merge_extras(out, self.extra)

    def to_wire_dict(self) -> Dict[str, Any]:
        return self.to_dict(wire=True)

    def as_dict(self) -> Dict[str, Any]:
        return self.to_dict()


# ---------------------------------------------------------------------------
# ForgetResultModel
# ---------------------------------------------------------------------------

_FORGET_KEYS = frozenset(
    {
        "success",
        "status",
        "scope",
        "scopeId",
        "scope_id",
        "reason",
        "retractedEvidenceIds",
        "retracted_evidence_ids",
        "retracted",
        "retractedBeliefIds",
        "retracted_belief_ids",
        "tombstoneIds",
        "tombstone_ids",
        "cryptoShredded",
        "crypto_shredded",
        "result",
    }
)


@dataclass(frozen=True)
class ForgetResultModel:
    """Typed view of ``/v1/forget`` and forget tool payloads."""

    success: bool = True
    status: str = ""
    scope_id: str = ""
    reason: str = ""
    retracted_evidence_ids: Tuple[Any, ...] = ()
    retracted_belief_ids: Tuple[Any, ...] = ()
    tombstone_ids: Tuple[Any, ...] = ()
    crypto_shredded: bool = False
    result: Optional[Mapping[str, Any]] = None
    extra: Mapping[str, Any] = field(default_factory=dict, repr=False)
    _raw: Mapping[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @classmethod
    def from_dict(cls, payload: Any) -> "ForgetResultModel":
        if isinstance(payload, cls):
            return payload
        source = _mapping(payload, "ForgetResultModel")
        nested = _mapping_copy(_first(source, "result"))
        inner = nested or {}

        def pick(*keys: str) -> Any:
            value = _first(source, *keys)
            return value if value is not None else _first(inner, *keys)

        status = _text(source, "status")
        success = _as_bool(_first(source, "success"), True)
        if not status and success:
            status = "forgotten"
        return cls(
            success=success,
            status=status,
            scope_id=_text(source, "scope", "scopeId", "scope_id")
            or _text(inner, "scope", "scopeId", "scope_id"),
            reason=_text(source, "reason") or _text(inner, "reason"),
            retracted_evidence_ids=_any_tuple(
                pick("retractedEvidenceIds", "retracted_evidence_ids", "retracted")
            ),
            retracted_belief_ids=_any_tuple(
                pick("retractedBeliefIds", "retracted_belief_ids")
            ),
            tombstone_ids=_any_tuple(pick("tombstoneIds", "tombstone_ids")),
            crypto_shredded=_as_bool(
                pick("cryptoShredded", "crypto_shredded"), False
            ),
            result=nested,
            extra=_extras(source, _FORGET_KEYS),
            _raw=copy.deepcopy(source),
        )

    def to_dict(self, wire: bool = False) -> Dict[str, Any]:
        if wire:
            raw = _wire_or(self._raw)
            if raw is not None:
                return raw
        out: Dict[str, Any] = {
            "success": self.success,
            "status": self.status,
            "scope_id": self.scope_id,
            "reason": self.reason,
            "retracted_evidence_ids": copy.deepcopy(list(self.retracted_evidence_ids)),
            "retracted_belief_ids": copy.deepcopy(list(self.retracted_belief_ids)),
            "tombstone_ids": copy.deepcopy(list(self.tombstone_ids)),
            "crypto_shredded": self.crypto_shredded,
        }
        if self.result is not None:
            out["result"] = copy.deepcopy(dict(self.result))
        return _merge_extras(out, self.extra)

    def to_wire_dict(self) -> Dict[str, Any]:
        return self.to_dict(wire=True)

    def as_dict(self) -> Dict[str, Any]:
        return self.to_dict()


# ---------------------------------------------------------------------------
# ImpactPreviewModel (cortex/impact-preview@1)
# ---------------------------------------------------------------------------

_IMPACT_KEYS = frozenset(
    {
        "success",
        "status",
        "schema",
        "previewId",
        "preview_id",
        "scope",
        "scopeId",
        "scope_id",
        "actorId",
        "actor_id",
        "producerId",
        "producer_id",
        "mutationKind",
        "mutation_kind",
        "mutationId",
        "mutation_id",
        "subject",
        "setting",
        "revision",
        "digest",
        "targetVersion",
        "target_version",
        "targetId",
        "target_id",
        "asOfValid",
        "as_of_valid",
        "asOfRecorded",
        "as_of_recorded",
        "readOnly",
        "read_only",
        "authorization",
        "approval",
        "affected",
        "preserved",
        "effects",
        "warnings",
        "confirmation",
        "instruction",
        "preview",
    }
)


@dataclass(frozen=True)
class ImpactPreviewModel:
    """Typed view of impact preview and confirmation payloads."""

    success: Optional[bool] = None
    status: str = ""
    schema: str = ""
    preview_id: str = ""
    scope_id: str = ""
    actor_id: str = ""
    producer_id: str = ""
    mutation_kind: str = ""
    mutation_id: str = ""
    subject: str = ""
    setting: str = ""
    revision: str = ""
    digest: str = ""
    target_version: str = ""
    target_id: Optional[str] = None
    as_of_valid: Optional[Any] = None
    as_of_recorded: Optional[Any] = None
    read_only: Optional[bool] = None
    authorization: Optional[Mapping[str, Any]] = None
    approval: Optional[Mapping[str, Any]] = None
    affected: Optional[Mapping[str, Any]] = None
    preserved: Tuple[Mapping[str, Any], ...] = ()
    effects: Optional[Mapping[str, Any]] = None
    warnings: Tuple[str, ...] = ()
    confirmation: Optional[Mapping[str, Any]] = None
    instruction: bool = False
    preview: Optional[Mapping[str, Any]] = None
    extra: Mapping[str, Any] = field(default_factory=dict, repr=False)
    _raw: Mapping[str, Any] = field(default_factory=dict, repr=False, compare=False)

    @classmethod
    def from_dict(cls, payload: Any) -> "ImpactPreviewModel":
        if isinstance(payload, cls):
            return payload
        source = _mapping(payload, "ImpactPreviewModel")
        preview_map = _mapping_copy(source.get("preview"))
        base = preview_map or {}

        def pick(*keys: str, default: Any = None) -> Any:
            value = _first(source, *keys)
            if value is not None:
                return value
            return _first(base, *keys, default=default)

        def scalar_text(*keys: str) -> str:
            value = pick(*keys)
            if value is None:
                return ""
            return value if isinstance(value, str) else str(value)

        status = scalar_text("status")
        schema = scalar_text("schema")
        success_val = _first(source, "success")
        success = _opt_bool(success_val) if success_val is not None else _opt_bool(
            _first(base, "success")
        )
        read_only = _opt_bool(pick("readOnly", "read_only"))
        instruction = _as_bool(pick("instruction"), False)
        preview_id = scalar_text("previewId", "preview_id")
        revision = scalar_text("revision")
        digest = scalar_text("digest")
        extra_source = dict(source)
        extra_source.pop("preview", None)
        raw_target_id = pick("targetId", "target_id")
        target_id = None
        if raw_target_id is not None:
            target_id = raw_target_id if isinstance(raw_target_id, str) else str(raw_target_id)
        return cls(
            success=success,
            status=status,
            schema=schema,
            preview_id=preview_id,
            scope_id=scalar_text("scope", "scopeId", "scope_id"),
            actor_id=scalar_text("actorId", "actor_id"),
            producer_id=scalar_text("producerId", "producer_id"),
            mutation_kind=scalar_text("mutationKind", "mutation_kind"),
            mutation_id=scalar_text("mutationId", "mutation_id"),
            subject=scalar_text("subject"),
            setting=scalar_text("setting"),
            revision=revision,
            digest=digest,
            target_version=scalar_text("targetVersion", "target_version"),
            target_id=target_id,
            as_of_valid=copy.deepcopy(pick("asOfValid", "as_of_valid")),
            as_of_recorded=copy.deepcopy(pick("asOfRecorded", "as_of_recorded")),
            read_only=read_only,
            authorization=_mapping_copy(pick("authorization")),
            approval=_mapping_copy(pick("approval")),
            affected=_mapping_copy(pick("affected")),
            preserved=_map_tuple(pick("preserved")),
            effects=_mapping_copy(pick("effects")),
            warnings=_str_tuple(pick("warnings")),
            confirmation=_mapping_copy(pick("confirmation")),
            instruction=instruction,
            preview=preview_map,
            extra=_extras(extra_source, _IMPACT_KEYS),
            _raw=copy.deepcopy(source),
        )

    def to_dict(self, wire: bool = False) -> Dict[str, Any]:
        if wire:
            raw = _wire_or(self._raw)
            if raw is not None:
                return raw
        out: Dict[str, Any] = {
            "instruction": bool(self.instruction),
        }
        if self.success is not None:
            out["success"] = self.success
        if self.status:
            out["status"] = self.status
        if self.schema:
            out["schema"] = self.schema
        if self.preview_id:
            out["preview_id"] = self.preview_id
        if self.scope_id:
            out["scope_id"] = self.scope_id
        if self.actor_id:
            out["actor_id"] = self.actor_id
        if self.producer_id:
            out["producer_id"] = self.producer_id
        if self.mutation_kind:
            out["mutation_kind"] = self.mutation_kind
        if self.mutation_id:
            out["mutation_id"] = self.mutation_id
        if self.subject:
            out["subject"] = self.subject
        if self.setting:
            out["setting"] = self.setting
        if self.revision:
            out["revision"] = self.revision
        if self.digest:
            out["digest"] = self.digest
        if self.target_version:
            out["target_version"] = self.target_version
        if self.target_id is not None:
            out["target_id"] = self.target_id
        if self.as_of_valid is not None:
            out["as_of_valid"] = copy.deepcopy(self.as_of_valid)
        if self.as_of_recorded is not None:
            out["as_of_recorded"] = copy.deepcopy(self.as_of_recorded)
        if self.read_only is not None:
            out["read_only"] = self.read_only
        if self.authorization is not None:
            out["authorization"] = copy.deepcopy(dict(self.authorization))
        if self.approval is not None:
            out["approval"] = copy.deepcopy(dict(self.approval))
        if self.affected is not None:
            out["affected"] = copy.deepcopy(dict(self.affected))
        if self.preserved:
            out["preserved"] = [copy.deepcopy(dict(entry)) for entry in self.preserved]
        if self.effects is not None:
            out["effects"] = copy.deepcopy(dict(self.effects))
        if self.warnings:
            out["warnings"] = list(self.warnings)
        if self.confirmation is not None:
            out["confirmation"] = copy.deepcopy(dict(self.confirmation))
        if self.preview is not None:
            out["preview"] = copy.deepcopy(dict(self.preview))
        return _merge_extras(out, self.extra)

    def to_wire_dict(self) -> Dict[str, Any]:
        return self.to_dict(wire=True)

    def as_dict(self) -> Dict[str, Any]:
        return self.to_dict()

    @property
    def previewId(self) -> str:
        return self.preview_id

    @property
    def scopeId(self) -> str:
        return self.scope_id

    @property
    def mutationKind(self) -> str:
        return self.mutation_kind

    @property
    def targetVersion(self) -> str:
        return self.target_version

    @property
    def asOfValid(self) -> Optional[Any]:
        return self.as_of_valid

    @property
    def asOfRecorded(self) -> Optional[Any]:
        return self.as_of_recorded
