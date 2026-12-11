"""CrewAI external-memory adapter backed by Cortex's signed records.

CrewAI's memory system accepts an external storage adapter with ``save`` /
``search`` / ``reset`` semantics; :class:`CortexCrewAIMemory` implements that
surface (plus an explicit ``forget`` and a ``search_context`` helper) over one
Cortex profile. Nothing here imports ``crewai``: the class is a duck-typed
drop-in, so it is usable with or without CrewAI installed.

Every write goes through ``profile.remember(...)`` — one immutable, signed
evidence row — and every read through ``profile.recall(...)``, so CrewAI
inherits Cortex's Ed25519 signing, content addressing and the tombstone +
cascade deletion path. Two consequences worth knowing:

* ``save`` strips the reserved provenance keys (``assertedBy``, ``integrity``,
  …) case-insensitively, so a Crew agent can never forge a principal or a trust
  level through ``metadata``. The optional ``agent`` is attached safely as the
  ``crewai_agent`` string.
* ``forget``/``reset`` always carry an explicit, validated reason (3–1000
  characters), and ``forget`` takes exactly one target. ``reset`` clears every
  active row in the profile scope by default (``source_uri_only=True`` restricts
  it to the rows this adapter saved) and reports exactly what it retracted. It
  never silently skips an item: a source document whose rows cannot be addressed
  — or a document/scan that stopped at a safety cap — is listed under
  ``skipped`` in the report.

Example::

    from cortex_memory import CortexClient
    from cortex_memory.integrations.crewai import CortexCrewAIMemory

    memory = CortexCrewAIMemory(CortexClient().profile("crew"))
    memory.save("Acme renews in March.", metadata={"team": "success"}, agent="analyst")
    hits = memory.search("renewal quarter", limit=3)
    memory.search_context("renewal quarter")      # fenced <cortex_data_only> block
    memory.forget(value="Acme renews in March.", reason="contract changed")
"""

from __future__ import annotations

import json
from typing import Any, Dict, List, Mapping, Optional, Tuple

from ..client import CortexError, validate_forget_reason
from ..profile import (
    RESERVED_METADATA_KEYS,
    CortexProfile,
    as_profile,
    profile_scope_id,
    recall_for_tool,
)
from .openai_agents import build_context_block

__all__ = [
    "CortexCrewAIMemory",
    "DEFAULT_MEMORY_SOURCE_URI",
    "DEFAULT_RESET_REASON",
    "DOCUMENT_SCAN_CAP_MARKER",
    "MAX_RESET_BATCHES",
    "MAX_SEARCH_LIMIT",
    "SEARCH_DEFAULT_LIMIT",
]

#: Source URI every saved CrewAI memory is grouped under, so ``reset`` can
#: enumerate the profile's rows without scanning unrelated documents.
DEFAULT_MEMORY_SOURCE_URI = "crewai://memory"

DEFAULT_RESET_REASON = "crewai memory reset"
DEFAULT_FORGET_REASON = "crewai memory forget"

SEARCH_DEFAULT_LIMIT = 5
MAX_SEARCH_LIMIT = 50
#: One page of ``/v1/documents`` while collecting source URIs for ``reset``.
DOCUMENT_PAGE_LIMIT = 100
#: The daemon caps ``/v1/evidence/by-source`` at 500 rows.
EVIDENCE_ROW_LIMIT = 500
#: Guard against a daemon that never reports an empty page.
MAX_DOCUMENT_SCAN = 5_000
#: ``reset`` re-queries a document after each retracted batch (the daemon
#: returns at most 500 rows per page); this caps the rounds per document.
MAX_RESET_BATCHES = 200
#: ``reset`` report marker for a document scan that hit ``MAX_DOCUMENT_SCAN``.
DOCUMENT_SCAN_CAP_MARKER = "documents://scan-capped"
#: Longest ``crewai_agent`` label kept in metadata.
MAX_AGENT_LABEL = 200

#: Stripping is case-insensitive, mirroring ``CortexProfile.remember``.
_RESERVED_METADATA_KEYS_LOWER = frozenset(key.lower() for key in RESERVED_METADATA_KEYS)

