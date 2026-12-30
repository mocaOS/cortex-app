"""Async, typed Cortex v2 client and profile facade — standard library only.

``AsyncCortexClient`` and ``AsyncCortexProfile`` wrap the synchronous
:class:`~cortex_memory.client.CortexClient` via :func:`asyncio.to_thread`, so
the package keeps its zero-dependency promise while awaiting HTTP work never
blocks the event loop.

Every response method returns one of the frozen models from
:mod:`cortex_memory.typed_models`. Recall accepts an ergonomic
``budget: Literal["low", "mid", "high"]`` preset that maps onto the existing
``k`` / ``max_tokens`` / ``rerank`` parameters; an explicit argument always
overrides the preset.

Example::

    import asyncio
    from cortex_memory.async_client import AsyncCortexClient

    async def main() -> None:
        client = AsyncCortexClient(scope_id="scope:handbook")
        profile = client.profile("handbook")
        result = await profile.arecall("deploy cadence", budget="low")
        print(result.status, result.fenced_context)

    asyncio.run(main())
"""

from __future__ import annotations

import asyncio
import inspect
import json
import urllib.error
import urllib.request
from typing import Any, Dict, Literal, Mapping, Optional, Sequence, Union

from .client import (
    DEFAULT_BASE_URL,
    DEFAULT_TIMEOUT_S,
    SDK_VERSION,
    CortexClient,
    CortexError,
    _structured_error,
)
from .restrictions import UNSET
from .profile import (
    CortexProfile,
    MAX_QUOTE_LENGTH,
    RESERVED_METADATA_KEYS,
    _profile_restriction_kwargs,
    as_profile,
    normalize_recall,
    recall_for_tool,
)
from .typed_models import (
    AssertResultModel,
    ForgetResultModel,
    ImpactPreviewModel,
    RecallResultModel,
    RecordResultModel,
)

__all__ = [
    "AsyncCortexClient",
    "AsyncCortexProfile",
    "BUDGETS",
    "BUDGET_PRESETS",
    "Budget",
    "budget_preset",
    "resolve_budget",
    "resolve_budget_params",
]

Budget = Literal["low", "mid", "high"]
BUDGETS = ("low", "mid", "high")

#: Ergonomic recall presets mapped onto the existing ``k`` / ``max_tokens`` /
#: ``rerank`` request fields. ``mid`` matches the 4,096-token agent budget.
BUDGET_PRESETS: Dict[str, Dict[str, Any]] = {
    "low": {"k": 4, "max_tokens": 1024, "rerank": False},
    "mid": {"k": 8, "max_tokens": 4096, "rerank": True},
    "high": {"k": 16, "max_tokens": 8192, "rerank": True},
}

_RESERVED_METADATA_KEYS_LOWER = frozenset(key.lower() for key in RESERVED_METADATA_KEYS)


def _positive_int(value: Any, field: str) -> int:
    if isinstance(value, bool):
        raise CortexError(f"{field} must be a positive integer", code="invalid_request")
    try:
        parsed = int(value)
    except (TypeError, ValueError) as exc:
        raise CortexError(f"{field} must be a positive integer", code="invalid_request") from exc
    if parsed < 1:
        raise CortexError(f"{field} must be a positive integer", code="invalid_request")
    return parsed


def budget_preset(budget: Any) -> Dict[str, Any]:
    """Return a copy of one named preset, or raise ``invalid_request``."""
    if not isinstance(budget, str) or budget not in BUDGET_PRESETS:
        raise CortexError(
            f"budget must be one of {'|'.join(BUDGETS)}, got {budget!r}",
            code="invalid_request",
        )
    return dict(BUDGET_PRESETS[budget])


def resolve_budget(
    budget: Any = None,
    *,
    k: Optional[int] = None,
    max_tokens: Optional[int] = None,
    rerank: Optional[bool] = None,
) -> Dict[str, Any]:
    """Resolve a named budget plus explicit overrides into request parameters.

    When ``budget`` is ``None`` only the explicit values are returned (each
    may still be ``None``, meaning the daemon default). An explicit ``k`` /
    ``max_tokens`` / ``rerank`` always wins over the preset.
    """
    if budget is None:
        params: Dict[str, Any] = {"k": k, "max_tokens": max_tokens, "rerank": rerank}
    else:
        params = budget_preset(budget)
    if k is not None:
        params["k"] = _positive_int(k, "k")
    if max_tokens is not None:
        params["max_tokens"] = _positive_int(max_tokens, "max_tokens")
    if rerank is not None:
        if not isinstance(rerank, bool):
            raise CortexError("rerank must be a boolean", code="invalid_request")
        params["rerank"] = rerank
    return params


resolve_budget_params = resolve_budget


def _clean_metadata(
    metadata: Optional[Mapping[str, Any]], title: Optional[str]
) -> Dict[str, Any]:
    clean: Dict[str, Any] = {
        key: value
        for key, value in dict(metadata or {}).items()
        if str(key).lower() not in _RESERVED_METADATA_KEYS_LOWER
    }
    if title is not None and str(title).strip():
        clean["title"] = str(title).strip()
    return clean


