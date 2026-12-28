"""One zero-dependency decoder for recall read restrictions and receipts.

The seven additive restrictions are the same across every Python client
surface (sync, async, local and profile).  A request carries any subset of
them; the daemon stamps a ``cortex/recall-restrictions@1`` receipt naming the
fields it actually applied.  A client must never treat an ordinary
``status: ok`` from an older endpoint as restricted evidence when a requested
field is missing from that receipt.
"""

from __future__ import annotations

import copy
import math
import re
from collections.abc import Mapping, Sequence
from datetime import date, datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

RECALL_RESTRICTION_RECEIPT_SCHEMA = "cortex/recall-restrictions@1"

#: Canonical wire names, in the order used by the receipts.
RECALL_RESTRICTION_FIELDS = (
    "asOfRecorded",
    "pageSlug",
    "referenceTime",
    "timeZone",
    "eventInterval",
    "labels",
    "sourceContextTokens",
)

#: Python keyword / REST snake_case aliases for the same canonical fields.
_FIELD_ALIASES = {
    "asOfRecorded": "asOfRecorded",
    "as_of_recorded": "asOfRecorded",
    "pageSlug": "pageSlug",
    "page_slug": "pageSlug",
    "referenceTime": "referenceTime",
    "reference_time": "referenceTime",
    "timeZone": "timeZone",
    "time_zone": "timeZone",
    "eventInterval": "eventInterval",
    "event_interval": "eventInterval",
    "labels": "labels",
    "sourceContextTokens": "sourceContextTokens",
    "source_context_tokens": "sourceContextTokens",
}

_WIRE_KEYS = {
    "asOfRecorded": "as_of_recorded",
    "pageSlug": "page_slug",
    "referenceTime": "reference_time",
    "timeZone": "time_zone",
    "eventInterval": "event_interval",
    "labels": "labels",
    "sourceContextTokens": "source_context_tokens",
}

MAX_SAFE_INTEGER = 2**53 - 1
MAX_DATE_MS = 8.64e15
MAX_LABEL_PREDICATES = 16
_LABEL_GROUPS = ("all", "any", "none")
_LABEL_KEY_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,63}$")
_LABEL_CONTROL_PATTERN = re.compile(r"[\x00-\x1f\x7f]")

#: Sentinel distinguishing an omitted keyword argument from an explicit value.
UNSET: Any = object()


def _invalid(message: str) -> None:
    from .client import CortexError  # lazy import keeps this module cycle-free

    raise CortexError(message, code="invalid_request")


def _field_present(mapping: Mapping[str, Any], canonical: str) -> bool:
    for key in _FIELD_ALIASES:
        if _FIELD_ALIASES[key] == canonical and key in mapping:
            return True
    return False


def requested_recall_restriction_fields(
    request: Mapping[str, Any],
) -> List[str]:
    """Return the canonical restriction fields present in a request mapping.

    Presence is a key check (as on the wire): a JSON ``null`` request field is
    still a requested field and must be acknowledged by the receipt.  Both
    camelCase wire spellings and snake_case Python spellings are understood.
    """
    if not isinstance(request, Mapping):
        return []
    return [
        field
        for field in RECALL_RESTRICTION_FIELDS
        if _field_present(request, field)
    ]


def recall_restriction_receipt(fields: Sequence[str]) -> Dict[str, Any]:
    """Build the canonical applied-receipt object for ``fields``."""
    unique: List[str] = []
    seen = set()
    for field in fields:
        if not isinstance(field, str) or field in seen:
            continue
        seen.add(field)
        unique.append(field)
    return {"schema": RECALL_RESTRICTION_RECEIPT_SCHEMA, "fields": unique}


def recall_restriction_receipt_matches(
    requested: Sequence[str], response: Any
) -> bool:
    """True only when ``response`` acknowledges every requested field.

    Mirrors ``recallRestrictionReceiptMatches`` in core: an empty request is
    always satisfied (legacy plain reads stay usable), while any requested
    field requires the exact receipt schema and a ``fields`` array containing
    every requested name.  Duplicate, non-string and extra applied entries are
    tolerated; missing/renamed schema or malformed receipt shapes fail closed.
    """
    requested_fields = [
        field for field in (requested or []) if isinstance(field, str)
    ]
    if not requested_fields:
        return True
    if not isinstance(response, Mapping):
        return False
    receipt = response.get("recallRestrictions")
    if not isinstance(receipt, Mapping):
        return False
    if receipt.get("schema") != RECALL_RESTRICTION_RECEIPT_SCHEMA:
        return False
    fields = receipt.get("fields")
    if not isinstance(fields, list):
        return False
    applied = {field for field in fields if isinstance(field, str)}
    return all(field in applied for field in requested_fields)


