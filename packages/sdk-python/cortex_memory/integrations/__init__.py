"""Framework bridges for the Cortex v2 Python SDK.

Every module here is standard library only — importing one never installs or
requires the framework it adapts to, because each bridge is duck-typed against
the shape the framework documents:

* :mod:`cortex_memory.integrations.openai_agents` — memory policy, data-fenced
  context block, and OpenAI Agents SDK / tool-calling descriptors.
* :mod:`cortex_memory.integrations.langgraph` — a ``BaseStore``-shaped store
  over signed Cortex records.
* :mod:`cortex_memory.integrations.litellm` — a ``CustomLogger`` callback that
  injects fenced memory before a call and records the turn afterwards.
* :mod:`cortex_memory.integrations.crewai` — a CrewAI-shaped external memory
  adapter (``save`` / ``search`` / ``forget`` / ``reset``).
* :mod:`cortex_memory.integrations.pydantic_ai` — typed recall/remember/forget
  tools plus a fenced system-prompt context helper.
"""

from __future__ import annotations

from . import crewai, langgraph, litellm, openai_agents, pydantic_ai

__all__ = ["crewai", "langgraph", "litellm", "openai_agents", "pydantic_ai"]