#: The doc key the daemon reports for evidence recorded without a source URI.
_UNSOURCED_EVIDENCE_PREFIX = "evidence://"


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


def _resolve_profile(target: Any, profile: Optional[str]) -> CortexProfile:
    """Normalize ``target`` (client or profile) with an optional profile name."""
    label = str(profile or "").strip()
    scope_id = None
    if label:
        scope_id = label if label.startswith("scope:") else profile_scope_id(label)
    return as_profile(target, scope_id=scope_id)


def _text_list(payload: Any, *keys: str) -> List[str]:
    """Project an id list out of a forget payload, tolerating both alias families."""
    for key in keys:
        value = payload.get(key) if isinstance(payload, Mapping) else None
        if isinstance(value, (list, tuple)):
            return [str(item) for item in value if str(item or "").strip()]
    return []


def _as_content(value: Any) -> str:
    """A CrewAI memory value as recordable text (canonical JSON for structures).

    Structured values are serialized with sorted keys, so the same value always
    yields the same transcript and Cortex's content addressing can deduplicate a
    replay. A value that is not JSON-serializable is rejected instead of being
    stringified — a raw ``repr`` would be non-deterministic and could carry a
    credential out of an object.
    """
    if isinstance(value, str):
        text = value
    else:
        try:
            text = json.dumps(value, sort_keys=True, ensure_ascii=False)
        except (TypeError, ValueError) as exc:
            raise CortexError(
                f"crewai save value is not JSON-serializable: {exc}",
                code="crewai.invalid_value",
            ) from exc
    if not text.strip():
        raise CortexError("crewai save requires a non-empty value", code="crewai.empty_value")
    return text


def _agent_label(agent: Any) -> str:
    """A JSON-safe label for a CrewAI agent, never the object itself.

    An agent object holds an LLM config (and therefore an API key), so it is
    never stringified wholesale: only ``role``/``name``/``id`` are read, and an
    object that exposes none of them is labeled by its class name.
    """
    if isinstance(agent, Mapping):
        for key in ("role", "name", "id", "agent_id", "agentId"):
            value = agent.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:MAX_AGENT_LABEL]
        for key in ("role", "name", "id"):
            value = agent.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                return str(value)[:MAX_AGENT_LABEL]
    for attribute in ("role", "name", "id"):
        value = getattr(agent, attribute, None)
        if isinstance(value, str) and value.strip():
            return value.strip()[:MAX_AGENT_LABEL]
    if isinstance(agent, (str, int, float)) and not isinstance(agent, bool):
        return str(agent).strip()[:MAX_AGENT_LABEL]
    return type(agent).__name__[:MAX_AGENT_LABEL]


def _clean_metadata(metadata: Any) -> Dict[str, Any]:
    """Copy caller metadata, dropping reserved provenance keys case-insensitively.

    Each surviving value must be JSON-serializable, so a CrewAI object (an LLM
    config, a tool) can never be smuggled into a signed evidence row through
    ``metadata``; the offending key is named in the local error.
    """
    clean: Dict[str, Any] = {}
    for key, value in dict(metadata or {}).items():
        name = str(key).strip()
        if not name or name.lower() in _RESERVED_METADATA_KEYS_LOWER:
            continue
        try:
            json.dumps(value, sort_keys=True, ensure_ascii=False)
        except (TypeError, ValueError) as exc:
            raise CortexError(
                f"crewai metadata key {name!r} is not JSON-serializable: {exc}",
                code="crewai.invalid_metadata",
            ) from exc
        clean[name] = value
    return clean


def _score_of(item: Any) -> Optional[float]:
    score = _field(item, "score")
    if isinstance(score, bool) or not isinstance(score, (int, float)):
        return None
    return float(score)


def _threshold(value: Any) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise CortexError(
            'score_threshold must be a number or None', code="crewai.invalid_threshold"
        )
    return float(value)


