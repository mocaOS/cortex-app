"""Cortex v2 Python SDK — accountable memory for agents, zero dependencies.

Two layers, both standard library only:

``CortexClient``
    A one-to-one view of the daemon's ``/v1/*`` JSON surface (``record``,
    ``assert_belief``, ``recall``, ``forget``, ``list_documents``,
    ``graph_core``, ``enrich``, ``create_scope``, ``verify``, …), including the
    operator routes that maintain a large instance: ``forget_by_source`` /
    ``forget_status`` / ``forget_abort``, ``archive`` / ``unarchive``, ``stats``
    and the dry-run/batching knobs on ``enrich``.

``CortexProfile``
    The five-verb memory facade over one deterministic profile scope:
    ``remember`` / ``ingest`` / ``recall`` / ``forget`` / ``list``.

Framework bridges live in :mod:`cortex_memory.integrations` and import nothing
outside the standard library either:

* ``cortex_memory.integrations.openai_agents`` — the memory policy, the
  ``<cortex_data_only>`` context block and OpenAI Agents SDK tool descriptors.
* ``cortex_memory.integrations.langgraph`` — a LangGraph ``BaseStore``-shaped
  store over signed Cortex records.

Quickstart::

    from cortex_memory import CortexClient

    profile = CortexClient().profile("my-project")
    profile.remember("Deploys run on Fridays.", claim_key="deploy.day")
    hit = profile.recall("deploy cadence")
    print(hit["status"], hit["fenced_context"])

Integrations::

    from cortex_memory.integrations.openai_agents import create_openai_agent_tools
"""

from __future__ import annotations

from .client import (
    ALL_SCOPES_WILDCARD,
    ANSWER_MAX_COMPOSITION_CALLS,
    ANSWER_MAX_RECALL_CALLS,
    ANSWER_OUTCOMES,
    ANSWER_SCHEMA,
    ANSWER_STOP_REASONS,
    CONTINUITY_CURSOR_MAX_AGE_MS,
    CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS,
    CONTINUITY_ERROR_CODES,
    CONTINUITY_EVENT_TYPES,
    CONTINUITY_FEEDBACK_KINDS,
    CONTINUITY_MAX_CAPTURE_BYTES,
    CONTINUITY_MAX_CAPTURE_TTL_MS,
    CONTINUITY_MAX_REVALIDATION_CHECKPOINTS,
    CONTINUITY_ROUTES,
    CONTINUITY_SCHEMA,
    DEFAULT_BASE_URL,
    DEFAULT_PRIVATE_SCOPE_ID,
    DEFAULT_SCOPE_ID,
    DEFAULT_TIMEOUT_S,
    MAX_REASON_LENGTH,
    MIN_REASON_LENGTH,
    RESOLUTION_REASONS,
    RESOLUTION_SCHEMA,
    RESOLUTION_STATES,
    SDK_VERSION,
    CortexClient,
    CortexError,
    CortexScopeError,
    continuity_capabilities_v1,
    continuity_unsupported,
    format_evidence_locator,
    negotiate_continuity_capabilities,
    resolution_capability,
    resolution_capability_from_health,
    resolution_unsupported,
    validate_answer,
    validate_cortex_answer,
    validate_forget_reason,
    validate_resolution,
)
from .restrictions import (
    RECALL_RESTRICTION_FIELDS,
    RECALL_RESTRICTION_RECEIPT_SCHEMA,
    decode_recall_restrictions,
    recall_restriction_receipt,
    recall_restriction_receipt_matches,
    requested_recall_restriction_fields,
)
from .profile import (
    PROFILE_SCOPE_PREFIX,
    RESERVED_METADATA_KEYS,
    CortexProfile,
    as_profile,
    normalize_recall,
    profile_scope_id,
    sanitize_profile_name,
)
from .async_client import (
    BUDGETS,
    BUDGET_PRESETS,
    AsyncCortexClient,
    AsyncCortexProfile,
    budget_preset,
    resolve_budget,
    resolve_budget_params,
)
from .local import (
    DAEMON_EXECUTABLE_CANDIDATES,
    DEFAULT_LOCAL_BASE_URL,
    DEFAULT_LOCAL_HOST,
    DEFAULT_LOCAL_PORT,
    DEFAULT_LOCAL_SCOPE,
    LocalCortexError,
    LocalCortexProcess,
    LocalLaunchContext,
    default_local_db_path,
    discover_local_daemon,
    discover_local_daemon_command,
    find_local_cli_entrypoint,
    is_loopback_url,
    local_db_path,
    local_scope,
    open_local_cortex,
    open_local_cortex_async,
    probe_local_daemon,
    resolve_local_db_path,
    resolve_local_scope,
)
from .typed_models import (
    AssertResultModel,
    ForgetResultModel,
    ImpactPreviewModel,
    RecallCitation,
    RecallItemModel,
    RecallResultModel,
    RecallStatsModel,
    RecordResultModel,
    ResolutionModel,
)
from .integrations import openai_agents_native
from .integrations.openai_agents_native import (
    create_openai_agent_tools,
    memory_instructions,
    openai_agents_available,
)
from .session import AsyncCortexSession, CortexSession, SessionOutcome

