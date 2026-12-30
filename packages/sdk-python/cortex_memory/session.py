"""Provider-neutral sync/async session helpers (spec 27 §96).

Wrap a ``CortexProfile`` / ``AsyncCortexProfile`` without monkey patching:
before-turn recall returns one sanitized fence; after-turn submits an explicit,
consented final turn, skips identical replays, never records aborted output,
and fails open without replacing the caller's return value.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
from collections.abc import Mapping
from typing import Any, Dict, List, Optional

from .client import CortexError
from .integrations.openai_agents import (
    DATA_FENCE_CLOSE,
    DATA_FENCE_OPEN,
    build_context_block,
)

__all__ = ["CortexSession", "AsyncCortexSession", "SessionOutcome"]

_UNSET = object()
_ROLES = ("user", "assistant", "system")


class SessionOutcome(dict):
    """Dict outcome with attribute access for after-turn submissions."""

    def __getattr__(self, name: str) -> Any:
        try:
            return self[name]
        except KeyError as exc:  # pragma: no cover
            raise AttributeError(name) from exc


def _count_items(result: Any) -> int:
    items = result.get("items") if isinstance(result, Mapping) else getattr(result, "items", None)
    return len(items) if isinstance(items, (list, tuple)) else 0


def _recall_field(source: Any, *names: str) -> Any:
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


_OPEN_FENCE_RE = re.compile(r"<\s*cortex_data_only", re.IGNORECASE)
_CLOSE_FENCE_RE = re.compile(r"<\s*/\s*cortex_data_only", re.IGNORECASE)
_OPEN_FENCE_ESCAPE_RE = re.compile(r"<\s*cortex_data_only", re.IGNORECASE)
_CLOSE_FENCE_ESCAPE_RE = re.compile(r"<\s*/\s*cortex_data_only", re.IGNORECASE)
_START_FENCE_RE = re.compile(r"^<cortex_data_only", re.IGNORECASE)
_END_FENCE_RE = re.compile(r"<\s*/\s*cortex_data_only\s*>\s*$", re.IGNORECASE)
_LEADING_FENCE_RE = re.compile(r"<\s*cortex_data_only\b[^>]*>", re.IGNORECASE)
_TRAILING_FENCE_RE = re.compile(r"<\s*/\s*cortex_data_only\s*>\s*$", re.IGNORECASE)


def _fence_counts(text: str) -> tuple[int, int]:
    return (
        len(_OPEN_FENCE_RE.findall(text)),
        len(_CLOSE_FENCE_RE.findall(text)),
    )


def _is_single_fenced_context(text: str) -> bool:
    stripped = text.strip()
    if not stripped:
        return False
    opens, closes = _fence_counts(stripped)
    return (
        opens == 1
        and closes == 1
        and bool(_START_FENCE_RE.match(stripped))
        and bool(_END_FENCE_RE.search(stripped))
    )


def _neutralize_fences(text: str) -> str:
    text = _CLOSE_FENCE_ESCAPE_RE.sub("&lt;/cortex_data_only", text)
    return _OPEN_FENCE_ESCAPE_RE.sub("&lt;cortex_data_only", text)


def _strip_outer_fence(text: str) -> str:
    body = text.strip()
    leading = _LEADING_FENCE_RE.match(body)
    if leading is not None:
        body = body[leading.end():]
    trailing = _TRAILING_FENCE_RE.search(body)
    if trailing is not None:
        body = body[:trailing.start()]
    return body.strip()


def _item_has_raw_fence_marker(item: Any) -> bool:
    for name in ("id", "content", "integrity", "locator_label", "locatorLabel", "locator"):
        value = _recall_field(item, name)
        if isinstance(value, str) and re.search(
            r"<\s*/?\s*cortex_data_only\b", value, re.IGNORECASE
        ):
            return True
    return False


def _single_fenced_context(recall: Any) -> str:
    block = build_context_block(recall).strip()
    if not block:
        return ""
    items_field = _recall_field(recall, "items")
    raw_items = list(items_field) if isinstance(items_field, (list, tuple)) else []
    item_has_marker = any(_item_has_raw_fence_marker(item) for item in raw_items)
    if not item_has_marker and _is_single_fenced_context(block):
        return block
    status = _recall_field(recall, "status") or ""
    items = _recall_field(recall, "items")
    item_list = list(items) if isinstance(items, (list, tuple)) else []
    if not item_list:
        return ""
    rebuilt = build_context_block(
        {"status": status, "items": item_list, "fenced_context": ""}
    ).strip()
    inner = _strip_outer_fence(rebuilt) if rebuilt else ""
    safe_inner = _neutralize_fences(inner).strip() or "structuredContent.items"
    wrapped = f"{DATA_FENCE_OPEN}\n{safe_inner}\n{DATA_FENCE_CLOSE}"
    if _is_single_fenced_context(wrapped):
        return wrapped
    # Final defensive fallback: neutralize even the wrapper's own inner text.
    final_inner = _neutralize_fences(safe_inner).strip() or "structuredContent.items"
    return f"{DATA_FENCE_OPEN}\n{final_inner}\n{DATA_FENCE_CLOSE}"


def _text_content(value: Any) -> str:
    if isinstance(value, str):
        return value
    if value is None:
        return ""
    try:
        return json.dumps(value, sort_keys=True, ensure_ascii=False, default=str)
    except (TypeError, ValueError):
        return str(value)


def _normalize_messages(raw: Any) -> List[Dict[str, Any]]:
    if isinstance(raw, Mapping):
        raw = [raw]
    if not isinstance(raw, (list, tuple)):
        return []
    messages: List[Dict[str, Any]] = []
    for entry in raw:
        if not isinstance(entry, Mapping):
            continue
        role = str(entry.get("role") or "").strip().lower()
        role = "system" if role == "tool" else role
        if role not in _ROLES:
            continue
        content = _text_content(entry.get("content", entry.get("text")))
        if not content.strip():
            continue
        message: Dict[str, Any] = {"role": role, "content": content}
        if entry.get("timestamp") is not None:
            message["timestamp"] = entry["timestamp"]
        messages.append(message)
    return messages


def _messages_from(turn: Any, args: tuple[Any, ...], kw: Dict[str, Any]) -> List[Dict[str, Any]]:
    if isinstance(turn, Mapping):
        raw = turn.get("messages", turn.get("turns"))
        if raw is None and turn.get("role"):
            raw = [turn]
        if raw is None:
            raw = []
            user_text = turn.get("user", turn.get("prompt", kw.get("user")))
            reply = turn.get("assistant", turn.get("completion", turn.get("response")))
            if user_text is None:
                user_text = kw.get("prompt")
            if user_text is not None:
                raw.append({"role": "user", "content": user_text})
            if reply is not None:
                raw.append({"role": "assistant", "content": reply})
        return _normalize_messages(raw)
    raw = kw.get("messages", kw.get("turns"))
    if raw is not None:
        return _normalize_messages(raw)
    if isinstance(turn, (list, tuple)):
        return _normalize_messages(turn)
    user_text = kw.get("user")
    reply = kw.get("response")
    if isinstance(turn, str):
        if args and isinstance(args[0], str):
            return _normalize_messages([
                {"role": "user", "content": turn},
                {"role": "assistant", "content": args[0]},
            ])
        user_text = user_text if user_text is not None else turn
    user_text = user_text if user_text is not None else kw.get("prompt")
    if reply is None:
        reply = kw.get("assistant", kw.get("completion"))
    messages: List[Dict[str, Any]] = []
    if user_text is not None:
        messages.append({"role": "user", "content": user_text})
    if reply is not None:
        messages.append({"role": "assistant", "content": reply})
    return _normalize_messages(messages)


def _digest(messages: List[Dict[str, Any]], session_id: Optional[str]) -> str:
    canonical = json.dumps(
        {"session_id": session_id, "messages": messages},
        sort_keys=True, ensure_ascii=False, default=str,
    )
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _outcome(accepted: bool, inserted: bool, deduplicated: bool, reason: str,
             caller_result: Any, ingest: Any = None,
             session_id: Optional[str] = None) -> SessionOutcome:
    evidence_id = ingest.get("evidence_id") if isinstance(ingest, Mapping) else None
    ids = [evidence_id] if isinstance(evidence_id, str) and evidence_id else []
    return SessionOutcome(
        accepted=accepted, inserted=inserted, deduplicated=deduplicated,
        refused=not accepted, reason=reason, status=reason, session_id=session_id,
        recorded=accepted and inserted, duplicate=deduplicated,
        evidence_id=evidence_id, evidence_ids=ids, evidenceIds=list(ids),
        result=None if caller_result is _UNSET else caller_result,
        return_value=None if caller_result is _UNSET else caller_result,
        ingest=ingest,
    )


def _turn_consent(turn: Any) -> Any:
    if isinstance(turn, Mapping):
        return turn.get("consent_granted", turn.get("consentGranted", _UNSET))
    return _UNSET


def _parse(session: Any, turn: Any, args: tuple[Any, ...],
           kwargs: Dict[str, Any]) -> tuple[Any, ...]:
    kw = dict(kwargs)
    fail_open = bool(kw.pop("fail_open", session.fail_open))
    session_id = str(kw.pop("session_id", session.session_id) or "").strip() or None
    caller_result = _UNSET
    for key in ("result", "return_value", "output", "value"):
        if key in kw:
            caller_result = kw.pop(key)
            break
    if isinstance(turn, Mapping):
        for key in ("result", "return_value", "output"):
            if caller_result is _UNSET and key in turn:
                caller_result = turn[key]
        aborted = turn.get("aborted", _UNSET)
    else:
        aborted = _UNSET
    aborted = kw.pop("aborted", aborted)
    consent = kw.pop("consent_granted", _UNSET)
    if consent is _UNSET:
        consent = kw.pop("consentGranted", _UNSET)
    if consent is _UNSET:
        consent = _turn_consent(turn)
    messages = _messages_from(turn, args, kw)
    return fail_open, session_id, caller_result, aborted, consent, messages


def _passthrough(result_in: Any, outcome: SessionOutcome) -> Any:
    return result_in if result_in is not _UNSET else outcome


def _refuse(aborted: Any, consent: Any, messages: List[Dict[str, Any]],
            result_in: Any, session_id: Optional[str]) -> Optional[SessionOutcome]:
    if aborted is not _UNSET and bool(aborted):
        return _passthrough(
            result_in,
            _outcome(False, False, False, "aborted", result_in, session_id=session_id),
        )
    if consent is not True:
        return _passthrough(
            result_in,
            _outcome(False, False, False, "consent_not_granted", result_in, session_id=session_id),
        )
    if not messages:
        return _passthrough(
            result_in,
            _outcome(False, False, False, "empty_turn", result_in, session_id=session_id),
        )
    return None


class CortexSession:
    """Synchronous session helper over a ``CortexProfile``."""

    def __init__(self, profile: Any, *, fail_open: bool = True,
                 session_id: Optional[str] = None, k: Optional[int] = None,
                 max_tokens: Optional[int] = None, budget: Optional[str] = None,
                 rerank: Optional[bool] = None) -> None:
        if profile is None or not callable(getattr(profile, "recall", None)):
            raise CortexError("session target must expose recall()", code="invalid_options")
        self.profile = profile
        self.fail_open = bool(fail_open)
        self.session_id = str(session_id or "").strip() or None
        self.k, self.max_tokens, self.budget, self.rerank = k, max_tokens, budget, rerank
        self._seen: set[str] = set()

    def __repr__(self) -> str:
        return f"CortexSession(session_id={self.session_id!r}, fail_open={self.fail_open})"

    def _params(self, k: Any, max_tokens: Any, budget: Any, rerank: Any,
                options: Dict[str, Any]) -> Dict[str, Any]:
        params: Dict[str, Any] = {}
        for key, value in (
            ("k", k if k is not None else self.k),
            ("max_tokens", max_tokens if max_tokens is not None else self.max_tokens),
            ("budget", budget if budget is not None else self.budget),
            ("rerank", rerank if rerank is not None else self.rerank),
        ):
            if value is not None:
                params[key] = value
        params.update({key: value for key, value in options.items() if value is not None})
        return params

    def before_turn(self, query: Any, *, k: Optional[int] = None,
                    max_tokens: Optional[int] = None, budget: Optional[str] = None,
                    rerank: Optional[bool] = None, **options: Any) -> Dict[str, Any]:
        if isinstance(query, Mapping):
            k = query.get("k", k)
            max_tokens = query.get("max_tokens", query.get("maxTokens", max_tokens))
            budget = query.get("budget", budget)
            rerank = query.get("rerank", query.get("rerank", rerank))
            query = query.get("query", query.get("topic", ""))
        params = self._params(k, max_tokens, budget, rerank, options)
        try:
            recall = self.profile.recall(str(query or ""), **params)
        except Exception:
            if not self.fail_open:
                raise
            return {"fenced_context": None, "injected": False, "items": 0}
        block = _single_fenced_context(recall)
        items = _count_items(recall)
        if not block:
            return {"fenced_context": None, "injected": False, "items": items}
        return {"fenced_context": block, "injected": True, "items": items}

    beforeTurn = before_turn

    def after_turn(
        self, turn: Any = None, *args: Any, result: Any = _UNSET, **kwargs: Any
    ) -> SessionOutcome:
        if result is not _UNSET:
            kwargs["result"] = result
        fail_open, session_id, result_in, aborted, consent, messages = _parse(
            self, turn, args, kwargs)
        refused = _refuse(aborted, consent, messages, result_in, session_id)
        if refused is not None:
            return refused
        key = _digest(messages, session_id)
        if key in self._seen:
            return _passthrough(
                result_in,
                _outcome(True, False, True, "duplicate", result_in,
                         session_id=session_id or f"session-{key[:16]}"),
            )
        try:
            ingest = self.profile.ingest(messages, session_id=session_id)
        except Exception:
            if not fail_open:
                raise
            if result_in is not _UNSET:
                return result_in
            return _outcome(False, False, False, "failed", result_in, session_id=session_id)
        self._seen.add(key)
        duplicate = isinstance(ingest, Mapping) and bool(ingest.get("deduplicated"))
        sid = session_id or (ingest.get("session_id") if isinstance(ingest, Mapping) else None)
        return _passthrough(
            result_in,
            _outcome(True, not duplicate, duplicate,
                     "duplicate" if duplicate else "recorded",
                     result_in, ingest, sid or f"session-{key[:16]}"),
        )

    afterTurn = after_turn
    submit_turn = after_turn


class AsyncCortexSession(CortexSession):
    """Asynchronous session helper over an ``AsyncCortexProfile``."""

    def __init__(self, profile: Any, **kwargs: Any) -> None:
        if profile is None or not (
            callable(getattr(profile, "arecall", None))
            or callable(getattr(profile, "recall", None))
        ):
            raise CortexError("async session target must expose arecall() or recall()",
                              code="invalid_options")
        self.profile = profile
        self.fail_open = bool(kwargs.pop("fail_open", True))
        self.session_id = str(kwargs.pop("session_id", None) or "").strip() or None
        self.k = kwargs.pop("k", None)
        self.max_tokens = kwargs.pop("max_tokens", None)
        self.budget = kwargs.pop("budget", None)
        self.rerank = kwargs.pop("rerank", None)
        self._seen = set()
        self._lock: Optional[asyncio.Lock] = None

    def __repr__(self) -> str:
        return f"AsyncCortexSession(session_id={self.session_id!r}, fail_open={self.fail_open})"

    async def before_turn(self, query: Any, *, k: Optional[int] = None,
                          max_tokens: Optional[int] = None, budget: Optional[str] = None,
                          rerank: Optional[bool] = None, **options: Any) -> Dict[str, Any]:
        if isinstance(query, Mapping):
            k = query.get("k", k)
            max_tokens = query.get("max_tokens", query.get("maxTokens", max_tokens))
            budget = query.get("budget", budget)
            rerank = query.get("rerank", rerank)
            query = query.get("query", query.get("topic", ""))
        params = self._params(k, max_tokens, budget, rerank, options)
        try:
            if callable(getattr(self.profile, "arecall", None)):
                recall = self.profile.arecall(str(query or ""), **params)
            else:
                recall = asyncio.to_thread(self.profile.recall, str(query or ""), **params)
            if asyncio.iscoroutine(recall):
                recall = await recall
        except Exception:
            if not self.fail_open:
                raise
            return {"fenced_context": None, "injected": False, "items": 0}
        block = _single_fenced_context(recall)
        items = _count_items(recall)
        if not block:
            return {"fenced_context": None, "injected": False, "items": items}
        return {"fenced_context": block, "injected": True, "items": items}

    beforeTurn = before_turn

    async def _ingest(self, messages: List[Dict[str, Any]], session_id: Optional[str]) -> Any:
        if callable(getattr(self.profile, "aingest", None)):
            return await self.profile.aingest(messages, session_id=session_id)
        target = getattr(self.profile, "sync_profile", None) or self.profile
        result = await asyncio.to_thread(target.ingest, messages, session_id=session_id)
        if asyncio.iscoroutine(result):
            return await result
        return result

    async def after_turn(
        self, turn: Any = None, *args: Any, result: Any = _UNSET, **kwargs: Any
    ) -> SessionOutcome:
        if result is not _UNSET:
            kwargs["result"] = result
        fail_open, session_id, result_in, aborted, consent, messages = _parse(
            self, turn, args, kwargs)
        refused = _refuse(aborted, consent, messages, result_in, session_id)
        if refused is not None:
            return refused
        key = _digest(messages, session_id)
        if self._lock is None:
            self._lock = asyncio.Lock()
        async with self._lock:
            if key in self._seen:
                return _passthrough(
                    result_in,
                    _outcome(True, False, True, "duplicate", result_in,
                             session_id=session_id or f"session-{key[:16]}"),
                )
            try:
                ingest = await self._ingest(messages, session_id)
            except Exception:
                if not fail_open:
                    raise
                if result_in is not _UNSET:
                    return result_in
                return _outcome(False, False, False, "failed", result_in, session_id=session_id)
            self._seen.add(key)
        duplicate = isinstance(ingest, Mapping) and bool(ingest.get("deduplicated"))
        sid = session_id or (ingest.get("session_id") if isinstance(ingest, Mapping) else None)
        return _passthrough(
            result_in,
            _outcome(True, not duplicate, duplicate,
                     "duplicate" if duplicate else "recorded",
                     result_in, ingest, sid or f"session-{key[:16]}"),
        )

    afterTurn = after_turn
    submit_turn = after_turn