def _request_with_headers(
    client: CortexClient,
    method: str,
    path: str,
    body: Optional[Mapping[str, Any]],
    extra_headers: Mapping[str, str],
) -> Dict[str, Any]:
    if not extra_headers:
        return client._request(method, path, body)
    url = f"{client.base_url}{path}"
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
    if client.api_key:
        headers["X-API-Key"] = client.api_key
    headers.update(dict(extra_headers))
    request = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with client._opener.open(request, timeout=client.timeout_s) as response:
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
            f"cortex unreachable at {client.base_url} ({method} {path}): {exc}",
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


def _resolution_request(
    subject: Optional[str] = None,
    setting: Optional[str] = None,
    *,
    resolution: Optional[Mapping[str, Any]] = None,
    options: Optional[Mapping[str, Any]] = None,
    ablation: Optional[Mapping[str, Any]] = None,
    deadline_at: Optional[Any] = None,
    project_id: Optional[str] = None,
    ambiguous_subject: Optional[bool] = None,
    aliases: Optional[Mapping[str, str]] = None,
) -> Dict[str, Any]:
    if resolution is not None and not isinstance(resolution, Mapping):
        raise CortexError("resolution must be a mapping", code="invalid_request")
    body: Dict[str, Any] = dict(resolution or {})
    if subject is not None:
        text = str(subject).strip()
        if not text:
            raise CortexError("resolve subject must be non-empty", code="invalid_request")
        body["subject"] = text
    if setting is not None:
        text = str(setting).strip()
        if not text:
            raise CortexError("resolve setting must be non-empty", code="invalid_request")
        body["setting"] = text
    if not str(body.get("subject") or "").strip() or not str(body.get("setting") or "").strip():
        raise CortexError(
            "resolve requires non-empty subject and setting", code="invalid_request"
        )
    if options is not None:
        body["options"] = dict(options)
    if ablation is not None:
        body["ablation"] = dict(ablation)
    if deadline_at is not None:
        body["deadlineAt"] = deadline_at
    if project_id is not None:
        body["projectId"] = str(project_id)
    if ambiguous_subject is not None:
        body["ambiguousSubject"] = bool(ambiguous_subject)
    if aliases is not None:
        body["aliases"] = dict(aliases)
    return body


_IMPACT_FIELD_MAP = {
    "mutation_kind": "mutationKind",
    "mutation_id": "mutationId",
    "target": "target",
    "target_id": "targetId",
    "target_version": "targetVersion",
    "subject": "subject",
    "setting": "setting",
    "value": "value",
    "unit": "unit",
    "evidence_id": "evidenceId",
    "belief_id": "beliefId",
    "actor_id": "actorId",
    "producer_id": "producerId",
    "role": "role",
    "authorization": "authorization",
    "as_of_valid": "asOfValid",
    "as_of_recorded": "asOfRecorded",
    "expected_revision": "expectedRevision",
    "expected_digest": "expectedDigest",
    "preview_id": "previewId",
    "preview": "preview",
    "submit": "submit",
    "reason": "reason",
    "limit": "limit",
    "dry_run": "dryRun",
    "idempotency_key": "idempotencyKey",
}


def _impact_value(value: Any) -> Any:
    if hasattr(value, "to_dict") and callable(value.to_dict):
        try:
            return value.to_dict(wire=True)
        except TypeError:
            return value.to_dict()
    if isinstance(value, Mapping):
        return dict(value)
    return value


def _impact_body(
    client: CortexClient,
    values: Mapping[str, Any],
    *,
    scope_id: Optional[str] = None,
    scope: Optional[str] = None,
) -> Dict[str, Any]:
    body: Dict[str, Any] = {}
    for key, value in values.items():
        if value is None:
            continue
        if key in _IMPACT_FIELD_MAP:
            target_key = _IMPACT_FIELD_MAP[key]
            body[target_key] = _impact_value(value)
        else:
            body[key] = _impact_value(value)
    body["scope"] = client._write_scope(scope_id, scope)
    return body


