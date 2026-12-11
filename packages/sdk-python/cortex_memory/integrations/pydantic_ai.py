"""Pydantic AI tools over Cortex memory, with zero Pydantic AI dependency.

Pydantic AI builds a tool from a plain callable: it reads the name, the
docstring and the type hints, and calls the function with the model's arguments.
That is the whole contract, so this module hands back ordinary Python functions
— no ``pydantic_ai`` import, no Pydantic models, no plugins::

    from cortex_memory import CortexClient
    from cortex_memory.integrations.pydantic_ai import create_pydantic_ai_tools

    tools = create_pydantic_ai_tools(CortexClient().profile("support"))
    agent = Agent("openai:gpt-4o-mini", tools=tools.as_pydantic_ai_tools())

    @agent.system_prompt
    def memory() -> str:
        return tools.deps_context("refund policy")

Three tools are provided — ``cortex_recall``, ``cortex_remember`` and
``cortex_forget`` — with clean docstrings, real type annotations and JSON-Schema
descriptors from :meth:`CortexPydanticAIToolset.tool_definitions`.

Two call shapes, no ambiguity
-----------------------------

* ``tools["cortex_recall"](query="refund window")`` — a direct call.
* ``tools["cortex_recall"](run_context, query="refund window")`` — the same call
  with a Pydantic AI ``RunContext``-like object first (anything with a ``.deps``
  attribute); the context is dropped and the rest is forwarded.

For the two factory helpers pick exactly one shape: ``plain_tools()`` (and its
alias ``as_pydantic_ai_tools()``) returns callables whose first parameter is
``query`` / ``content``, while ``run_context_tools()`` returns callables whose
first parameter is ``ctx`` — which is how Pydantic AI recognises a run context.

Recalled memory is always delivered inside a ``<cortex_data_only>`` fence with
``</cortex_data_only`` escaped, so memory can never end the fence early.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence

from ..client import MAX_REASON_LENGTH, MIN_REASON_LENGTH, CortexError
from ..profile import CortexProfile, as_profile, profile_scope_id, recall_for_tool
from .openai_agents import build_context_block

__all__ = [
    "CortexPydanticAITool",
    "CortexPydanticAIToolset",
    "CortexPydanticAIToolSet",
    "DEFAULT_MAX_TOKENS",
    "DEFAULT_RECALL_K",
    "create_pydantic_ai_tools",
    "is_run_context",
]

DEFAULT_RECALL_K = 8
DEFAULT_MAX_TOKENS = 2_000
MAX_RECALL_TOKENS = 32_000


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


def is_run_context(value: Any) -> bool:
    """True for a Pydantic AI ``RunContext``-like object (it exposes ``.deps``).

    Strings, mappings and sequences are excluded explicitly, so a dict that
    happens to carry a ``deps`` key is still treated as tool data.
    """
    if value is None or isinstance(value, (str, bytes, Mapping, list, tuple, set)):
        return False
    return hasattr(value, "deps")


def _deps_topic(value: Any) -> str:
    """A recall topic from a run context's ``deps``, or ``""`` when unusable."""
    deps = getattr(value, "deps", None) if is_run_context(value) else value
    if isinstance(deps, str):
        return deps.strip()
    if isinstance(deps, Mapping):
        for key in ("query", "topic", "question", "prompt"):
            candidate = deps.get(key)
            if isinstance(candidate, str) and candidate.strip():
                return candidate.strip()
    return ""


def _coerce_topic(query: Any, *, tool: str) -> str:
    topic = str(query or "").strip()
    if not topic:
        raise CortexError(
            f'{tool} requires a non-empty "query" string', code="tool.invalid_args"
        )
    return topic


def _optional_string(value: Any) -> Optional[str]:
    return value if isinstance(value, str) and value.strip() else None


def _optional_int(value: Any) -> Optional[int]:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return int(value)


def _schema(description: str, properties: Dict[str, Any], required: Sequence[str]) -> Dict[str, Any]:
    return {
        "type": "object",
        "description": description,
        "properties": properties,
        "required": list(required),
        "additionalProperties": False,
    }


