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
    validate_forget_reason,
    validate_resolution,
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

__version__ = SDK_VERSION

__all__ = [
    "ALL_SCOPES_WILDCARD",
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
    "DEFAULT_BASE_URL",
    "DEFAULT_PRIVATE_SCOPE_ID",
    "DEFAULT_SCOPE_ID",
    "DEFAULT_TIMEOUT_S",
    "MAX_REASON_LENGTH",
    "MIN_REASON_LENGTH",
    "PROFILE_SCOPE_PREFIX",
    "RESERVED_METADATA_KEYS",
    "RESOLUTION_REASONS",
    "RESOLUTION_SCHEMA",
    "RESOLUTION_STATES",
    "SDK_VERSION",
    "__version__",
    "as_profile",
    "continuity_capabilities_v1",
    "continuity_unsupported",
    "format_evidence_locator",
    "negotiate_continuity_capabilities",
    "normalize_recall",
    "profile_scope_id",
    "resolution_capability",
    "resolution_capability_from_health",
    "resolution_unsupported",
    "sanitize_profile_name",
    "validate_forget_reason",
    "validate_resolution",
]