class AsyncCortexClient:
    """Async facade over :class:`CortexClient` with typed responses."""

    def __init__(
        self,
        base_url: str = DEFAULT_BASE_URL,
        api_key: Optional[str] = None,
        scope_id: Optional[str] = None,
        timeout_s: float = DEFAULT_TIMEOUT_S,
        *,
        scope: Optional[str] = None,
        client: Optional[CortexClient] = None,
    ) -> None:
        if client is not None:
            if not isinstance(client, CortexClient):
                raise CortexError("client must be a CortexClient", code="invalid_options")
            self._client = client
        else:
            self._client = CortexClient(
                base_url=base_url,
                api_key=api_key,
                scope_id=scope_id,
                timeout_s=timeout_s,
                scope=scope,
            )
        self.base_url = self._client.base_url
        self.api_key = self._client.api_key
        self.scope = self._client.scope
        self.scope_id = self._client.scope_id
        self.timeout_s = self._client.timeout_s

    @classmethod
    def from_client(cls, client: CortexClient) -> "AsyncCortexClient":
        return cls(client=client)

    @classmethod
    def local(cls, *args: Any, **kwargs: Any) -> "AsyncCortexClient":
        """Open/discover the local Cortex daemon as a typed async client."""
        from .local import open_local_cortex_async

        return open_local_cortex_async(*args, **kwargs)

    @property
    def client(self) -> CortexClient:
        """The wrapped synchronous :class:`CortexClient`."""
        return self._client

    @property
    def sync_client(self) -> CortexClient:
        return self._client

    def __repr__(self) -> str:
        return (
            f"AsyncCortexClient(base_url={self.base_url!r}, scope_id={self.scope!r}, "
            f"api_key={'set' if self.api_key else 'none'})"
        )

    def profile(self, name: str, *, scope_id: Optional[str] = None) -> "AsyncCortexProfile":
        """Return an :class:`AsyncCortexProfile` over this client."""
        return AsyncCortexProfile(self, name, scope_id=scope_id)

    async def __aenter__(self) -> "AsyncCortexClient":
        return self

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        return None

    def __getattr__(self, name: str) -> Any:
        if name.startswith("_"):
            raise AttributeError(name)
        client = self.__dict__.get("_client")
        if client is None:
            raise AttributeError(name)
        target_name = None
        if name.startswith("a") and callable(getattr(client, name[1:], None)):
            target_name = name[1:]
        elif callable(getattr(client, name, None)):
            target_name = name
        if target_name is None:
            raise AttributeError(name)
        attr = getattr(client, target_name)

        async def _async_wrapper(*args: Any, **kwargs: Any) -> Any:
            return await asyncio.to_thread(attr, *args, **kwargs)

        _async_wrapper.__name__ = name
        _async_wrapper.__qualname__ = f"AsyncCortexClient.{name}"
        return _async_wrapper

    # -- introspection -------------------------------------------------------

    async def ahealth(self) -> Dict[str, Any]:
        """``GET /health`` with full raw payload parity."""
        return await asyncio.to_thread(self._client.health)

    async def aresolution_capability(self) -> Dict[str, Any]:
        return await asyncio.to_thread(self._client.resolution_capability)

    async def asupports_resolution(self) -> bool:
        return await asyncio.to_thread(self._client.supports_resolution)

    # -- writes / reads ------------------------------------------------------

    async def arecord(
        self,
        content: str,
        *,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
        source_uri: Optional[str] = None,
        source_class: Optional[str] = None,
        valid_at: Any = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> RecordResultModel:
        payload = await asyncio.to_thread(
            self._client.record,
            content,
            scope_id=scope_id,
            scope=scope,
            source_uri=source_uri,
            source_class=source_class,
            valid_at=valid_at,
            metadata=metadata,
        )
        return RecordResultModel.from_dict(payload)

    async def aremember(
        self,
        content: str,
        *,
        profile: Optional[Union[str, CortexProfile, "AsyncCortexProfile"]] = None,
        scope_id: Optional[str] = None,
        title: Optional[str] = None,
        source_uri: Optional[str] = None,
        claim_key: Optional[str] = None,
        valid_at: Any = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> RecordResultModel:
        """Record a memory, optionally asserting a quote-backed belief."""
        if profile is not None:
            if isinstance(profile, AsyncCortexProfile):
                target = profile
            elif isinstance(profile, CortexProfile):
                target = AsyncCortexProfile(profile)
            elif isinstance(profile, str):
                target = AsyncCortexProfile(self, profile, scope_id=scope_id)
            else:
                raise CortexError(
                    "profile must be a profile name, CortexProfile or AsyncCortexProfile",
                    code="invalid_options",
                )
            return await target.aremember(
                content,
                title=title,
                source_uri=source_uri,
                claim_key=claim_key,
                valid_at=valid_at,
                metadata=metadata,
            )
        if scope_id is not None:
            label = str(scope_id).split(":")[-1] or str(scope_id)
            target = AsyncCortexProfile(self, label, scope_id=scope_id)
            return await target.aremember(
                content,
                title=title,
                source_uri=source_uri,
                claim_key=claim_key,
                valid_at=valid_at,
                metadata=metadata,
            )

        def _sync() -> Dict[str, Any]:
            clean = _clean_metadata(metadata, title)
            text = str(content or "")
            recorded = self._client.record(
                text,
                source_uri=source_uri,
                valid_at=valid_at,
                metadata=clean or None,
            )
            record_model = RecordResultModel.from_dict(recorded)
            result: Dict[str, Any] = {
                "status": "recorded",
                "evidence_id": record_model.evidence_id,
                "scope_id": record_model.scope_id or self._client.scope_id,
                "evidence": recorded,
            }
            key = str(claim_key or "").strip()
            if key:
                belief = self._client.assert_belief(
                    key,
                    text,
                    derived_from=[record_model.evidence_id] if record_model.evidence_id else [],
                    quotes=[text[:MAX_QUOTE_LENGTH]],
                    valid_at=valid_at,
                )
                belief_model = AssertResultModel.from_dict(belief)
                result["belief"] = belief
                result["belief_id"] = belief_model.belief_id
                result["claim_key"] = key
                result["standing"] = belief_model.standing
                result["integrity"] = belief_model.integrity
            return result

        return RecordResultModel.from_dict(await asyncio.to_thread(_sync))

    async def aassert_belief(
        self,
        claim_key: str,
        content: str,
        derived_from: Optional[Sequence[str]] = None,
        quotes: Optional[Sequence[str]] = None,
        *,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
        valid_at: Any = None,
        operation: Optional[str] = None,
    ) -> AssertResultModel:
        payload = await asyncio.to_thread(
            self._client.assert_belief,
            claim_key,
            content,
            derived_from=derived_from,
            quotes=quotes,
            scope_id=scope_id,
            scope=scope,
            valid_at=valid_at,
            operation=operation,
        )
        return AssertResultModel.from_dict(payload)

    async def aapprove(
        self,
        belief_id: str,
        payload_hash: str,
        *,
        curator_token: Optional[str] = None,
        token: Optional[str] = None,
        curator_id: Optional[str] = None,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
    ) -> AssertResultModel:
        """``POST /v1/approve`` with the off-agent ``X-Curator-Token`` header."""
        identifier = str(belief_id or "").strip()
        digest = str(payload_hash or "").strip()
        if not identifier:
            raise CortexError("belief_id must be non-empty", code="invalid_request")
        if not digest:
            raise CortexError("payload_hash must be non-empty", code="invalid_request")
        body: Dict[str, Any] = {"beliefId": identifier, "payloadHash": digest}
        if curator_id is not None and str(curator_id).strip():
            body["curatorId"] = str(curator_id).strip()
        if scope_id is not None or scope is not None:
            body["scope"] = self._client._write_scope(scope_id, scope)
        headers: Dict[str, str] = {}
        selected_token = str(curator_token or token or "").strip()
        if selected_token:
            headers["X-Curator-Token"] = selected_token

        def _sync() -> Dict[str, Any]:
            return _request_with_headers(
                self._client, "POST", "/v1/approve", body, headers
            )

        return AssertResultModel.from_dict(await asyncio.to_thread(_sync))

    async def aforget(
        self,
        *,
        reason: str,
        value: Optional[str] = None,
        evidence_id: Optional[str] = None,
        belief_id: Optional[str] = None,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
    ) -> ForgetResultModel:
        payload = await asyncio.to_thread(
            self._client.forget,
            reason=reason,
            value=value,
            evidence_id=evidence_id,
            belief_id=belief_id,
            scope_id=scope_id,
            scope=scope,
        )
        return ForgetResultModel.from_dict(payload)

    # -- learning profile and staged events ---------------------------------

    async def aconfigure_learning(
        self,
        scope_id: Any = None,
        profile: Optional[Mapping[str, Any]] = None,
        *,
        dry_run: Optional[bool] = None,
        expected_revision: Optional[str] = None,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        return await asyncio.to_thread(
            self._client.configure_learning,
            scope_id,
            profile,
            dry_run=dry_run,
            expected_revision=expected_revision,
            **kwargs,
        )

    async def aappend_learning_events(
        self,
        scope_id: Any = None,
        events: Any = None,
        session_id: Any = None,
        *,
        consent: Optional[bool] = None,
        purpose: Optional[str] = None,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        return await asyncio.to_thread(
            self._client.append_learning_events,
            scope_id,
            events,
            session_id,
            consent=consent,
            purpose=purpose,
            **kwargs,
        )

    async def apromote_learning_event(
        self,
        scope_id: Any = None,
        session_id: Any = None,
        event_id: Any = None,
        revision: Any = None,
        *,
        consent: Optional[bool] = None,
        expected_revision: Any = None,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        return await asyncio.to_thread(
            self._client.promote_learning_event,
            scope_id,
            session_id,
            event_id,
            revision,
            consent=consent,
            expected_revision=expected_revision,
            **kwargs,
        )

    async def agrant_continuity(
        self,
        scope_id: Any = None,
        recipient_principal_id: Optional[str] = None,
        **kwargs: Any,
    ) -> Dict[str, Any]:
        """Async twin of ``CortexClient.grant_continuity`` (scoped grant)."""
        return await asyncio.to_thread(
            self._client.grant_continuity,
            scope_id,
            recipient_principal_id,
            **kwargs,
        )

    async def aanswer_session(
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
        """Async bounded cited answer session over this client's recall."""
        from .answer_session import arun_answer_session

        if recall is not None:
            if not callable(recall):
                raise CortexError("recall must be callable", code="invalid_options")

            async def custom_adapter(recall_query: str, opts: Optional[Mapping[str, Any]] = None) -> Any:
                options = dict(opts or {})
                try:
                    result = recall(recall_query, options)
                except TypeError:
                    result = recall(recall_query)
                if inspect.isawaitable(result):
                    result = await result
                return result

            callback: Any = custom_adapter
        else:
            def sync_call(recall_query: str, opts: Optional[Mapping[str, Any]] = None) -> Any:
                options = dict(opts or {})
                kwargs: Dict[str, Any] = dict(recall_options)
                token_budget = options.get("maxTokens")
                if token_budget is not None:
                    kwargs["max_tokens"] = token_budget
                return self._client.recall(recall_query, **kwargs)

            async def default_adapter(recall_query: str, opts: Optional[Mapping[str, Any]] = None) -> Any:
                return await asyncio.to_thread(sync_call, recall_query, dict(opts or {}))

            callback = default_adapter
        return await arun_answer_session(
            query,
            callback,
            max_tokens=max_tokens,
            deadline_ms=deadline_ms,
            signal=signal,
            reader=reader,
            now=now,
        )

    async def arecall(
        self,
        query: str,
        *,
        scope: Optional[str] = None,
        scope_ids: Optional[Union[Sequence[str], str]] = None,
        scope_id: Optional[str] = None,
        budget: Optional[Budget] = None,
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
    ) -> RecallResultModel:
        params = resolve_budget(budget, k=k, max_tokens=max_tokens, rerank=rerank)
        resolution_body = resolution
        if hasattr(resolution_body, "to_dict") and callable(resolution_body.to_dict):
            resolution_body = resolution_body.to_dict()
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
        if recall_restrictions is not None:
            restrictions["recall_restrictions"] = recall_restrictions
        payload = await asyncio.to_thread(
            self._client.recall,
            query,
            scope=scope,
            scope_ids=scope_ids,
            scope_id=scope_id,
            k=params["k"],
            max_tokens=params["max_tokens"],
            rerank=params["rerank"],
            as_of_valid=as_of_valid,
            include_history=include_history,
            source_prefix=source_prefix,
            include_source_prefixes=include_source_prefixes,
            exclude_source_prefixes=exclude_source_prefixes,
            resolution=resolution_body,
            **restrictions,
        )
        return RecallResultModel.from_dict(payload)

    async def aresolve(
        self,
        subject: Optional[str] = None,
        setting: Optional[str] = None,
        *,
        query: Optional[str] = None,
        resolution: Optional[Mapping[str, Any]] = None,
        options: Optional[Mapping[str, Any]] = None,
        ablation: Optional[Mapping[str, Any]] = None,
        deadline_at: Optional[Any] = None,
        project_id: Optional[str] = None,
        ambiguous_subject: Optional[bool] = None,
        aliases: Optional[Mapping[str, str]] = None,
        scope: Optional[str] = None,
        scope_ids: Optional[Union[Sequence[str], str]] = None,
        scope_id: Optional[str] = None,
        budget: Optional[Budget] = None,
        k: Optional[int] = None,
        max_tokens: Optional[int] = None,
        rerank: Optional[bool] = None,
        as_of_valid: Any = None,
        as_of_recorded: Any = UNSET,
        source_prefix: Optional[str] = None,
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
    ) -> RecallResultModel:
        """Opt-in ``cortex/resolution@1`` recall with a typed result."""
        resolution_body = _resolution_request(
            subject,
            setting,
            resolution=resolution,
            options=options,
            ablation=ablation,
            deadline_at=deadline_at,
            project_id=project_id,
            ambiguous_subject=ambiguous_subject,
            aliases=aliases,
        )
        params = resolve_budget(budget, k=k, max_tokens=max_tokens, rerank=rerank)
        topic = str(query) if query is not None else str(
            resolution_body.get("setting") or resolution_body.get("subject") or ""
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
        if recall_restrictions is not None:
            restrictions["recall_restrictions"] = recall_restrictions
        payload = await asyncio.to_thread(
            self._client.recall,
            topic,
            scope=scope,
            scope_ids=scope_ids,
            scope_id=scope_id,
            k=params["k"],
            max_tokens=params["max_tokens"],
            rerank=params["rerank"],
            as_of_valid=as_of_valid,
            source_prefix=source_prefix,
            resolution=resolution_body,
            **restrictions,
        )
        return RecallResultModel.from_dict(payload)

    async def agraph(
        self,
        *,
        scope: Optional[str] = None,
        scope_ids: Optional[Union[Sequence[str], str]] = None,
        scope_id: Optional[str] = None,
        limit: Optional[int] = None,
        connected_only: Optional[bool] = None,
    ) -> Dict[str, Any]:
        return await asyncio.to_thread(
            self._client.graph_core,
            scope=scope,
            scope_ids=scope_ids,
            scope_id=scope_id,
            limit=limit,
            connected_only=connected_only,
        )

    async def aimpact_preview(
        self,
        *,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
        mutation_kind: Optional[str] = None,
        mutation_id: Optional[str] = None,
        target: Optional[str] = None,
        target_id: Optional[str] = None,
        target_version: Optional[str] = None,
        subject: Optional[str] = None,
        setting: Optional[str] = None,
        value: Optional[Any] = None,
        unit: Optional[str] = None,
        evidence_id: Optional[str] = None,
        belief_id: Optional[str] = None,
        actor_id: Optional[str] = None,
        producer_id: Optional[str] = None,
        role: Optional[str] = None,
        authorization: Optional[Mapping[str, Any]] = None,
        as_of_valid: Any = None,
        as_of_recorded: Any = None,
        reason: Optional[str] = None,
        **extra: Any,
    ) -> ImpactPreviewModel:
        values: Dict[str, Any] = {
            "mutation_kind": mutation_kind,
            "mutation_id": mutation_id,
            "target": target,
            "target_id": target_id,
            "target_version": target_version,
            "subject": subject,
            "setting": setting,
            "value": value,
            "unit": unit,
            "evidence_id": evidence_id,
            "belief_id": belief_id,
            "actor_id": actor_id,
            "producer_id": producer_id,
            "role": role,
            "authorization": authorization,
            "as_of_valid": as_of_valid,
            "as_of_recorded": as_of_recorded,
            "reason": reason,
        }
        values.update(extra)
        body = _impact_body(
            self._client, values, scope_id=scope_id, scope=scope
        )
        payload = await asyncio.to_thread(
            self._client._request, "POST", "/v1/impact/preview", body
        )
        return ImpactPreviewModel.from_dict(payload)

    async def aimpact_confirm(
        self,
        preview: Any = None,
        *,
        preview_id: Optional[str] = None,
        expected_revision: Optional[str] = None,
        expected_digest: Optional[str] = None,
        scope_id: Optional[str] = None,
        scope: Optional[str] = None,
        actor_id: Optional[str] = None,
        mutation_kind: Optional[str] = None,
        mutation_id: Optional[str] = None,
        target: Optional[str] = None,
        target_id: Optional[str] = None,
        target_version: Optional[str] = None,
        subject: Optional[str] = None,
        setting: Optional[str] = None,
        value: Optional[Any] = None,
        unit: Optional[str] = None,
        evidence_id: Optional[str] = None,
        belief_id: Optional[str] = None,
        authorization: Optional[Mapping[str, Any]] = None,
        submit: Optional[Mapping[str, Any]] = None,
        **extra: Any,
    ) -> ImpactPreviewModel:
        preview_dict: Optional[Dict[str, Any]] = None
        if preview is not None:
            converted = _impact_value(preview)
            if not isinstance(converted, Mapping):
                raise CortexError("preview must be a mapping or ImpactPreviewModel", code="invalid_request")
            preview_dict = dict(converted)
        resolved_preview_id = preview_id
        resolved_revision = expected_revision
        resolved_digest = expected_digest
        if preview_dict is not None:
            if resolved_preview_id is None:
                resolved_preview_id = (
                    preview_dict.get("previewId")
                    or preview_dict.get("preview_id")
                )
            if resolved_revision is None:
                resolved_revision = preview_dict.get("revision")
            if resolved_digest is None:
                resolved_digest = preview_dict.get("digest")
        values: Dict[str, Any] = {
            "preview": preview_dict,
            "preview_id": resolved_preview_id,
            "expected_revision": resolved_revision,
            "expected_digest": resolved_digest,
            "actor_id": actor_id,
            "mutation_kind": mutation_kind,
            "mutation_id": mutation_id,
            "target": target,
            "target_id": target_id,
            "target_version": target_version,
            "subject": subject,
            "setting": setting,
            "value": value,
            "unit": unit,
            "evidence_id": evidence_id,
            "belief_id": belief_id,
            "authorization": authorization,
            "submit": submit,
        }
        values.update(extra)
        body = _impact_body(
            self._client, values, scope_id=scope_id, scope=scope
        )
        payload = await asyncio.to_thread(
            self._client._request, "POST", "/v1/impact/confirm", body
        )
        return ImpactPreviewModel.from_dict(payload)


class AsyncCortexProfile:
    """Async, typed twin of :class:`CortexProfile` over one profile scope."""

    def __init__(
        self,
        client: Any,
        name: Optional[str] = None,
        *,
        scope_id: Optional[str] = None,
        profile: Optional[CortexProfile] = None,
    ) -> None:
        if profile is not None:
            sync_profile = profile
            if isinstance(client, AsyncCortexClient):
                async_client = client
            elif isinstance(client, CortexClient):
                async_client = AsyncCortexClient(client=client)
            else:
                async_client = AsyncCortexClient(client=profile.client)
        elif isinstance(client, AsyncCortexProfile):
            async_client = client.async_client
            if name is None and scope_id is None:
                sync_profile = client.sync_profile
            else:
                sync_profile = CortexProfile(
                    client.sync_client, name or client.name, scope_id=scope_id
                )
        elif isinstance(client, CortexProfile):
            async_client = AsyncCortexClient(client=client.client)
            if name is None and scope_id is None:
                sync_profile = client
            else:
                sync_profile = CortexProfile(
                    client.client, name or client.name, scope_id=scope_id
                )
        elif isinstance(client, AsyncCortexClient):
            async_client = client
            label = str(name or "").strip()
            if not label:
                identifier = str(scope_id or client.scope_id or "").strip()
                label = identifier.split(":")[-1] or identifier or "default"
            sync_profile = CortexProfile(client.client, label, scope_id=scope_id)
        elif isinstance(client, CortexClient):
            async_client = AsyncCortexClient(client=client)
            label = str(name or "").strip()
            if not label:
                identifier = str(scope_id or client.scope_id or "").strip()
                label = identifier.split(":")[-1] or identifier or "default"
            sync_profile = CortexProfile(client, label, scope_id=scope_id)
        else:
            raise CortexError(
                "target must be a CortexProfile, AsyncCortexProfile, "
                "CortexClient or AsyncCortexClient",
                code="invalid_options",
            )
        self.async_client = async_client
        self.client = async_client
        self.sync_profile = sync_profile
        self.sync_client = sync_profile.client
        self.name = sync_profile.name
        self.scope_id = sync_profile.scope_id
        self._profile = sync_profile

    @classmethod
    def from_sync_profile(cls, profile: CortexProfile) -> "AsyncCortexProfile":
        return cls(profile)

    @property
    def profile(self) -> CortexProfile:
        return self._profile

    def __repr__(self) -> str:
        return (
            f"AsyncCortexProfile(name={self.name!r}, scope_id={self.scope_id!r})"
        )

    async def _run(self, fn: Any, *args: Any, ensure_scope: bool = False, **kwargs: Any) -> Any:
        def _call() -> Any:
            if ensure_scope:
                self._profile._ensure_scope()
            return fn(*args, **kwargs)

        return await asyncio.to_thread(_call)

    # -- writes --------------------------------------------------------------

    async def arecord(
        self,
        content: str,
        *,
        title: Optional[str] = None,
        source_uri: Optional[str] = None,
        valid_at: Any = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> RecordResultModel:
        clean = _clean_metadata(metadata, title)

        def _sync() -> Dict[str, Any]:
            self._profile._ensure_scope()
            return self.sync_client.record(
                str(content or ""),
                scope_id=self.scope_id,
                source_uri=source_uri,
                valid_at=valid_at,
                metadata=clean or None,
            )

        return RecordResultModel.from_dict(await asyncio.to_thread(_sync))

    async def aremember(
        self,
        content: str,
        *,
        title: Optional[str] = None,
        source_uri: Optional[str] = None,
        claim_key: Optional[str] = None,
        valid_at: Any = None,
        metadata: Optional[Mapping[str, Any]] = None,
    ) -> RecordResultModel:
        payload = await asyncio.to_thread(
            self._profile.remember,
            content,
            title=title,
            source_uri=source_uri,
            claim_key=claim_key,
            valid_at=valid_at,
            metadata=metadata,
        )
        return RecordResultModel.from_dict(payload)

    async def aassert_belief(
        self,
        claim_key: str,
        content: str,
        derived_from: Optional[Sequence[str]] = None,
        quotes: Optional[Sequence[str]] = None,
        *,
        valid_at: Any = None,
        operation: Optional[str] = None,
    ) -> AssertResultModel:
        def _sync() -> Dict[str, Any]:
            self._profile._ensure_scope()
            return self.sync_client.assert_belief(
                claim_key,
                content,
                derived_from=derived_from,
                quotes=quotes,
                scope_id=self.scope_id,
                valid_at=valid_at,
                operation=operation,
            )

        return AssertResultModel.from_dict(await asyncio.to_thread(_sync))

    async def aapprove(
        self,
        belief_id: str,
        payload_hash: str,
        *,
        curator_token: Optional[str] = None,
        token: Optional[str] = None,
        curator_id: Optional[str] = None,
    ) -> AssertResultModel:
        return await self.async_client.aapprove(
            belief_id,
            payload_hash,
            curator_token=curator_token,
            token=token,
            curator_id=curator_id,
            scope_id=self.scope_id,
        )

    async def aforget(
        self,
        *,
        reason: str,
        value: Optional[str] = None,
        evidence_id: Optional[str] = None,
        belief_id: Optional[str] = None,
    ) -> ForgetResultModel:
        payload = await asyncio.to_thread(
            self._profile.forget,
            reason=reason,
            value=value,
            evidence_id=evidence_id,
            belief_id=belief_id,
        )
        return ForgetResultModel.from_dict(payload)

    # -- reads ---------------------------------------------------------------

    async def arecall(
        self,
        query: str,
        *,
        budget: Optional[Budget] = None,
        k: Optional[int] = None,
        max_tokens: Optional[int] = None,
        rerank: Optional[bool] = None,
        as_of_valid: Any = None,
        as_of_recorded: Any = UNSET,
        include_history: Optional[bool] = None,
        scope_ids: Optional[Union[Sequence[str], str]] = None,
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
    ) -> RecallResultModel:
        params = resolve_budget(budget, k=k, max_tokens=max_tokens, rerank=rerank)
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
        if recall_restrictions is not None:
            restrictions["recall_restrictions"] = recall_restrictions

        def _sync() -> Dict[str, Any]:
            if scope_ids is not None:
                payload = recall_for_tool(
                    self._profile,
                    str(query or ""),
                    k=params["k"],
                    max_tokens=params["max_tokens"],
                    rerank=params["rerank"],
                    scope_ids=scope_ids,
                    **restrictions,
                )
                return payload
            return self._profile.recall(
                str(query or ""),
                k=params["k"],
                max_tokens=params["max_tokens"],
                rerank=params["rerank"],
                as_of_valid=as_of_valid,
                include_history=include_history,
                **restrictions,
            )

        return RecallResultModel.from_dict(await asyncio.to_thread(_sync))

    async def aresolve(
        self,
        subject: Optional[str] = None,
        setting: Optional[str] = None,
        *,
        query: Optional[str] = None,
        resolution: Optional[Mapping[str, Any]] = None,
        options: Optional[Mapping[str, Any]] = None,
        ablation: Optional[Mapping[str, Any]] = None,
        deadline_at: Optional[Any] = None,
        project_id: Optional[str] = None,
        ambiguous_subject: Optional[bool] = None,
        aliases: Optional[Mapping[str, str]] = None,
        budget: Optional[Budget] = None,
        k: Optional[int] = None,
        max_tokens: Optional[int] = None,
        rerank: Optional[bool] = None,
        as_of_valid: Any = None,
        as_of_recorded: Any = UNSET,
        scope_ids: Optional[Union[Sequence[str], str]] = None,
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
    ) -> RecallResultModel:
        resolution_body = _resolution_request(
            subject,
            setting,
            resolution=resolution,
            options=options,
            ablation=ablation,
            deadline_at=deadline_at,
            project_id=project_id,
            ambiguous_subject=ambiguous_subject,
            aliases=aliases,
        )
        params = resolve_budget(budget, k=k, max_tokens=max_tokens, rerank=rerank)
        topic = str(query) if query is not None else str(
            resolution_body.get("setting") or resolution_body.get("subject") or ""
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
        if recall_restrictions is not None:
            restrictions["recall_restrictions"] = recall_restrictions

        def _sync() -> Dict[str, Any]:
            if scope_ids is None:
                self._profile._ensure_scope()
                return self.sync_client.recall(
                    topic,
                    scope=self.scope_id,
                    k=params["k"],
                    max_tokens=params["max_tokens"],
                    rerank=params["rerank"],
                    as_of_valid=as_of_valid,
                    resolution=resolution_body,
                    **restrictions,
                )
            return self.sync_client.recall(
                topic,
                scope_ids=scope_ids,
                k=params["k"],
                max_tokens=params["max_tokens"],
                rerank=params["rerank"],
                as_of_valid=as_of_valid,
                resolution=resolution_body,
                **restrictions,
            )

        return RecallResultModel.from_dict(await asyncio.to_thread(_sync))

    async def agraph(
        self,
        *,
        limit: Optional[int] = None,
        connected_only: Optional[bool] = None,
        scope_ids: Optional[Union[Sequence[str], str]] = None,
    ) -> Dict[str, Any]:
        if scope_ids is None:
            return await asyncio.to_thread(
                self.sync_client.graph_core,
                scope=self.scope_id,
                limit=limit,
                connected_only=connected_only,
            )
        return await asyncio.to_thread(
            self.sync_client.graph_core,
            scope_ids=scope_ids,
            limit=limit,
            connected_only=connected_only,
        )

    async def aimpact_preview(self, **kwargs: Any) -> ImpactPreviewModel:
        if "scope" not in kwargs and "scope_id" not in kwargs:
            kwargs["scope_id"] = self.scope_id
        return await self.async_client.aimpact_preview(**kwargs)

    async def aimpact_confirm(self, preview: Any = None, **kwargs: Any) -> ImpactPreviewModel:
        if "scope" not in kwargs and "scope_id" not in kwargs:
            kwargs["scope_id"] = self.scope_id
        return await self.async_client.aimpact_confirm(preview, **kwargs)

    async def aconfigure_learning(
        self,
        profile: Mapping[str, Any],
        *,
        dry_run: Optional[bool] = None,
        expected_revision: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await asyncio.to_thread(
            self._profile.configure_learning,
            profile,
            dry_run=dry_run,
            expected_revision=expected_revision,
        )

    async def configure_learning(
        self,
        profile: Mapping[str, Any],
        *,
        dry_run: Optional[bool] = None,
        expected_revision: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self.aconfigure_learning(
            profile, dry_run=dry_run, expected_revision=expected_revision
        )

    async def aappend_learning_events(
        self,
        events: Sequence[Mapping[str, Any]],
        *,
        session_id: Optional[str] = None,
        consent: Optional[bool] = None,
        purpose: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await asyncio.to_thread(
            self._profile.append_learning_events,
            events,
            session_id=session_id,
            consent=consent,
            purpose=purpose,
        )

    async def append_learning_events(
        self,
        events: Sequence[Mapping[str, Any]],
        *,
        session_id: Optional[str] = None,
        consent: Optional[bool] = None,
        purpose: Optional[str] = None,
    ) -> Dict[str, Any]:
        return await self.aappend_learning_events(
            events, session_id=session_id, consent=consent, purpose=purpose
        )

    async def apromote_learning_event(
        self,
        *,
        session_id: Optional[str] = None,
        event_id: Optional[str] = None,
        revision: Optional[str] = None,
        consent: Optional[bool] = None,
    ) -> Dict[str, Any]:
        return await asyncio.to_thread(
            self._profile.promote_learning_event,
            session_id=session_id,
            event_id=event_id,
            revision=revision,
            consent=consent,
        )

    async def promote_learning_event(
        self,
        *,
        session_id: Optional[str] = None,
        event_id: Optional[str] = None,
        revision: Optional[str] = None,
        consent: Optional[bool] = None,
    ) -> Dict[str, Any]:
        return await self.apromote_learning_event(
            session_id=session_id,
            event_id=event_id,
            revision=revision,
            consent=consent,
        )

    async def ahealth(self) -> Dict[str, Any]:
        return await self.async_client.ahealth()