# ---------------------------------------------------------------------------
# Request decoding and value validation
# ---------------------------------------------------------------------------


def _values_equivalent(left: Any, right: Any) -> bool:
    left_number = isinstance(left, (int, float)) and not isinstance(left, bool)
    right_number = isinstance(right, (int, float)) and not isinstance(right, bool)
    if left_number and right_number:
        return float(left) == float(right) and not (
            isinstance(left, float) and math.isnan(left)
        ) and not (isinstance(right, float) and math.isnan(right))
    return type(left) is type(right) and left == right


def _normalize_time(value: Any, field: str) -> Any:
    if isinstance(value, bool):
        _invalid(f"{field} must be a finite epoch timestamp or ISO-8601 string")
    if isinstance(value, datetime):
        stamp = value if value.tzinfo is not None else value.replace(tzinfo=timezone.utc)
        return stamp.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    if isinstance(value, date):
        return (
            datetime(value.year, value.month, value.day, tzinfo=timezone.utc)
            .isoformat()
            .replace("+00:00", "Z")
        )
    if isinstance(value, int):
        if abs(value) > MAX_SAFE_INTEGER:
            _invalid(f"{field} is outside the safe integer range")
        return value
    if isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer():
            _invalid(f"{field} must be an integer timestamp")
        parsed = int(value)
        if abs(parsed) > MAX_SAFE_INTEGER:
            _invalid(f"{field} is outside the safe integer range")
        return parsed
    if isinstance(value, str):
        text = value.strip()
        if not text:
            _invalid(f"{field} must be non-empty")
        return text
    _invalid(f"{field} must be a finite epoch timestamp or ISO-8601 string")
    return None