__version__ = SDK_VERSION

__all__ = [
    "ALL_SCOPES_WILDCARD",
    "ANSWER_MAX_COMPOSITION_CALLS",
    "ANSWER_MAX_RECALL_CALLS",
    "ANSWER_OUTCOMES",
    "ANSWER_SCHEMA",
    "ANSWER_STOP_REASONS",
    "AsyncCortexClient",
    "AsyncCortexProfile",
    "AsyncCortexSession",
    "AssertResultModel",
    "BUDGETS",
    "BUDGET_PRESETS",
    "CONTINUITY_CURSOR_MAX_AGE_MS",
    "CONTINUITY_DEFAULT_MAX_REVALIDATION_CHECKPOINTS",
    "CONTINUITY_ERROR_CODES",
    "CONTINUITY_EVENT_TYPES",
    "CONTINUITY_FEEDBACK_KINDS",
    "CONTINUITY_MAX_CAPTURE_BYTES",
    "CONTINUITY_MAX_CAPTURE_TTL_MS",
    "CONTINUITY_MAX_REVALIDATION_CHECKPOINTS",
    "CONTINUITY_ROUTES",
    "CONTINUITY_SCHEMA",
    "CortexClient",
    "CortexError",
    "CortexProfile",
    "CortexScopeError",
    "CortexSession",
    "SessionOutcome",
    "DAEMON_EXECUTABLE_CANDIDATES",
    "DEFAULT_BASE_URL",
    "DEFAULT_LOCAL_BASE_URL",
    "DEFAULT_LOCAL_HOST",
    "DEFAULT_LOCAL_PORT",
    "DEFAULT_LOCAL_SCOPE",
    "DEFAULT_PRIVATE_SCOPE_ID",
    "DEFAULT_SCOPE_ID",
    "DEFAULT_TIMEOUT_S",
    "ForgetResultModel",
    "ImpactPreviewModel",
    "LocalCortexError",
    "LocalCortexProcess",
    "LocalLaunchContext",
    "MAX_REASON_LENGTH",
    "MIN_REASON_LENGTH",
    "PROFILE_SCOPE_PREFIX",
    "RECALL_RESTRICTION_FIELDS",
    "RECALL_RESTRICTION_RECEIPT_SCHEMA",
    "RESERVED_METADATA_KEYS",
    "RESOLUTION_REASONS",
    "RESOLUTION_SCHEMA",
    "RESOLUTION_STATES",
    "SDK_VERSION",
    "__version__",
    "RecallCitation",
    "RecallItemModel",
    "RecallResultModel",
    "RecallStatsModel",
    "RecordResultModel",
    "ResolutionModel",
    "as_profile",
    "budget_preset",
    "continuity_capabilities_v1",
    "continuity_unsupported",
    "create_openai_agent_tools",
    "decode_recall_restrictions",
    "default_local_db_path",
    "discover_local_daemon",
    "discover_local_daemon_command",
    "find_local_cli_entrypoint",
    "format_evidence_locator",
    "is_loopback_url",
    "local_db_path",
    "local_scope",
    "memory_instructions",
    "negotiate_continuity_capabilities",
    "normalize_recall",
    "open_local_cortex",
    "open_local_cortex_async",
    "openai_agents_available",
    "openai_agents_native",
    "probe_local_daemon",
    "profile_scope_id",
    "recall_restriction_receipt",
    "recall_restriction_receipt_matches",
    "requested_recall_restriction_fields",
    "resolution_capability",
    "resolution_capability_from_health",
    "resolution_unsupported",
    "resolve_budget",
    "resolve_budget_params",
    "resolve_local_db_path",
    "resolve_local_scope",
    "sanitize_profile_name",
    "validate_answer",
    "validate_cortex_answer",
    "validate_forget_reason",
    "validate_resolution",
]
