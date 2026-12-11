"""LangGraph ``BaseStore``-shaped store backed by Cortex's signed records.

Drop-in shape, not a new storage engine: ``put`` writes one immutable evidence
row, ``get`` resolves the current value by exact ``sourceUri`` lookup
(``GET /v1/evidence/by-source``), ``search`` recalls over a namespace and
returns one item per key, and ``delete`` retracts **every** active row for the
key through the tombstone + cascade path. Every operation therefore keeps
Cortex's Ed25519 signing, content addressing and auditable deletion receipts.

Overwrites and deletes
----------------------

Evidence is immutable and content-addressed, so ``put`` of a new value appends
a row instead of mutating one. ``get`` returns the **newest** active row
(highest ``recordedAt``, ties broken by the daemon's ``seq`` order), ``search``
deduplicates by ``(namespace, key)`` and keeps only that newest row, and
``delete`` retracts **all** active rows for the key — after a delete, ``get``
returns ``None`` even if the key was overwritten many times.

``delete`` also writes a Cortex value-keyed tombstone for each retracted row
(OB-09: *correct, don't delete*). That tombstone blocks the exact forgotten
value from being recorded again in the scope, so a deleted value cannot be
silently resurrected by a retry or a re-ingest. Store a different value if the
key must come back.

Namespaces and scopes
---------------------

Namespaces map onto Cortex scopes: ``namespace_prefix`` plus the sanitized
``":"``-joined segments is the scope id, so ``("chat", "agent-1")`` under the
default prefix lives in ``scope:lg:chat:agent-1``. Cortex scope ids must match
``scope[:A-Za-z0-9_:-]{1,64}``, so a segment that is not
``[A-Za-z0-9_-]+`` (or that already looks like an encoded segment) is replaced
by ``q<12 hex of sha256>``. That mapping is deterministic and one-to-one:
``("a:b",)`` and ``("a","b")`` are distinct scopes, never aliases. An empty
namespace segment raises :class:`ValueError` instead of being dropped.

Cortex scopes are flat, so ``search`` resolves its namespace prefix to exactly
one scope — pass the namespace you wrote under (LangGraph itself usually
searches one namespace). An empty prefix addresses a reserved scope that holds
no rows, so cross-namespace search returns ``[]`` rather than guessing.

Example::

    from cortex_memory import CortexClient
    from cortex_memory.integrations.langgraph import CortexBaseStore

    store = CortexBaseStore(CortexClient())
    store.put(("chat", "agent-1"), "prefs", {"tone": "terse"})
    item = store.get(("chat", "agent-1"), "prefs")        # CortexStoreItem
    print(item.value, item.updated_at)
    for hit in store.search(("chat", "agent-1"), "prefs"):
        print(hit.key, hit.value)
    store.delete(("chat", "agent-1"), "prefs", reason="user asked to forget")
"""

from __future__ import annotations

import hashlib
import json
import re
import threading
import urllib.parse
from dataclasses import dataclass, field
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

from ..client import CortexClient, CortexError, validate_forget_reason

__all__ = [
    "CortexBaseStore",
    "CortexStoreItem",
    "DEFAULT_NAMESPACE_PREFIX",
    "MAX_SCOPE_ID_LENGTH",
    "SCOPE_ID_PATTERN",
    "STORE_SOURCE_CLASS",
    "STORE_SOURCE_SCHEME",
    "encode_namespace_segment",
]

DEFAULT_NAMESPACE_PREFIX = "scope:lg:"
STORE_SOURCE_SCHEME = "cortex-store://"
STORE_SOURCE_CLASS = "langgraph_store"

#: The daemon's scope-id contract: ``scope`` plus 1-64 allowed characters.
SCOPE_ID_PATTERN = re.compile(r"scope[:A-Za-z0-9_:-]{1,64}")
MAX_SCOPE_ID_LENGTH = len("scope") + 64

_NAMESPACE_PREFIX_PATTERN = re.compile(r"scope:(?:[A-Za-z0-9_-]+:)*")
_PLAIN_SEGMENT_PATTERN = re.compile(r"[A-Za-z0-9_-]+")
_ENCODED_SEGMENT_PATTERN = re.compile(r"q[0-9a-f]{12}")

#: Retrieval budget for one value; store values are small JSON documents.
MAX_LOOKUP_TOKENS = 32_000
LOOKUP_K = 8
_SEARCH_OVERFETCH = 4
#: The daemon caps ``/v1/evidence/by-source`` at 500 rows.
EVIDENCE_ROW_LIMIT = 500