def _normalize_page_slug(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        _invalid("page_slug must be a non-empty string")
    return value.strip()


def _normalize_time_zone(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        _invalid("time_zone must be a non-empty IANA time zone")
    zone = value.strip()
    try:
        from zoneinfo import ZoneInfo

        try:
            ZoneInfo(zone)
        except Exception as exc:  # zoneinfo raises ZoneInfoNotFoundError/ValueError
            _invalid(f"time_zone '{zone}' is not supported")
            raise exc
    except ImportError:  # pragma: no cover - Python < 3.9 without zoneinfo
        pass
    return zone


def _normalize_event_interval(value: Any) -> Dict[str, Any]:
    if not isinstance(value, Mapping):
        _invalid("event_interval must be a {start, end} object")
    start = None
    end = None
    for key in ("start", "startAt", "start_at"):
        if key in value and value[key] is not None:
            start = value[key]
            break
    for key in ("end", "endAt", "end_at"):
        if key in value and value[key] is not None:
            end = value[key]
            break
    if start is None or end is None:
        _invalid("event_interval requires both start and end")
    normalized_start = _normalize_time(start, "event_interval.start")
    normalized_end = _normalize_time(end, "event_interval.end")
    if (
        isinstance(normalized_start, int)
        and isinstance(normalized_end, int)
        and not normalized_start < normalized_end
    ):
        _invalid("event_interval requires start < end")
    if isinstance(normalized_start, str) and normalized_start == normalized_end:
        _invalid("event_interval requires start < end")
    return {"start": normalized_start, "end": normalized_end}


def _normalize_label_pairs(name: str, raw: Any) -> Dict[str, str]:
    if isinstance(raw, Mapping):
        pairs: Dict[str, Any] = dict(raw)
    elif isinstance(raw, (list, tuple)):
        pairs = {}
        for entry in raw:
            if not isinstance(entry, Mapping):
                _invalid(f"labels.{name} entries must be objects")
            extras = set(entry) - {"key", "value"}
            if extras:
                _invalid(f"labels.{name} predicate has an unknown field")
            key = entry.get("key")
            val = entry.get("value")
            if not isinstance(key, str) or not isinstance(val, str):
                _invalid(f"labels.{name} predicate requires string key and value")
            if key in pairs and pairs[key] != val:
                _invalid(f"labels.{name}.{key} has conflicting values")
            pairs[key] = val
    else:
        _invalid(f"labels.{name} must be an object or predicate list")
    if not pairs:
        _invalid(f"labels.{name} must not be empty")
    out: Dict[str, str] = {}
    for key, val in pairs.items():
        if (
            not isinstance(key, str)
            or not _LABEL_KEY_PATTERN.match(key)
        ):
            _invalid(f"labels.{name} has an invalid key")
        if (
            not isinstance(val, str)
            or not val
            or len(val) > 256
            or _LABEL_CONTROL_PATTERN.search(val)
        ):
            _invalid(f"labels.{name}.{key} must be a bounded non-empty string")
        out[key] = val
    return out


def _normalize_labels(value: Any) -> Dict[str, Dict[str, str]]:
    if not isinstance(value, Mapping):
        _invalid("labels must be an object with all/any/none groups")
    for key in value:
        if key not in _LABEL_GROUPS:
            _invalid(f"labels has unknown predicate group '{key}'")
    out: Dict[str, Dict[str, str]] = {}
    total = 0
    for name in _LABEL_GROUPS:
        if name not in value:
            continue
        if value[name] is None:
            continue
        group = _normalize_label_pairs(name, value[name])
        total += len(group)
        if total > MAX_LABEL_PREDICATES:
            _invalid(f"labels accepts at most {MAX_LABEL_PREDICATES} predicates")
        out[name] = group
    if not out:
        _invalid("labels must not be empty")
    all_group = out.get("all")
    any_group = out.get("any")
    none_group = out.get("none")
    if all_group and any_group:
        for key, val in all_group.items():
            if key in any_group and any_group[key] != val:
                _invalid(f"labels.any.{key} contradicts labels.all.{key}")
    if none_group:
        for key, val in none_group.items():
            if all_group and all_group.get(key) == val:
                _invalid(f"labels.none.{key} contradicts labels.all.{key}")
            if any_group and any_group.get(key) == val:
                _invalid(f"labels.none.{key} contradicts labels.any.{key}")
    return out


def _normalize_source_context_tokens(value: Any) -> int:
    if isinstance(value, bool):
        _invalid("source_context_tokens must be a positive integer")
    if isinstance(value, int):
        parsed = value
    elif isinstance(value, float):
        if not math.isfinite(value) or not value.is_integer():
            _invalid("source_context_tokens must be a positive integer")
        parsed = int(value)
    else:
        _invalid("source_context_tokens must be a positive integer")
        return 0
    if parsed <= 0 or parsed > MAX_SAFE_INTEGER:
        _invalid("source_context_tokens must be a positive integer")
    return parsed


def decode_recall_restrictions(
    values: Mapping[str, Any],
    *,
    omit_none: bool = True,
) -> Tuple[Dict[str, Any], List[str]]:
    """Normalize one restriction mapping into ``(wire_fields, requested)``.

    Accepts both camelCase wire and snake_case Python spellings, rejects
    conflicting spellings for the same field, validates values once, and
    returns snake_case request-body fields plus the canonical requested-field
    list used for receipt verification.  Plain recalls with no restriction
    fields return ``({}, [])``.
    """
    resolved: Dict[str, Any] = {}
    for key, value in values.items():
        canonical = _FIELD_ALIASES.get(str(key))
        if canonical is None:
            continue
        if omit_none and value is None:
            continue
        if canonical in resolved:
            if not _values_equivalent(resolved[canonical], value):
                _invalid(f"conflicting spellings for recall restriction {canonical}")
            continue
        resolved[canonical] = value

    wire: Dict[str, Any] = {}
    requested: List[str] = []
    for field in RECALL_RESTRICTION_FIELDS:
        if field not in resolved:
            continue
        value = resolved[field]
        if field == "asOfRecorded":
            normalized: Any = _normalize_time(value, "as_of_recorded")
        elif field == "pageSlug":
            normalized = _normalize_page_slug(value)
        elif field == "referenceTime":
            normalized = _normalize_time(value, "reference_time")
        elif field == "timeZone":
            normalized = _normalize_time_zone(value)
        elif field == "eventInterval":
            normalized = _normalize_event_interval(value)
        elif field == "labels":
            normalized = _normalize_labels(value)
        else:
            normalized = _normalize_source_context_tokens(value)
        wire[_WIRE_KEYS[field]] = copy.deepcopy(normalized)
        requested.append(field)
    return wire, requested


__all__ = [
    "MAX_SAFE_INTEGER",
    "RECALL_RESTRICTION_FIELDS",
    "RECALL_RESTRICTION_RECEIPT_SCHEMA",
    "UNSET",
    "decode_recall_restrictions",
    "recall_restriction_receipt",
    "recall_restriction_receipt_matches",
    "requested_recall_restriction_fields",
]