@dataclass(frozen=True)
class CortexPydanticAITool:
    """One typed Cortex tool: schema, plain callable and context-first callable.

    ``__call__`` dispatches on the first argument: a ``RunContext``-like object
    goes to ``context_function``, anything else to ``function``. The two
    factories on :class:`CortexPydanticAIToolset` expose exactly one shape each
    when the framework's signature inspection needs to be unambiguous.
    """

    name: str
    description: str
    parameters: Dict[str, Any]
    function: Callable[..., Dict[str, Any]]
    context_function: Callable[..., Dict[str, Any]]

    def __call__(self, *args: Any, **kwargs: Any) -> Dict[str, Any]:
        """Call the tool directly, with or without a run context first."""
        if args and is_run_context(args[0]):
            return self.context_function(*args, **kwargs)
        return self.function(*args, **kwargs)

    def definition(self) -> Dict[str, Any]:
        """``{"name", "description", "parameters"}`` as a JSON-Schema descriptor."""
        return {
            "name": self.name,
            "description": self.description,
            "parameters": self.parameters,
        }


class CortexPydanticAIToolset:
    """The three Cortex tools plus the context helper for ``system_prompt``.

    Iterate it, index it by tool name, or pull one of the callable lists:
    ``plain_tools()`` / ``as_pydantic_ai_tools()`` for ``Agent(tools=...)`` and
    ``run_context_tools()`` when the agent's tools receive a ``RunContext``.
    """

    def __init__(
        self,
        profile: CortexProfile,
        tools: Mapping[str, CortexPydanticAITool],
        *,
        k: int,
        max_tokens: int,
    ) -> None:
        self.profile = profile
        self.tools: Dict[str, CortexPydanticAITool] = dict(tools)
        self.k = k
        self.max_tokens = max_tokens

    def __repr__(self) -> str:
        return (
            f"CortexPydanticAIToolset(scope_id={self.profile.scope_id!r}, "
            f"tools={sorted(self.tools)!r})"
        )

    def __getitem__(self, name: str) -> CortexPydanticAITool:
        return self.tools[name]

    def __contains__(self, name: object) -> bool:
        return name in self.tools

    def __iter__(self) -> Any:
        return iter(self.tools)

    def __len__(self) -> int:
        return len(self.tools)

    def keys(self) -> List[str]:
        """The tool names, in registration order."""
        return list(self.tools)

    def plain_tools(self) -> List[Callable[..., Dict[str, Any]]]:
        """Callables without a run context: ``fn(query=...)``."""
        return [tool.function for tool in self.tools.values()]

    def as_pydantic_ai_tools(self) -> List[Callable[..., Dict[str, Any]]]:
        """``Agent(tools=[...])`` payload: the plain, directly callable tools."""
        return self.plain_tools()

    def run_context_tools(self) -> List[Callable[..., Dict[str, Any]]]:
        """Callables whose first parameter is ``ctx`` (a Pydantic AI RunContext)."""
        return [tool.context_function for tool in self.tools.values()]

    def tool_definitions(self) -> List[Dict[str, Any]]:
        """JSON-Schema descriptors for prompt builders and MCP-style registration."""
        return [tool.definition() for tool in self.tools.values()]

    def deps_context(
        self,
        query: Any,
        *,
        k: Optional[int] = None,
        fail_open: bool = True,
    ) -> str:
        """A data-fenced ``<cortex_data_only>`` context block for a system prompt.

        ``query`` is a recall topic, or a ``RunContext`` whose ``deps`` is a
        string (or a mapping with ``query``/``topic``/``question``/``prompt``).
        Returns ``""`` when there is no topic or memory abstains; with
        ``fail_open`` a transport error also yields ``""`` instead of breaking
        the agent run.
        """
        topic = _deps_topic(query)
        if not topic:
            return ""
        requested = _optional_int(k)
        try:
            recalled = self.profile.recall(
                topic,
                k=max(1, requested) if requested is not None else self.k,
                max_tokens=self.max_tokens,
            )
        except CortexError:
            if fail_open:
                return ""
            raise
        return build_context_block(recalled)


#: Camel-case reading of :class:`CortexPydanticAIToolset`, kept as an alias so
#: either spelling imports the same class.
CortexPydanticAIToolSet = CortexPydanticAIToolset


