"""Portable wire-case observer for ``cortex/wire-cases@1``.

Dispatches a case only by its ``family`` and raw wire text through existing
public Python SDK validators/renderers. Never reads ``expected`` or branches
on case ids.
"""

from __future__ import annotations

import json
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
SDK_PYTHON = ROOT / "packages" / "sdk-python"
if str(SDK_PYTHON) not in sys.path:
    sys.path.insert(0, str(SDK_PYTHON))

from cortex_memory import (  # noqa: E402
    recall_restriction_receipt_matches,
    requested_recall_restriction_fields,
    validate_cortex_answer,
    validate_resolution,
)
from cortex_memory.fence import verify_canonical_fence  # noqa: E402
from cortex_memory.integrations.openai_agents import build_context_block  # noqa: E402

__all__ = [
    "WIRE_OBSERVATION_FAMILIES",
    "observe_wire_case",
    "validate_wire_observation",
]

WIRE_OBSERVATION_FAMILIES = ("answer", "fence", "resolution", "restrictions")
_OBSERVATION_KEYS = frozenset(("ok", "code", "rendered", "unsupported"))


def _nonempty_string(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"wire observation: {label} must be a non-empty string")
    return value


def validate_wire_observation(value: Any) -> dict[str, Any]:
    if not isinstance(value, Mapping):
        raise ValueError("wire observation must be an object")
    extra = set(value) - _OBSERVATION_KEYS
    if extra:
        raise ValueError(f"wire observation has unexpected fields: {sorted(extra)}")
    if "ok" not in value or type(value["ok"]) is not bool:
        raise ValueError("wire observation: ok must be a boolean")
    observation: dict[str, Any] = {"ok": value["ok"]}
    if "code" in value:
        observation["code"] = _nonempty_string(value["code"], "code")
    if "rendered" in value:
        if not isinstance(value["rendered"], str):
            raise ValueError("wire observation: rendered must be a string")
        observation["rendered"] = value["rendered"]
    if "unsupported" in value:
        if type(value["unsupported"]) is not bool:
            raise ValueError("wire observation: unsupported must be a boolean")
        observation["unsupported"] = value["unsupported"]
    return observation


def _read_case(c: Any) -> tuple[str, str]:
    if not isinstance(c, Mapping):
        raise ValueError("wire case must be an object")
    family = c.get("family")
    if family not in WIRE_OBSERVATION_FAMILIES:
        raise ValueError(f"wire case family is invalid: {family!r}")
    wire = c.get("wire")
    if not isinstance(wire, str):
        raise ValueError("wire case wire must be a string")
    return str(family), wire


def _parse_wire(wire: str) -> Any:
    try:
        return json.loads(wire)
    except (json.JSONDecodeError, ValueError) as exc:
        raise ValueError(f"wire case is not valid JSON: {exc}") from exc


def _read_issues(value: Any, label: str) -> list[str]:
    if not isinstance(value, list):
        raise ValueError(f"{label} validator returned a non-list result")
    return [_nonempty_string(entry, f"{label} issue") for entry in value]


def _observe_answer(wire: Any) -> dict[str, Any]:
    raw = validate_cortex_answer(wire)
    if not isinstance(raw, Mapping) or type(raw.get("ok")) is not bool:
        raise ValueError("answer validator returned an ill-formed result")
    if not isinstance(raw.get("errors"), list):
        raise ValueError("answer validator returned an ill-formed error result")
    errors = _read_issues(raw.get("errors"), "answer")
    if raw["ok"]:
        if errors:
            raise ValueError("answer validator returned ok=true with errors")
        return {"ok": True}
    if not errors:
        raise ValueError("answer validator returned ok=false without an error code")
    return {"ok": False, "code": errors[0]}


def _observe_fence(wire: Any) -> dict[str, Any]:
    if not isinstance(wire, Mapping) or not isinstance(wire.get("items"), list):
        return {"ok": False, "code": "items_required"}
    rendered = build_context_block(wire)
    if not isinstance(rendered, str):
        raise ValueError("fence renderer returned a non-string result")
    if rendered != "" and not verify_canonical_fence(rendered)["ok"]:
        return {"ok": False, "code": "fence_not_single"}
    return {"ok": True, "rendered": rendered}


def _observe_resolution(wire: Any) -> dict[str, Any]:
    resolution = wire
    context: dict[str, Any] = {}
    if isinstance(wire, Mapping):
        if "resolution" in wire:
            resolution = wire.get("resolution")
        raw_context = wire.get("context")
        if isinstance(raw_context, Mapping):
            context = dict(raw_context)
    response = context.get("response") if isinstance(context, Mapping) else None
    issues = _read_issues(
        validate_resolution(resolution, response, context), "resolution"
    )
    if not issues:
        return {"ok": True}
    return {"ok": False, "code": issues[0]}


def _observe_restrictions(wire: Any) -> dict[str, Any]:
    if not isinstance(wire, Mapping):
        raise ValueError("restrictions wire must be an object")
    request = wire.get("request")
    requested = requested_recall_restriction_fields(
        request if isinstance(request, Mapping) else {}
    )
    matched = recall_restriction_receipt_matches(requested, wire.get("response"))
    if not isinstance(matched, bool):
        raise ValueError("restriction receipt helper returned a non-boolean result")
    if matched:
        return {"ok": True}
    return {"ok": False, "code": "recall.unsupported"}


def observe_wire_case(c: Any) -> dict[str, Any]:
    family, wire = _read_case(c)
    parsed = _parse_wire(wire)
    if family == "answer":
        observed = _observe_answer(parsed)
    elif family == "fence":
        observed = _observe_fence(parsed)
    elif family == "resolution":
        observed = _observe_resolution(parsed)
    else:
        observed = _observe_restrictions(parsed)
    return validate_wire_observation(observed)