#: Reserved scope for an empty search prefix; it can never collide with a real
#: namespace because an encoded segment is always a hash of a non-empty string.
_ALL_NAMESPACES_SENTINEL = "q" + hashlib.sha256(b"").hexdigest()[:12]


@dataclass(frozen=True)
class CortexStoreItem:
    """One stored (namespace, key) value, matching LangGraph's ``Item`` shape.

    ``value`` is the stored document; ``created_at`` is the first write and
    ``updated_at`` the newest one (both epoch milliseconds, as Cortex reports
    them).
    """

    namespace: Tuple[str, ...]
    key: str
    value: Any
    evidence_id: str = ""
    score: float = 0.0
    created_at: Optional[int] = None
    updated_at: Optional[int] = None
    metadata: Dict[str, Any] = field(default_factory=dict)


def encode_namespace_segment(segment: str) -> str:
    """Map one namespace segment into the scope-id alphabet, one-to-one.

    A segment made of ``[A-Za-z0-9_-]`` that does not already look like an
    encoded segment passes through verbatim; anything else (a literal ``:``, a
    space, a ``%`` …) becomes ``q<12 hex of sha256(segment)>``. Because the
    pass-through set excludes the encoded shape, two distinct namespaces can
    never share a scope id — ``("a:b",)`` and ``("a","b")`` stay apart.
    """
    text = str(segment)
    if _PLAIN_SEGMENT_PATTERN.fullmatch(text) and not _ENCODED_SEGMENT_PATTERN.fullmatch(
        text
    ):
        return text
    return f"q{hashlib.sha256(text.encode('utf-8')).hexdigest()[:12]}"


def _field(source: Any, *names: str) -> Any:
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


def _int_or_none(value: Any) -> Optional[int]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return int(value)


def _namespace_parts(namespace: Any, *, allow_empty: bool = False) -> Tuple[str, ...]:
    """Normalize a namespace into verbatim parts, rejecting empty segments.

    Empty and whitespace-only segments raise :class:`ValueError` instead of
    being filtered out, so ``("x", "", "y")`` never aliases ``("x", "y")``.
    """
    if isinstance(namespace, str):
        raw: Sequence[Any] = [namespace]
    elif isinstance(namespace, (tuple, list)):
        raw = list(namespace)
    else:
        raise ValueError("namespace must be a tuple, list or string")
    if not raw:
        if allow_empty:
            return ()
        raise ValueError("namespace must be non-empty")
    parts: List[str] = []
    for index, part in enumerate(raw):
        if not isinstance(part, str):
            raise ValueError(f"namespace segment {index} must be a string")
        if not part.strip():
            raise ValueError(f"namespace segment {index} must be non-empty")
        parts.append(part)
    return tuple(parts)


