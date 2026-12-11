"""LiteLLM ``CustomLogger`` drop-in that gives every completion durable memory.

LiteLLM lets one callback object hook a model call: ``log_pre_api_call`` runs
before the request, ``log_success_event`` / ``async_log_success_event`` after a
successful one, ``log_failure_event`` after a failure. :class:`CortexLiteLLMCallback`
implements exactly those four methods, so ``litellm.callbacks = [...]`` accepts
it with no adapter — and nothing here imports ``litellm``: the callback is
duck-typed against the protocol LiteLLM documents, so it works whether or not
LiteLLM is installed.

Two behaviours, both opt-out:

* **Read** — :meth:`CortexLiteLLMCallback.inject_memory_context` recalls the
  profile for the latest user message (or an explicit ``query``) and returns a
  **new** message list whose system prompt carries a data-fenced
  ``<cortex_data_only>`` block; ``log_pre_api_call`` splices that into
  LiteLLM's own mutable ``messages`` list when ``auto_inject`` is on.
* **Write** — ``log_success_event`` records the turn through
  ``profile.ingest``, so a later call can recall it. Only the prompt and the
  completion text are recorded and ``kwargs`` is never persisted, so
  ``api_key`` / ``litellm_params`` credentials can never land in memory. A
  failure is kept in :attr:`CortexLiteLLMCallback.last_failure` with secrets
  redacted, and is never ingested as a turn.

An empty recall abstains (no block is injected), and with ``fail_open=True``
(the default) a daemon that is down degrades the callback to a no-op instead of
breaking the completion.

Example::

    from cortex_memory import CortexClient
    from cortex_memory.integrations.litellm import CortexLiteLLMCallback

    callback = CortexLiteLLMCallback(CortexClient().profile("support"))
    messages = [{"role": "user", "content": "what is the refund window?"}]
    messages = callback.inject_memory_context(messages)   # new list, fenced block
    callback.log_success_event(
        {"model": "gpt-4o-mini", "messages": messages},
        {"choices": [{"message": {"content": "30 days."}}]},
        None,
        None,
    )
"""

from __future__ import annotations

import asyncio
import re
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

from ..client import CortexError
from ..profile import CortexProfile, as_profile, profile_scope_id, recall_for_tool
from .openai_agents import DATA_FENCE_OPEN, build_context_block

__all__ = [
    "CortexLiteLLMCallback",
    "DEFAULT_RECALL_K",
    "MAX_RECALL_TOKENS",
    "redact_secrets",
]

#: Default number of recalled items per injection/recall.
DEFAULT_RECALL_K = 8
#: Upper bound for an explicit ``max_tokens`` budget on one recall.
MAX_RECALL_TOKENS = 32_000
#: Longest failure message kept in ``last_failure`` (single line, redacted).
MAX_FAILURE_LENGTH = 400

#: Credential shapes LiteLLM (and its providers) echo back in exception text.
_SECRET_PATTERNS: Tuple[re.Pattern, ...] = (
    re.compile(r"\bsk-[A-Za-z0-9_\-]{8,}"),
    re.compile(r"\bcortex_(?:rw|ro)_[A-Za-z0-9_\-]{6,}"),
    re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._\-]{8,}"),
    re.compile(r"(?i)\b(?:x-api-key|api[_-]?key|authorization)\b\s*[:=]\s*[^\s,;\"'}]+"),
)


def redact_secrets(text: str, *, replacement: str = "<redacted>") -> str:
    """Replace credential-looking spans so they can never reach memory or logs.

    A failure object from a provider often embeds the request, and therefore the
    key; this is the one place where such text is turned into something safe to
    keep. Ordinary prose is left untouched.
    """
    redacted = str(text or "")
    for pattern in _SECRET_PATTERNS:
        redacted = pattern.sub(replacement, redacted)
    return redacted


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


def _content_text(content: Any) -> str:
    """Flatten a message ``content`` value into text.

    Handles the plain string form and the OpenAI multi-part list form
    (``[{"type": "text", "text": ...}, ...]``); non-text parts are skipped, not
    stringified, so base64 image payloads never reach memory.
    """
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, Mapping):
        text = content.get("text") or content.get("content")
        return text.strip() if isinstance(text, str) else ""
    if isinstance(content, (list, tuple)):
        parts: List[str] = []
        for part in content:
            if isinstance(part, str):
                text = part.strip()
            elif isinstance(part, Mapping):
                kind = str(part.get("type") or "text")
                raw = part.get("text") if part.get("text") is not None else part.get("content")
                text = raw.strip() if isinstance(raw, str) and kind != "image_url" else ""
            else:
                text = ""
            if text:
                parts.append(text)
        return "\n".join(parts).strip()
    return ""


def _message_text(message: Any) -> str:
    if not isinstance(message, Mapping):
        return ""
    return _content_text(message.get("content"))