class CortexCrewAIMemory:
    """A CrewAI-shaped memory adapter over one Cortex profile.

    ``target`` is a :class:`~cortex_memory.CortexProfile` or a
    :class:`~cortex_memory.CortexClient`; ``profile`` optionally names another
    profile. Saves are grouped under ``source_uri`` (``crewai://memory`` by
    default) so ``reset`` can enumerate them precisely.

    Deletion scope: ``reset()`` clears **every** active row in the profile scope,
    matching CrewAI's "clear memory" expectation. When the profile is shared with
    other writers, call ``reset(source_uri_only=True)`` to retract only the rows
    this adapter saved under ``self.source_uri``.
    """

    def __init__(
        self,
        target: Any,
        *,
        profile: Optional[str] = None,
        source_uri: str = DEFAULT_MEMORY_SOURCE_URI,
        max_tokens: Optional[int] = None,
    ) -> None:
        self.profile = _resolve_profile(target, profile)
        self.client = self.profile.client
        self.source_uri = str(source_uri or "").strip() or DEFAULT_MEMORY_SOURCE_URI
        self.max_tokens = self._budget(max_tokens)

    def __repr__(self) -> str:
        return (
            f"CortexCrewAIMemory(scope_id={self.profile.scope_id!r}, "
            f"source_uri={self.source_uri!r})"
        )

    # -- write ---------------------------------------------------------------

    def save(
        self,
        value: Any,
        metadata: Optional[Mapping[str, Any]] = None,
        agent: Any = None,
    ) -> Dict[str, Any]:
        """Record one memory as immutable, signed Cortex evidence.

        A structured value is stored as canonical JSON, so the recorded text is
        deterministic. Reserved provenance keys are stripped from ``metadata``
        case-insensitively, and ``agent`` is attached as a short string
        (``crewai_agent``) instead of the live object.
        """
        content = _as_content(value)
        clean = _clean_metadata(metadata)
        if agent is not None:
            label = _agent_label(agent)
            if label:
                clean["crewai_agent"] = label
            else:
                clean.pop("crewai_agent", None)
        remembered = self.profile.remember(
            content,
            source_uri=self.source_uri,
            metadata=clean or None,
        )
        result: Dict[str, Any] = {
            "status": "saved",
            "evidence_id": remembered["evidence_id"],
            "source_uri": self.source_uri,
        }
        if remembered.get("belief_id"):
            result["belief_id"] = remembered["belief_id"]
        return result

    def forget(
        self,
        value: Optional[str] = None,
        evidence_id: Optional[str] = None,
        belief_id: Optional[str] = None,
        reason: str = DEFAULT_FORGET_REASON,
    ) -> Dict[str, Any]:
        """Retract one memory through the tombstone + cascade path.

        The reason is mandatory (3–1000 characters) and validated locally before
        the request, and **exactly one** of ``value``, ``evidence_id`` or
        ``belief_id`` names the target: passing more than one raises
        :class:`ValueError` instead of silently picking one.
        """
        text = validate_forget_reason(reason)
        target = value if isinstance(value, str) and value.strip() else None
        evidence = evidence_id if isinstance(evidence_id, str) and evidence_id.strip() else None
        belief = belief_id if isinstance(belief_id, str) and belief_id.strip() else None
        supplied = [item is not None for item in (target, evidence, belief)]
        if sum(supplied) > 1:
            raise ValueError(
                'crewai forget takes exactly one of "value", "evidence_id" or "belief_id"'
            )
        if target is None and evidence is None and belief is None:
            raise CortexError(
                'crewai forget requires one of "value", "evidence_id" or "belief_id"',
                code="crewai.empty_target",
            )
        payload = self.profile.forget(
            reason=text,
            value=target,
            evidence_id=evidence,
            belief_id=belief,
        )
        return {
            "status": "forgotten",
            "reason": text,
            "retracted_evidence_ids": _text_list(
                payload, "retractedEvidenceIds", "retracted_evidence_ids"
            ),
            "retracted_belief_ids": _text_list(
                payload, "retractedBeliefIds", "retracted_belief_ids"
            ),
            "tombstone_ids": _text_list(payload, "tombstoneIds", "tombstone_ids"),
            "crypto_shredded": bool(
                _field(payload, "cryptoShredded", "crypto_shredded") or False
            ),
            "result": payload,
        }

    def reset(
        self,
        reason: str = DEFAULT_RESET_REASON,
        *,
        source_uri_only: bool = False,
    ) -> Dict[str, Any]:
        """Forget every active row in scope — or only this adapter's rows.

        By default the whole profile scope is cleared: the profile's source
        documents are collected first (a stable snapshot, so paging cannot shift
        underneath the retractions), then every active evidence row behind each
        document is retracted through ``profile.forget`` — which writes the
        value-keyed tombstone and cascades to dependent beliefs. Pass
        ``source_uri_only=True`` when the profile is shared and only the rows
        this adapter saved under ``self.source_uri`` should go.

        The daemon returns at most 500 rows per ``evidence/by-source`` page, so
        each document is re-queried after every retracted batch until it reports
        no active rows; the report is honest about anything that stopped early —
        a document that hit ``MAX_RESET_BATCHES``, or a scan that hit
        ``MAX_DOCUMENT_SCAN``, appears in ``skipped`` instead of vanishing.
        """
        text = validate_forget_reason(reason)
        scope_id = self.profile.scope_id
        if source_uri_only:
            source_uris, documents, truncated = [self.source_uri], 0, False
        else:
            source_uris, documents, truncated = self._document_uris()
        retracted: List[str] = []
        tombstones: List[str] = []
        skipped: List[str] = [DOCUMENT_SCAN_CAP_MARKER] if truncated else []
        for uri in source_uris:
            unsourced = uri.startswith(_UNSOURCED_EVIDENCE_PREFIX)
            batches = 0
            exhausted = False
            while True:
                evidence_ids = self._evidence_ids_for(uri)
                if not evidence_ids:
                    exhausted = True
                    break
                for evidence_id in evidence_ids:
                    payload = self.profile.forget(reason=text, evidence_id=evidence_id)
                    retracted.extend(
                        _text_list(payload, "retractedEvidenceIds", "retracted_evidence_ids")
                        or [evidence_id]
                    )
                    tombstones.extend(_text_list(payload, "tombstoneIds", "tombstone_ids"))
                batches += 1
                if unsourced:
                    exhausted = True
                    break
                if batches >= MAX_RESET_BATCHES:
                    break
            if not exhausted:
                skipped.append(uri)
        if source_uri_only and documents == 0 and retracted:
            documents = 1  # the one addressed source URI did hold rows
        return {
            "status": "reset" if retracted else "empty",
            "scope_id": scope_id,
            "reason": text,
            "source_uri": self.source_uri if source_uri_only else None,
            "documents": documents,
            "retracted_evidence_ids": retracted,
            "tombstone_ids": tombstones,
            "skipped": skipped,
        }

    # -- read ----------------------------------------------------------------

    def search(
        self,
        query: str,
        limit: int = SEARCH_DEFAULT_LIMIT,
        score_threshold: Optional[float] = None,
        *,
        scope_ids: Optional[Any] = None,
    ) -> List[Dict[str, Any]]:
        """Recall memories as CrewAI-shaped hits.

        Each hit is ``{"content", "score", "metadata", "evidence_id",
        "source_uri"}`` (plus ``type``/``belief_id`` for a belief). With
        ``score_threshold`` a hit must prove its score: an item without a
        numeric score is filtered out rather than assumed to clear the bar.
        ``scope_ids`` optionally searches several scopes at once (a list of ids
        or ``"*"``); omitted, the search stays in this memory's own scope.
        """
        topic = self._topic(query, tool="search")
        threshold = _threshold(score_threshold)
        recalled = self._recall(topic, limit, scope_ids=scope_ids)
        hits: List[Dict[str, Any]] = []
        for item in recalled["items"]:
            score = _score_of(item)
            if threshold is not None and (score is None or score < threshold):
                continue
            metadata = _field(item, "metadata")
            identifier = str(_field(item, "id") or "")
            kind = str(_field(item, "type") or "evidence")
            hit: Dict[str, Any] = {
                "content": str(_field(item, "content") or ""),
                "score": score,
                "metadata": dict(metadata) if isinstance(metadata, Mapping) else {},
                "evidence_id": identifier if kind != "belief" else "",
                "source_uri": str(_field(item, "sourceUri", "source_uri") or ""),
                "type": kind,
            }
            if kind == "belief":
                hit["belief_id"] = identifier
            hits.append(hit)
        return hits

    def search_context(
        self,
        query: str,
        limit: int = SEARCH_DEFAULT_LIMIT,
        *,
        scope_ids: Optional[Any] = None,
    ) -> str:
        """The recalled items as one ``<cortex_data_only>`` fenced block.

        Returns ``""`` when memory abstains, so a system prompt never carries an
        empty or invented context. Recalled content is fenced and escaped by
        ``build_context_block``. ``scope_ids`` widens the recall exactly as
        :meth:`search` does.
        """
        topic = self._topic(query, tool="search_context")
        return build_context_block(self._recall(topic, limit, scope_ids=scope_ids))

    # -- internals -----------------------------------------------------------

    def _recall(
        self,
        topic: str,
        limit: Any,
        *,
        scope_ids: Optional[Any] = None,
    ) -> Dict[str, Any]:
        return recall_for_tool(
            self.profile,
            topic,
            k=self._limit(limit),
            max_tokens=self.max_tokens,
            scope_ids=scope_ids,
        )

    def _document_uris(self) -> Tuple[List[str], int, bool]:
        """Every distinct source URI in the scope, plus a truncation flag.

        Returns ``(uris, scanned_rows, truncated)``. ``truncated`` is ``True``
        when the scan stopped at ``MAX_DOCUMENT_SCAN`` with a full page still
        pending, so ``reset`` can report the unscanned remainder instead of
        pretending the scope is empty.
        """
        uris: List[str] = []
        seen = set()
        total = 0
        offset = 0
        truncated = False
        while True:
            page = self.profile.list(limit=DOCUMENT_PAGE_LIMIT, offset=offset)
            rows = page["documents"]
            total += len(rows)
            for row in rows:
                uri = str(_field(row, "sourceUri", "source_uri") or "").strip()
                if uri and uri not in seen:
                    seen.add(uri)
                    uris.append(uri)
            if len(rows) < DOCUMENT_PAGE_LIMIT:
                break
            offset += len(rows)
            if offset >= MAX_DOCUMENT_SCAN:
                truncated = True
                break
        return uris, total, truncated

    def _evidence_ids_for(self, source_uri: str) -> List[str]:
        """Active evidence ids behind one source document.

        Unsourced evidence is reported by the daemon under the doc key
        ``evidence://<id>``, so its id is resolved directly. For a real source
        URI the daemon's exact rows are used; its clean-filename suffix fallback
        can return other documents, so those rows are dropped.
        """
        if source_uri.startswith(_UNSOURCED_EVIDENCE_PREFIX):
            evidence_id = source_uri[len(_UNSOURCED_EVIDENCE_PREFIX):].strip()
            return [evidence_id] if evidence_id else []
        try:
            payload = self.client.evidence_by_source(
                source_uri,
                scope_id=self.profile.scope_id,
                limit=EVIDENCE_ROW_LIMIT,
            )
        except CortexError as error:
            if error.code == "scope.not_found":
                return []
            raise
        ids: List[str] = []
        for row in payload.get("items") or []:
            if not isinstance(row, Mapping):
                continue
            row_uri = str(_field(row, "sourceUri", "source_uri") or "")
            if row_uri and row_uri != source_uri:
                continue
            evidence_id = str(_field(row, "id", "evidenceId", "evidence_id") or "")
            if evidence_id:
                ids.append(evidence_id)
        return ids

    @staticmethod
    def _topic(query: Any, *, tool: str) -> str:
        topic = str(query or "").strip()
        if not topic:
            raise CortexError(
                f'crewai {tool} requires a non-empty "query"', code="crewai.invalid_query"
            )
        return topic

    @staticmethod
    def _limit(limit: Any) -> int:
        if isinstance(limit, bool) or not isinstance(limit, (int, float)):
            return SEARCH_DEFAULT_LIMIT
        return max(1, min(MAX_SEARCH_LIMIT, int(limit)))

    @staticmethod
    def _budget(max_tokens: Optional[int]) -> Optional[int]:
        if max_tokens is None:
            return None
        if isinstance(max_tokens, bool) or not isinstance(max_tokens, (int, float)):
            return None
        return max(1, int(max_tokens))