class CortexBaseStore:
    """A ``BaseStore``-shaped memory store over one Cortex client.

    Every method is synchronous, matching LangGraph's ``BaseStore``. Scopes are
    created lazily on the first ``put`` for a namespace and only once per store
    instance; reading a never-written namespace returns ``None``/``[]`` rather
    than raising.
    """

    def __init__(
        self,
        client: CortexClient,
        namespace_prefix: str = DEFAULT_NAMESPACE_PREFIX,
    ) -> None:
        if not isinstance(client, CortexClient):
            raise CortexError("CortexBaseStore requires a CortexClient", code="invalid_options")
        prefix = str(namespace_prefix or "").strip()
        if not _NAMESPACE_PREFIX_PATTERN.fullmatch(prefix):
            raise ValueError(
                "namespace_prefix must be 'scope:' or 'scope:' followed by "
                "[A-Za-z0-9_-] segments, each ending with ':' "
                "(e.g. 'scope:lg:')"
            )
        self.client = client
        self.namespace_prefix = prefix
        self._ready_scopes: set = set()
        self._lock = threading.Lock()

    def __repr__(self) -> str:
        return f"CortexBaseStore(prefix={self.namespace_prefix!r}, client={self.client!r})"

    # -- store API -----------------------------------------------------------

    def put(self, namespace: Any, key: str, value: Any) -> str:
        """Write one value; returns the signed evidence id that holds it."""
        parts = _namespace_parts(namespace)
        name = self._key(key)
        scope_id = self._scope_for(parts)
        self._ensure_scope(scope_id, parts)
        payload = self.client.record(
            self._document(parts, name, value),
            scope_id=scope_id,
            source_uri=self._source_uri(parts, name),
            source_class=STORE_SOURCE_CLASS,
            metadata={"namespace": list(parts), "key": name, "store": "langgraph"},
        )
        return str(_field(payload, "evidenceId", "evidence_id", "id") or "")

    def get(self, namespace: Any, key: str) -> Optional[CortexStoreItem]:
        """Read the current value, or ``None`` when nothing is stored.

        Returns a :class:`CortexStoreItem`, so callers read ``item.value``
        exactly like they do for LangGraph's ``BaseStore.get``.
        """
        parts = _namespace_parts(namespace)
        name = self._key(key)
        return self._current_item(parts, name)

    def search(
        self,
        namespace_prefix: Any,
        query: str = "",
        *,
        limit: int = 5,
        scope_ids: Optional[Any] = None,
    ) -> List[CortexStoreItem]:
        """Recall over one namespace and return one item per key.

        Results are deduplicated by ``(namespace, key)`` and always carry the
        newest active value for that key, so an overwritten key appears once.
        ``scope_ids`` optionally widens the recall to several scopes (a list of
        ids or ``"*"``); every hit is still filtered to this namespace prefix,
        so a widened search never returns another prefix's keys.
        """
        parts = _namespace_parts(namespace_prefix, allow_empty=True)
        wanted = max(1, int(limit or 5))
        scope_id = self._scope_for(parts)
        uri_prefix = (
            f"{STORE_SOURCE_SCHEME}{'/'.join(self._quote(part) for part in parts)}/"
            if parts
            else STORE_SOURCE_SCHEME
        )
        try:
            if scope_ids is None:
                payload = self.client.recall(
                    str(query or " ".join(parts)),
                    scope_id=scope_id,
                    k=max(wanted * _SEARCH_OVERFETCH, wanted),
                    max_tokens=MAX_LOOKUP_TOKENS,
                )
            else:
                payload = self.client.recall(
                    str(query or " ".join(parts)),
                    scope_ids=scope_ids,
                    k=max(wanted * _SEARCH_OVERFETCH, wanted),
                    max_tokens=MAX_LOOKUP_TOKENS,
                )
        except CortexError as error:
            if error.code == "scope.not_found":
                return []
            raise
        ordered_keys: List[Tuple[str, str]] = []
        seen = set()
        for item in payload.get("items") or []:
            if not isinstance(item, Mapping):
                continue
            source_uri = str(_field(item, "sourceUri", "source_uri") or "")
            if not source_uri.startswith(uri_prefix):
                continue
            parsed = self._parse_document(_field(item, "content"), source_uri)
            if parsed is None:
                continue
            namespace_value, key_value, _ = parsed
            identity = (namespace_value or parts, key_value)
            if not identity[1] or identity in seen:
                continue
            seen.add(identity)
            ordered_keys.append(identity)
            if len(ordered_keys) >= wanted:
                break
        results: List[CortexStoreItem] = []
        for namespace_value, key_value in ordered_keys:
            current = self._current_item(namespace_value, key_value)
            if current is not None:
                results.append(current)
        return results

    def delete(self, namespace: Any, key: str, reason: str = "langgraph store delete") -> bool:
        """Retract every active row for the key; ``True`` when anything was live.

        Each retraction also writes a Cortex value-keyed tombstone (OB-09), so
        the exact forgotten value cannot be re-recorded in that scope.
        """
        parts = _namespace_parts(namespace)
        name = self._key(key)
        text = validate_forget_reason(reason)
        scope_id = self._scope_for(parts)
        rows = self._active_rows(scope_id, self._source_uri(parts, name))
        if not rows:
            return False
        for row in rows:
            evidence_id = str(_field(row, "id", "evidenceId", "evidence_id") or "")
            if not evidence_id:
                raise CortexError(
                    f"no evidence id for {self._source_uri(parts, name)}",
                    code="store.missing_evidence_id",
                )
            self.client.forget(evidence_id=evidence_id, reason=text, scope_id=scope_id)
        return True

    # -- internals -----------------------------------------------------------

    def _current_item(self, parts: Tuple[str, ...], name: str) -> Optional[CortexStoreItem]:
        scope_id = self._scope_for(parts)
        source_uri = self._source_uri(parts, name)
        rows = self._active_rows(scope_id, source_uri)
        if not rows:
            return None
        latest = rows[-1]
        parsed = self._parse_document(_field(latest, "content"), source_uri)
        if parsed is None:
            raise CortexError(
                f"stored value for {source_uri} is not a valid Cortex store document",
                code="store.invalid_value",
            )
        namespace_value, key_value, value = parsed
        created_at = _int_or_none(_field(rows[0], "recordedAt", "recorded_at"))
        updated_at = _int_or_none(_field(latest, "recordedAt", "recorded_at"))
        return CortexStoreItem(
            namespace=namespace_value or parts,
            key=key_value or name,
            value=value,
            evidence_id=str(_field(latest, "id", "evidenceId", "evidence_id") or ""),
            created_at=created_at,
            updated_at=updated_at,
            metadata={"sourceUri": source_uri, "versions": len(rows)},
        )

    def _active_rows(self, scope_id: str, source_uri: str) -> List[Mapping[str, Any]]:
        """Active evidence rows for one exact ``sourceUri``, oldest first."""
        try:
            payload = self.client.evidence_by_source(
                source_uri,
                scope_id=scope_id,
                limit=EVIDENCE_ROW_LIMIT,
            )
        except CortexError as error:
            if error.code == "scope.not_found":
                return []
            raise
        rows = [
            row
            for row in (payload.get("items") or [])
            if isinstance(row, Mapping)
            # The daemon falls back to a filename suffix match; keep exact rows only.
            and str(_field(row, "sourceUri", "source_uri") or "") == source_uri
        ]
        # The daemon returns seq order (oldest first); sort by recordedAt with a
        # stable pass so same-millisecond writes keep their seq order and the
        # last element stays the newest.
        rows.sort(key=lambda row: _int_or_none(_field(row, "recordedAt", "recorded_at")) or 0)
        return rows

    def _ensure_scope(self, scope_id: str, parts: Tuple[str, ...]) -> None:
        if scope_id in self._ready_scopes:
            return
        with self._lock:
            if scope_id in self._ready_scopes:
                return
            self.client.create_scope(scope_id, f"langgraph:{'/'.join(parts)}", "private")
            self._ready_scopes.add(scope_id)

    def _scope_for(self, parts: Tuple[str, ...]) -> str:
        if not parts:
            identifier = f"{self.namespace_prefix}{_ALL_NAMESPACES_SENTINEL}"
        else:
            encoded = ":".join(encode_namespace_segment(part) for part in parts)
            identifier = f"{self.namespace_prefix}{encoded}"
        if not SCOPE_ID_PATTERN.fullmatch(identifier):
            raise ValueError(
                f"namespace maps to invalid Cortex scope id {identifier!r} "
                f"(must match {SCOPE_ID_PATTERN.pattern} and be at most "
                f"{MAX_SCOPE_ID_LENGTH} characters)"
            )
        return identifier

    @staticmethod
    def _key(key: Any) -> str:
        name = str(key or "").strip()
        if not name:
            raise ValueError("key must be non-empty")
        return name

    @staticmethod
    def _quote(part: str) -> str:
        return urllib.parse.quote(part, safe="")

    def _source_uri(self, parts: Tuple[str, ...], name: str) -> str:
        path = "/".join(self._quote(part) for part in parts)
        return f"{STORE_SOURCE_SCHEME}{path}/{self._quote(name)}"

    @staticmethod
    def _document(parts: Tuple[str, ...], name: str, value: Any) -> str:
        try:
            body = json.dumps(value, sort_keys=True, ensure_ascii=False)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"store value is not JSON-serializable: {exc}") from exc
        return json.dumps(
            {"namespace": list(parts), "key": name, "value": json.loads(body)},
            sort_keys=True,
            ensure_ascii=False,
        )

    @staticmethod
    def _parse_document(
        content: Any, source_uri: str
    ) -> Optional[Tuple[Tuple[str, ...], str, Any]]:
        if not isinstance(content, str) or not content.strip():
            return None
        try:
            parsed = json.loads(content)
        except ValueError:
            return None
        if not isinstance(parsed, Mapping) or "value" not in parsed:
            return None
        raw_namespace = parsed.get("namespace")
        namespace = (
            tuple(str(part) for part in raw_namespace)
            if isinstance(raw_namespace, list)
            else ()
        )
        return namespace, str(parsed.get("key") or ""), parsed["value"]