def _latest_user_text(messages: Any) -> str:
    """The newest user message's text, which is the recall query by default."""
    if not isinstance(messages, (list, tuple)):
        return ""
    for message in reversed(list(messages)):
        if isinstance(message, Mapping) and str(message.get("role") or "") == "user":
            text = _message_text(message)
            if text:
                return text
    return ""


def _has_memory_block(messages: Sequence[Any]) -> bool:
    """True when a Cortex block is already present (idempotent injection)."""
    for message in messages:
        if DATA_FENCE_OPEN in _message_text(message):
            return True
    return False


def _with_system_block(messages: Sequence[Any], block: str) -> List[Any]:
    """A new message list carrying ``block`` in the system prompt.

    The caller's list and dicts are never mutated: an existing system message is
    copied and extended, otherwise a new system message is prepended.
    """
    head = messages[0] if messages else None
    if isinstance(head, Mapping) and str(head.get("role") or "") == "system":
        updated = dict(head)
        content = updated.get("content")
        if isinstance(content, (list, tuple)):
            updated["content"] = [*content, {"type": "text", "text": block}]
        else:
            existing = _content_text(content)
            updated["content"] = f"{existing}\n\n{block}" if existing else block
        return [updated, *messages[1:]]
    return [{"role": "system", "content": block}, *messages]


def _response_text(response_obj: Any) -> str:
    """Assistant text from a dict, an SDK object or a plain string."""
    if isinstance(response_obj, str):
        return response_obj.strip()
    choices = _field(response_obj, "choices")
    if isinstance(choices, (list, tuple)) and choices:
        first = choices[0]
        message = _field(first, "message")
        text = _content_text(_field(message, "content")) if message is not None else ""
        if not text:
            text = _content_text(_field(first, "text"))
        if not text:
            delta = _field(first, "delta")
            if delta is not None:
                text = _content_text(_field(delta, "content"))
        if text:
            return text
    output_text = _field(response_obj, "output_text", "outputText")
    if isinstance(output_text, str) and output_text.strip():
        return output_text.strip()
    return ""


def _prompt_text(kwargs: Any) -> str:
    """The user text of one call, without touching credentials in ``kwargs``."""
    if not isinstance(kwargs, Mapping):
        return ""
    text = _latest_user_text(kwargs.get("messages"))
    if text:
        return text
    prompt = kwargs.get("prompt")
    if isinstance(prompt, str):
        return prompt.strip()
    if isinstance(prompt, (list, tuple)):
        return _content_text(prompt)
    return ""


def _resolve_profile(target: Any, profile: Optional[str]) -> CortexProfile:
    """Normalize ``target`` (client or profile) with an optional profile name."""
    label = str(profile or "").strip()
    scope_id = None
    if label:
        scope_id = label if label.startswith("scope:") else profile_scope_id(label)
    return as_profile(target, scope_id=scope_id)


