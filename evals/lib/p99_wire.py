"""Shared wire-corpus loader for the Bun and stdlib unittest evaluators.

The corpus schema is ``cortex/wire-cases@1``. Each case carries its raw JSON
input in ``wire`` so both runtimes consume identical bytes. This loader
validates the envelope, unique ids, wire JSON parseability and the presence of
a boolean ``expected.ok`` before returning the validated case array.
"""

from __future__ import annotations

import json
from typing import Any

__all__ = [
    "WIRE_CASES_SCHEMA",
    "WIRE_CASE_FAMILIES",
    "WireCasesError",
    "load_wire_cases",
]

WIRE_CASES_SCHEMA = "cortex/wire-cases@1"
WIRE_CASE_FAMILIES = ("answer", "fence", "resolution", "restrictions")


class WireCasesError(ValueError):
    """Invalid wire corpus content (also a ``ValueError``)."""


def _reject_nonfinite(token: str) -> None:
    raise ValueError(f"non-JSON numeric token: {token}")


def _strict_loads(text: str, label: str) -> Any:
    try:
        return json.loads(text, parse_constant=_reject_nonfinite)
    except json.JSONDecodeError as exc:
        raise WireCasesError(f"{label} is invalid JSON: {exc}") from exc
    except ValueError as exc:
        raise WireCasesError(f"{label} is invalid JSON: {exc}") from exc


def load_wire_cases(text: str) -> list[dict[str, Any]]:
    """Validate ``text`` and return the case array.

    Raises :class:`WireCasesError` (a ``ValueError``) on invalid corpus JSON,
    wrong schema, invalid case envelopes, duplicate ids, invalid wire JSON or
    a missing/non-boolean ``expected.ok``.
    """
    if not isinstance(text, str):
        raise WireCasesError("wire corpus text must be a string")
    parsed = _strict_loads(text, "wire corpus")
    if not isinstance(parsed, dict):
        raise WireCasesError("wire corpus must be a JSON object")
    if parsed.get("schema") != WIRE_CASES_SCHEMA:
        raise WireCasesError(f"wire corpus schema must be {WIRE_CASES_SCHEMA}")
    raw_cases = parsed.get("cases")
    if not isinstance(raw_cases, list):
        raise WireCasesError("wire corpus cases must be an array")
    families = set(WIRE_CASE_FAMILIES)
    seen_ids: set[str] = set()
    cases: list[dict[str, Any]] = []
    for index, raw in enumerate(raw_cases):
        if not isinstance(raw, dict):
            raise WireCasesError(f"case {index} must be an object")
        case_id = raw.get("id")
        if not isinstance(case_id, str) or not case_id.strip():
            raise WireCasesError(f"case {index} id must be a non-empty string")
        if case_id in seen_ids:
            raise WireCasesError(f"duplicate case id: {case_id}")
        seen_ids.add(case_id)
        family = raw.get("family")
        if not isinstance(family, str) or family not in families:
            raise WireCasesError(f"case {case_id} family is invalid: {family!r}")
        wire = raw.get("wire")
        if not isinstance(wire, str):
            raise WireCasesError(f"case {case_id} wire must be a raw JSON string")
        _strict_loads(wire, f"case {case_id} wire")
        raw_expected = raw.get("expected")
        if not isinstance(raw_expected, dict):
            raise WireCasesError(f"case {case_id} expected must be an object")
        if "ok" not in raw_expected or type(raw_expected["ok"]) is not bool:
            raise WireCasesError(f"case {case_id} expected.ok must be a boolean")
        expected: dict[str, Any] = {"ok": raw_expected["ok"]}
        if "code" in raw_expected:
            code = raw_expected["code"]
            if not isinstance(code, str) or not code.strip():
                raise WireCasesError(
                    f"case {case_id} expected.code must be a non-empty string"
                )
            expected["code"] = code
        if "rendered" in raw_expected:
            rendered = raw_expected["rendered"]
            if not isinstance(rendered, str):
                raise WireCasesError(f"case {case_id} expected.rendered must be a string")
            expected["rendered"] = rendered
        cases.append(
            {
                "id": case_id,
                "family": family,
                "wire": wire,
                "expected": expected,
            }
        )
    return cases