def create_pydantic_ai_tools(
    target: Any,
    *,
    profile: Optional[str] = None,
    k: int = DEFAULT_RECALL_K,
    max_tokens: int = DEFAULT_MAX_TOKENS,
) -> CortexPydanticAIToolset:
    """Build the three Cortex tools over a profile or a plain client.

    ``profile`` optionally names another profile (a bare name or a full
    ``scope:`` id); ``k`` and ``max_tokens`` are the defaults for recall when a
    tool call does not override them. The write tools never accept
    ``assertedBy`` or ``integrity`` (recall does report the daemon's
    ``integrity`` for each item), so a model cannot forge a principal or a trust
    level.
    """
    resolved = _resolve_profile(target, profile)
    recall_k = max(1, int(k)) if k else DEFAULT_RECALL_K
    requested_budget = _optional_int(max_tokens)
    budget = (
        max(1, min(MAX_RECALL_TOKENS, requested_budget))
        if requested_budget is not None
        else DEFAULT_MAX_TOKENS
    )

    def cortex_recall(
        query: str,
        k: Optional[int] = None,
        max_tokens: Optional[int] = None,
        scope_ids: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Search Cortex memory for evidence and beliefs.

        Phrase the query as a concise topic, not a full question. Returns
        ``status: "nothing_known"`` honestly when memory has no relevant item,
        and ``context`` is a fenced ``<cortex_data_only>`` block (empty when
        memory abstains). ``scope_ids`` optionally searches several scopes at
        once (a list of ids or ``"*"``); omitted, the search stays in the
        toolset's own scope.
        """
        topic = _coerce_topic(query, tool="cortex_recall")
        requested = _optional_int(k)
        tokens = _optional_int(max_tokens)
        recalled = recall_for_tool(
            resolved,
            topic,
            k=max(1, requested) if requested is not None else recall_k,
            max_tokens=(
                max(1, min(MAX_RECALL_TOKENS, tokens))
                if tokens is not None
                else budget
            ),
            scope_ids=scope_ids,
        )
        result: Dict[str, Any] = {
            "status": recalled["status"],
            "items": [
                {
                    "id": str(_field(item, "id") or ""),
                    "type": str(_field(item, "type") or "evidence"),
                    "content": str(_field(item, "content") or ""),
                    "score": _field(item, "score"),
                    "integrity": _field(item, "integrity"),
                }
                for item in recalled["items"]
            ],
            "context": build_context_block(recalled),
        }
        if recalled.get("abstention_reason"):
            result["abstention_reason"] = recalled["abstention_reason"]
        return result

    def cortex_remember(
        content: str,
        title: Optional[str] = None,
        source_uri: Optional[str] = None,
        claim_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Record one durable, signed memory in Cortex.

        Evidence is immutable and content-addressed. Pass ``claim_key`` to also
        assert a quote-verified belief. Returns the evidence id.
        """
        text = str(content or "").strip()
        if not text:
            raise CortexError(
                'cortex_remember requires a non-empty "content" string',
                code="tool.invalid_args",
            )
        remembered = resolved.remember(
            text,
            title=_optional_string(title),
            source_uri=_optional_string(source_uri),
            claim_key=_optional_string(claim_key),
        )
        result: Dict[str, Any] = {
            "status": "recorded",
            "evidence_id": remembered["evidence_id"],
        }
        if remembered.get("belief_id"):
            result["belief_id"] = remembered["belief_id"]
        return result

    def cortex_forget(
        value: Optional[str] = None,
        evidence_id: Optional[str] = None,
        belief_id: Optional[str] = None,
        reason: str = "",
    ) -> Dict[str, Any]:
        """Delete memory through the tombstone and cascade path.

        Provide exactly one of ``value``, ``evidence_id`` or ``belief_id``, plus
        a reason of 3-1000 characters. A value-keyed tombstone blocks the same
        content from being recorded again.
        """
        text = str(reason or "").strip()
        if len(text) < MIN_REASON_LENGTH or len(text) > MAX_REASON_LENGTH:
            raise CortexError(
                f'cortex_forget "reason" must be {MIN_REASON_LENGTH}-{MAX_REASON_LENGTH} characters',
                code="invalid_request",
            )
        target = _optional_string(value)
        evidence = _optional_string(evidence_id)
        belief = _optional_string(belief_id)
        if (target is not None) + (evidence is not None) + (belief is not None) > 1:
            raise ValueError(
                'cortex_forget takes exactly one of "value", "evidence_id" or "belief_id"'
            )
        if target is None and evidence is None and belief is None:
            raise CortexError(
                'cortex_forget requires one of "value", "evidence_id" or "belief_id"',
                code="tool.invalid_args",
            )
        payload = resolved.forget(
            reason=text,
            value=target,
            evidence_id=evidence,
            belief_id=belief,
        )
        return {"status": "forgotten", "reason": text, "result": payload}

    # -- RunContext-first twins (same bodies, explicit ``ctx`` first param) ---

    def recall_with_context(
        ctx: Any,
        query: str,
        k: Optional[int] = None,
        max_tokens: Optional[int] = None,
        scope_ids: Optional[Any] = None,
    ) -> Dict[str, Any]:
        """Pydantic AI tool: recall with a ``RunContext`` first argument."""
        return cortex_recall(query=query, k=k, max_tokens=max_tokens, scope_ids=scope_ids)

    def remember_with_context(
        ctx: Any,
        content: str,
        title: Optional[str] = None,
        source_uri: Optional[str] = None,
        claim_key: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Pydantic AI tool: remember with a ``RunContext`` first argument."""
        return cortex_remember(
            content=content,
            title=title,
            source_uri=source_uri,
            claim_key=claim_key,
        )

    def forget_with_context(
        ctx: Any,
        value: Optional[str] = None,
        evidence_id: Optional[str] = None,
        belief_id: Optional[str] = None,
        reason: str = "",
    ) -> Dict[str, Any]:
        """Pydantic AI tool: forget with a ``RunContext`` first argument."""
        return cortex_forget(
            value=value,
            evidence_id=evidence_id,
            belief_id=belief_id,
            reason=reason,
        )

    recall_with_context.__name__ = "cortex_recall"
    recall_with_context.__doc__ = cortex_recall.__doc__
    remember_with_context.__name__ = "cortex_remember"
    remember_with_context.__doc__ = cortex_remember.__doc__
    forget_with_context.__name__ = "cortex_forget"
    forget_with_context.__doc__ = cortex_forget.__doc__

    recall_schema = _schema(
        "Recall parameters",
        {
            "query": {
                "type": "string",
                "description": 'Concise topic to recall (e.g. "deploy cadence").',
            },
            "k": {"type": "integer", "description": "Maximum items to return.", "minimum": 1},
            "max_tokens": {
                "type": "integer",
                "description": "Optional token budget for the returned context.",
                "minimum": 1,
                "maximum": MAX_RECALL_TOKENS,
            },
            "scope_ids": {
                "type": ["array", "string"],
                "items": {"type": "string"},
                "description": (
                    'Search several scopes at once: a list of scope ids or "*" for every '
                    "authorized scope. Omit to search only this toolset's own scope."
                ),
            },
        },
        ["query"],
    )
    remember_schema = _schema(
        "Remember parameters",
        {
            "content": {"type": "string", "description": "The memory to record, verbatim."},
            "title": {"type": "string", "description": "Optional document title."},
            "source_uri": {"type": "string", "description": "Optional source URI for grouping."},
            "claim_key": {
                "type": "string",
                "description": "Optional stable claim key; also asserts a quote-verified belief.",
            },
        },
        ["content"],
    )
    forget_schema = _schema(
        "Forget parameters",
        {
            "value": {
                "type": "string",
                "description": "Exact value to forget (value-keyed tombstone).",
            },
            "evidence_id": {"type": "string", "description": "Evidence id to retract."},
            "belief_id": {"type": "string", "description": "Belief id to retract."},
            "reason": {
                "type": "string",
                "description": "Why the memory is being forgotten (3-1000 characters).",
                "minLength": MIN_REASON_LENGTH,
                "maxLength": MAX_REASON_LENGTH,
            },
        },
        ["reason"],
    )

    return CortexPydanticAIToolset(
        resolved,
        {
            "cortex_recall": CortexPydanticAITool(
                name="cortex_recall",
                description=(
                    "Search Cortex institutional memory for evidence and beliefs. Phrase the "
                    "query as a concise topic, not a full question. Returns status "
                    '"nothing_known" honestly when memory has no relevant item.'
                ),
                parameters=recall_schema,
                function=cortex_recall,
                context_function=recall_with_context,
            ),
            "cortex_remember": CortexPydanticAITool(
                name="cortex_remember",
                description=(
                    "Record one durable, signed memory in Cortex. Evidence is immutable and "
                    "content-addressed. Pass claim_key to also assert a quote-verified belief. "
                    "Returns the evidence id."
                ),
                parameters=remember_schema,
                function=cortex_remember,
                context_function=remember_with_context,
            ),
            "cortex_forget": CortexPydanticAITool(
                name="cortex_forget",
                description=(
                    "Delete memory from Cortex through the tombstone and cascade path. Provide "
                    "one of value, evidence_id or belief_id, plus a reason. A value-keyed "
                    "tombstone blocks the same content from being recorded again."
                ),
                parameters=forget_schema,
                function=cortex_forget,
                context_function=forget_with_context,
            ),
        },
        k=recall_k,
        max_tokens=budget,
    )