class CortexLiteLLMCallback:
    """A LiteLLM ``CustomLogger`` that reads and writes Cortex memory.

    Pass it to ``litellm.callbacks`` (or ``litellm.integrations``) as-is: it
    exposes the four lifecycle methods LiteLLM calls, plus
    ``inject_memory_context`` for harnesses that want the block up front.
    ``target`` is a :class:`~cortex_memory.CortexProfile` or a
    :class:`~cortex_memory.CortexClient`; ``profile`` optionally names a
    different profile (a bare name or a full ``scope:`` id).
    """

    def __init__(
        self,
        target: Any,
        *,
        profile: Optional[str] = None,
        auto_inject: bool = True,
        fail_open: bool = True,
        k: int = DEFAULT_RECALL_K,
        max_tokens: Optional[int] = None,
        session_id: Optional[str] = None,
    ) -> None:
        self.profile = _resolve_profile(target, profile)
        self.auto_inject = bool(auto_inject)
        self.fail_open = bool(fail_open)
        self.k = max(1, int(k)) if k else DEFAULT_RECALL_K
        self.max_tokens = self._budget(max_tokens)
        self.session_id = str(session_id or "").strip() or None
        #: Metadata of the last failure (redacted, never a turn in memory).
        self.last_failure: Optional[Dict[str, Any]] = None
        #: Summary of the last ingested turn, for tests and operators.
        self.last_turn: Optional[Dict[str, Any]] = None

    def __repr__(self) -> str:  # never reveal a key: there is none to reveal
        return (
            f"CortexLiteLLMCallback(scope_id={self.profile.scope_id!r}, "
            f"auto_inject={self.auto_inject}, fail_open={self.fail_open})"
        )

    # -- read path -----------------------------------------------------------

    def inject_memory_context(
        self,
        messages: Sequence[Any],
        query: Optional[str] = None,
        k: Optional[int] = None,
        *,
        scope_ids: Optional[Any] = None,
    ) -> List[Any]:
        """Return a new message list with a fenced Cortex memory block.

        ``query`` defaults to the latest user message. The block is
        ``build_context_block`` output, so recalled content can never close the
        ``<cortex_data_only>`` fence early. An abstained or empty recall returns
        the messages unchanged (a copy, never the caller's list) instead of
        injecting noise. ``scope_ids`` optionally recalls across several scopes
        (a list of ids or ``"*"``); omitted, the profile scope is used.
        """
        copied = list(messages or [])
        if not copied:
            return copied
        topic = str(query or "").strip() or _latest_user_text(copied)
        if not topic:
            return copied
        block = self._context_block(topic, k, scope_ids=scope_ids)
        if not block:
            return copied
        return _with_system_block(copied, block)

    def log_pre_api_call(self, model: Any, messages: Any, kwargs: Any) -> Any:
        """LiteLLM hook: splice recalled memory into the outgoing messages.

        LiteLLM hands over the very list it is about to send, so injection is
        in place (``messages[:] = ...``) and only when it is a mutable list.
        A tuple, a frozen sequence or a read-only view is left alone. Injection
        is idempotent: an existing Cortex block is never added twice.
        """
        if not self.auto_inject or not isinstance(messages, list) or not messages:
            return messages
        if _has_memory_block(messages):
            return messages
        injected = self.inject_memory_context(messages)
        if injected != messages:
            messages[:] = injected
        return messages

    # -- write path ----------------------------------------------------------

    def log_success_event(
        self,
        kwargs: Any,
        response_obj: Any,
        start_time: Any = None,
        end_time: Any = None,
    ) -> Optional[Dict[str, Any]]:
        """LiteLLM hook: record the completed turn through ``profile.ingest``.

        Only the user prompt and the assistant text are recorded: ``kwargs``
        (which carries ``api_key`` / ``litellm_params``) is never persisted.
        With ``fail_open`` a transport error returns ``None`` instead of
        breaking the completion.
        """
        return self._record_turn(_prompt_text(kwargs), _response_text(response_obj))

    async def async_log_success_event(
        self,
        kwargs: Any,
        response_obj: Any,
        start_time: Any = None,
        end_time: Any = None,
    ) -> Optional[Dict[str, Any]]:
        """Async twin of :meth:`log_success_event` (same recording, same rules).

        The recording is one blocking HTTP call, so it runs in a worker thread
        via :func:`asyncio.to_thread` — the event loop is never stalled while the
        daemon writes the evidence row.
        """
        return await asyncio.to_thread(
            self.log_success_event, kwargs, response_obj, start_time, end_time
        )

    def log_failure_event(
        self,
        kwargs: Any,
        response_obj: Any,
        start_time: Any = None,
        end_time: Any = None,
    ) -> Optional[Dict[str, Any]]:
        """LiteLLM hook: keep a redacted failure note, never an evidence row.

        The exception text can embed the request (and therefore the key), so it
        is passed through :func:`redact_secrets` and truncated. A failure is not
        a turn: nothing is ingested.
        """
        model = ""
        if isinstance(kwargs, Mapping):
            model = str(kwargs.get("model") or "").strip()
        error = response_obj
        message = redact_secrets(str(error or "")).replace("\n", " ").strip()
        self.last_failure = {
            "model": model,
            "error": type(error).__name__ if error is not None else "None",
            "message": message[:MAX_FAILURE_LENGTH],
        }
        return self.last_failure

    # -- internals -----------------------------------------------------------

    def _record_turn(self, prompt: str, completion: str) -> Optional[Dict[str, Any]]:
        turns: List[Dict[str, str]] = []
        if prompt:
            turns.append({"role": "user", "content": prompt})
        if completion:
            turns.append({"role": "assistant", "content": completion})
        if not turns:
            return None
        try:
            recorded = self.profile.ingest(turns, session_id=self.session_id)
        except CortexError:
            if self.fail_open:
                return None
            raise
        self.last_turn = recorded
        return recorded

    def _context_block(
        self,
        topic: str,
        k: Optional[int],
        *,
        scope_ids: Optional[Any] = None,
    ) -> str:
        try:
            recalled = recall_for_tool(
                self.profile,
                topic,
                k=self._k(k),
                max_tokens=self.max_tokens,
                scope_ids=scope_ids,
            )
        except CortexError:
            if self.fail_open:
                return ""
            raise
        return build_context_block(recalled)

    def _k(self, k: Optional[int]) -> int:
        if isinstance(k, bool) or not isinstance(k, int) or k < 1:
            return self.k
        return k

    @staticmethod
    def _budget(max_tokens: Optional[int]) -> Optional[int]:
        if max_tokens is None:
            return None
        if isinstance(max_tokens, bool) or not isinstance(max_tokens, (int, float)):
            return None
        return max(1, min(MAX_RECALL_TOKENS, int(max_tokens)))
