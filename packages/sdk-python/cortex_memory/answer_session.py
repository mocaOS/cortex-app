"""Wave 105 — zero-dependency Python cited answer session (`cortex/answer@1`).

Stdlib-only mirror of the TypeScript client-owned answer session: facet-aware
planning, bounded targeted follow-ups, normalized query and proof-set dedupe,
exact rational unit/numeric conflict detection, UTF-8 byte spans, validated
reader composition, and strict deadline/cancellation checks that forbid late
composition.
"""

from __future__ import annotations

import asyncio
import copy
import hashlib
import inspect
import math
import re
import threading
import time
import unicodedata
from fractions import Fraction
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

from .client import (
    ANSWER_MAX_COMPOSITION_CALLS,
    ANSWER_MAX_RECALL_CALLS,
    ANSWER_OUTCOMES,
    ANSWER_SCHEMA,
    ANSWER_STOP_REASONS,
    validate_cortex_answer,
)
from .fence import (
    measure_pinned_tokens as _measure_pinned_tokens,
)
from .fence import _encode_utf8 as _fence_encode_utf8

__all__ = [
    "ANSWER_SCHEMA",
    "AnswerSignal",
    "aanswer_session",
    "arun_answer_session",
    "answer_session",
    "canonical_facet_label",
    "decompose_question",
    "evaluate_facet_obligations",
    "next_follow_up_step",
    "normalize_follow_up_query",
    "run_answer_session",
    "slot_evidence_matches",
    "validate_cortex_answer",
    "verify_answer_grounding",
    "verify_composition_grounding",
]

SESSION_MAX_RECALLS = 2
DEFAULT_MAX_TOKENS = 1024
MAX_TIMER_MS = 2_147_483_647


# ---------------------------------------------------------------------------
# UTF-8 byte span helpers (mirroring core utf8 spans)
# ---------------------------------------------------------------------------

def _encode_utf8(text: str) -> bytes:
    return _fence_encode_utf8(text if isinstance(text, str) else "")


def _utf16_len(text: str) -> int:
    return len(str(text or "").encode("utf-16-le", errors="surrogatepass")) // 2


def _utf8_byte_len(text: str) -> int:
    return len(_encode_utf8(text))


def _sha256_hex(text: str) -> str:
    return hashlib.sha256(_encode_utf8(text)).hexdigest()


def _is_utf8_code_point_boundary(data: bytes, offset: int) -> bool:
    if offset <= 0 or offset >= len(data):
        return True
    return (data[offset] & 0xC0) != 0x80


def _verify_utf8_byte_span(
    content: str,
    start: Any,
    end: Any,
    quote: Optional[str] = None,
    unit: str = "utf8_byte",
) -> Dict[str, Any]:
    if not isinstance(content, str):
        return {"ok": False, "reason": "invalid_text"}
    if unit != "utf8_byte":
        return {"ok": False, "reason": "invalid_unit"}
    if (
        isinstance(start, bool)
        or isinstance(end, bool)
        or not isinstance(start, int)
        or not isinstance(end, int)
        or start < 0
        or end <= start
        or start > 2**53 - 1
        or end > 2**53 - 1
    ):
        return {"ok": False, "reason": "invalid_offsets"}
    data = _encode_utf8(content)
    if end > len(data):
        return {"ok": False, "reason": "out_of_range"}
    if not _is_utf8_code_point_boundary(data, start) or not _is_utf8_code_point_boundary(data, end):
        return {"ok": False, "reason": "split_code_point"}
    sliced = data[start:end]
    try:
        decoded = sliced.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        return {"ok": False, "reason": "invalid_utf8"}
    if quote is not None:
        if decoded != quote or _encode_utf8(quote) != sliced:
            return {"ok": False, "reason": "quote_mismatch"}
    return {"ok": True}


def _find_utf8_byte_spans(content: str, quote: str) -> List[Tuple[int, int]]:
    if not isinstance(content, str) or not isinstance(quote, str) or quote == "":
        return []
    haystack = _encode_utf8(content)
    needle = _encode_utf8(quote)
    if not needle:
        return []
    spans: List[Tuple[int, int]] = []
    start = 0
    while True:
        index = haystack.find(needle, start)
        if index < 0:
            break
        end = index + len(needle)
        if _is_utf8_code_point_boundary(haystack, index) and _is_utf8_code_point_boundary(
            haystack, end
        ):
            spans.append((index, end))
        start = index + 1
    return spans


def _read_declared_byte_range(value: Any) -> Dict[str, Any]:
    if not isinstance(value, Mapping):
        return {"present": False, "valid": False}
    unit = value.get("unit")
    if unit is not None and unit != "utf8_byte":
        return {"present": True, "valid": False}
    raw_start = value.get("byteStart")
    if raw_start is None:
        raw_start = value.get("utf8ByteStart")
    if raw_start is None:
        raw_start = value.get("start")
    if raw_start is None:
        raw_start = value.get("byte_start")
    raw_end = value.get("byteEnd")
    if raw_end is None:
        raw_end = value.get("utf8ByteEnd")
    if raw_end is None:
        raw_end = value.get("end")
    if raw_end is None:
        raw_end = value.get("byte_end")
    if raw_start is None and raw_end is None:
        return {"present": False, "valid": False}

    def as_int(candidate: Any) -> Optional[int]:
        if isinstance(candidate, bool) or not isinstance(candidate, (int, float)):
            return None
        if isinstance(candidate, float) and (not math.isfinite(candidate) or not candidate.is_integer()):
            return None
        value_int = int(candidate)
        if value_int > 2**53 - 1:
            return None
        return value_int

    start = as_int(raw_start)
    end = as_int(raw_end)
    if start is None or end is None or start < 0 or end <= start:
        return {"present": True, "valid": False}
    return {"present": True, "valid": True, "start": start, "end": end}


# ---------------------------------------------------------------------------
# Shared deterministic helpers
# ---------------------------------------------------------------------------

STOP_WORDS = {
    "what", "when", "where", "who", "whom", "whose", "which", "why", "how",
    "does", "do", "did", "is", "are", "was", "were", "the", "and", "for",
    "with", "that", "this", "from", "into", "about", "tell", "show", "give",
    "list", "find", "name", "please", "can", "could", "should", "would",
    "has", "have", "had", "happen", "happens", "happened",
}


def _non_empty(value: Any) -> str:
    return value if isinstance(value, str) and value.strip() else ""


def _is_record(value: Any) -> bool:
    return isinstance(value, Mapping)


def _estimate_tokens(text: Any) -> int:
    return _measure_pinned_tokens(text)


def _query_tokens(query: str) -> List[str]:
    normalized = unicodedata.normalize("NFKC", str(query or "")).lower()
    words: List[str] = []
    current: List[str] = []
    for char in normalized:
        category = unicodedata.category(char)
        if category.startswith("L") or category.startswith("N"):
            current.append(char)
        else:
            if current:
                words.append("".join(current))
                current = []
    if current:
        words.append("".join(current))
    out: List[str] = []
    for word in words:
        if (len(word) < 3 and not any(ch.isdigit() for ch in word)) or word in STOP_WORDS:
            continue
        if word not in out:
            out.append(word)
    return out


def _extract_sentence(content: str, tokens: Sequence[str]) -> str:
    text = str(content or "").strip()
    sentences = [part.strip() for part in re.split(r"(?<=[.!?])\s+", text) if part.strip()]
    if not sentences:
        return text
    best = sentences[0]
    best_score = -1
    for sentence in sentences:
        lower = sentence.lower()
        score = sum(1 for token in tokens if token in lower)
        if score > best_score:
            best = sentence
            best_score = score
    return best


def _normalize_claim_text(text: str) -> str:
    return re.sub(r"\s+", " ", str(text or "").strip()).lower()


def _is_sha256_hex(value: Any) -> bool:
    return isinstance(value, str) and bool(re.fullmatch(r"[0-9a-fA-F]{64}", value))


def _effective_content_hash(parent_text: str, candidates: Sequence[Any]) -> Optional[str]:
    for candidate in candidates:
        if _is_sha256_hex(candidate):
            if _sha256_hex(parent_text).lower() == str(candidate).lower():
                return str(candidate)
            return None
    return None


def normalize_follow_up_query(query: str) -> str:
    text = unicodedata.normalize("NFKC", str(query or ""))
    return re.sub(r"\s+", " ", text).strip().lower()


def _clone_source(source: Mapping[str, Any]) -> Dict[str, Any]:
    cloned = dict(source)
    locator = source.get("locator")
    if isinstance(locator, Mapping):
        cloned["locator"] = dict(locator)
    return cloned


def _clone_claim(claim: Mapping[str, Any]) -> Dict[str, Any]:
    return {"text": claim.get("text", ""), "support": list(claim.get("support") or [])}


def _response_signature(response: Any) -> str:
    if not isinstance(response, Mapping) or not isinstance(response.get("items"), list):
        return ""
    lines: List[str] = []
    for item in response.get("items") or []:
        if not isinstance(item, Mapping):
            continue
        parts = []
        for key in ("scopeId", "id", "contentHash", "content"):
            value = item.get(key)
            parts.append(value if isinstance(value, str) else "")
        lines.append("\x00".join(parts))
    lines.sort()
    return "\n".join(lines)


def _raw_claim_cost(value: Any) -> int:
    if not isinstance(value, list):
        return 0
    total = 0
    for claim in value:
        if isinstance(claim, Mapping) and isinstance(claim.get("text"), str):
            total += _estimate_tokens(claim["text"])
    return total


# ---------------------------------------------------------------------------
# Exact rational quantity conflict detection
# ---------------------------------------------------------------------------

_UNIT_FACTORS: Dict[str, Tuple[str, Fraction, str]] = {}


def _register_units(names: Sequence[str], dimension: str, base: str, factor: Fraction, label: str = "") -> None:
    for name in names:
        _UNIT_FACTORS[name] = (dimension, factor, label or base)


_register_units(["ms", "msec", "millisecond", "milliseconds"], "time", "second", Fraction(1, 1000))
_register_units(["s", "sec", "secs", "second", "seconds"], "time", "second", Fraction(1))
_register_units(["min", "mins", "minute", "minutes"], "time", "second", Fraction(60))
_register_units(["h", "hr", "hrs", "hour", "hours"], "time", "second", Fraction(3600))
_register_units(["d", "day", "days"], "time", "second", Fraction(86400))
_register_units(["wk", "wks", "week", "weeks"], "time", "second", Fraction(604800))
_register_units(["month", "months"], "time", "second", Fraction(2592000))
_register_units(["quarter", "quarters"], "time", "second", Fraction(7776000))
_register_units(["year", "years"], "time", "second", Fraction(31536000))
_register_units(["b", "byte", "bytes"], "data", "byte", Fraction(1))
_register_units(["kb", "kilobyte", "kilobytes"], "data", "byte", Fraction(1000))
_register_units(["mb", "megabyte", "megabytes"], "data", "byte", Fraction(10**6))
_register_units(["gb", "gigabyte", "gigabytes"], "data", "byte", Fraction(10**9))
_register_units(["tb", "terabyte", "terabytes"], "data", "byte", Fraction(10**12))
_register_units(["kib", "kibibyte", "kibibytes"], "data", "byte", Fraction(1024))
_register_units(["mib", "mebibyte", "mebibytes"], "data", "byte", Fraction(1024**2))
_register_units(["gib", "gibibyte", "gibibytes"], "data", "byte", Fraction(1024**3))
_register_units(["tib", "tebibyte", "tebibytes"], "data", "byte", Fraction(1024**4))
_register_units(["%", "percent", "pct", "prozent"], "percent", "percent", Fraction(1))
for _code in (
    "usd", "eur", "gbp", "jpy", "chf", "cad", "aud", "cny", "inr", "sek", "nok", "nzd", "sgd",
):
    _register_units([_code], "currency", "currency", Fraction(1), _code.upper())
_register_units(["$"], "currency", "currency", Fraction(1), "SYMBOL:$")
_register_units(["€"], "currency", "currency", Fraction(1), "SYMBOL:€")
_register_units(["£"], "currency", "currency", Fraction(1), "SYMBOL:£")
_register_units(
    ["mm", "millimeter", "millimeters", "millimetre", "millimetres"],
    "length", "meter", Fraction(1, 1000),
)
_register_units(
    ["cm", "centimeter", "centimeters", "centimetre", "centimetres"],
    "length", "meter", Fraction(1, 100),
)
_register_units(["m", "meter", "meters", "metre", "metres"], "length", "meter", Fraction(1))
_register_units(
    ["km", "kilometer", "kilometers", "kilometre", "kilometres"],
    "length", "meter", Fraction(1000),
)
_register_units(["mg", "milligram", "milligrams"], "mass", "gram", Fraction(1, 1000))
_register_units(["g", "gram", "grams"], "mass", "gram", Fraction(1))
_register_units(["kg", "kilogram", "kilograms"], "mass", "gram", Fraction(1000))

_UNIT_STOPWORDS = {
    "a", "an", "and", "are", "as", "at", "be", "by", "for", "from", "has",
    "have", "in", "is", "it", "of", "on", "or", "per", "that", "the", "this",
    "to", "was", "were", "will", "with", "not", "no", "only", "about",
    "over", "under", "than",
}

_CURRENCY_CODES = (
    "usd", "eur", "gbp", "jpy", "chf", "cad", "aud", "cny", "inr", "sek", "nok", "nzd", "sgd",
)
_NUM_RE = r"\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d+)?"
_UNIT_RE = r"%|€|\$|£|[A-Za-z][A-Za-z]{0,20}"
_UNIT_SAFE_RE = r"%|€|\$|£|(?!(?:to|and)\b)[A-Za-z][A-Za-z]{0,20}"
_CURRENCY_PREFIX_RE = r"(?:[$€£]|(?:" + "|".join(_CURRENCY_CODES) + r")\b)"
_PREFIX_PHRASE = (
    r"(?:(?:must\s+not\s+exceed|must\s+not\s+be\s+more\s+than|no\s+more\s+than|"
    r"not\s+more\s+than|no\s+less\s+than|must\s+not|at\s+least|at\s+most|"
    r"more\s+than|less\s+than|minimum|maximum|min|max)\b\s*|"
    r"(?:>=|<=|≥|≤|>|<)\s*|(?:only|exactly|about|approximately)\b\s*|~\s*|"
    r"(?:never|without|not|no|kein|nicht|ohne)\b\s*)"
)
_PREFIX_RE = r"(?:" + _PREFIX_PHRASE + r")*"

_BETWEEN_RE = re.compile(
    r"(?<![\w-])(?P<prefix>" + _PREFIX_RE + r")between\s+"
    r"(?P<cprefix1>" + _CURRENCY_PREFIX_RE + r"\s*)?"
    r"(?P<num1>" + _NUM_RE + r")\s*(?P<unit1>" + _UNIT_SAFE_RE + r")?\s+and\s+"
    r"(?P<cprefix2>" + _CURRENCY_PREFIX_RE + r"\s*)?"
    r"(?P<num2>" + _NUM_RE + r")\s*(?P<unit2>" + _UNIT_RE + r")?(?![\w])",
    re.IGNORECASE | re.UNICODE,
)
_QUANTITY_RE = re.compile(
    r"(?<![\w-])(?P<prefix>" + _PREFIX_RE + r")"
    r"(?P<cprefix>" + _CURRENCY_PREFIX_RE + r"\s*)?"
    r"(?P<num1>" + _NUM_RE + r")"
    r"(?:\s*(?P<unit1>" + _UNIT_SAFE_RE + r"))?"
    r"(?:\s*(?:-|–|—|\bto\b)\s*(?P<num2>" + _NUM_RE + r")"
    r"(?:\s*(?P<unit2>" + _UNIT_RE + r"))?)?(?![\w])",
    re.IGNORECASE | re.UNICODE,
)


def _parse_rational(raw: str) -> Optional[Fraction]:
    text = str(raw or "").strip()
    if not re.fullmatch(r"[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:[.,]\d+)?", text):
        return None
    negative = text.startswith("-")
    body = text.lstrip("+-")
    if re.fullmatch(r"\d{1,3}(?:,\d{3})+", body):
        body = body.replace(",", "")
    else:
        body = body.replace(",", ".")
    if "." in body:
        int_part, frac_part = body.split(".", 1)
        frac = len(frac_part)
        value = Fraction(int(int_part + frac_part), 10**frac)
    else:
        value = Fraction(int(body), 1)
    return -value if negative else value


def _parse_prefix_semantics(raw_prefix: str) -> Tuple[str, str]:
    rest = re.sub(r"\s+", " ", str(raw_prefix or "")).strip().lower()
    polarity = "positive"
    bound = "exact"

    def consume(phrase: str) -> bool:
        nonlocal rest
        if rest == phrase:
            rest = ""
            return True
        if rest.startswith(phrase + " "):
            rest = rest[len(phrase) + 1:].strip()
            return True
        return False

    while rest:
        before = rest
        if consume("must not exceed") or consume("must not be more than"):
            bound = "le"
        elif consume("no more than") or consume("not more than"):
            bound = "le"
        elif consume("no less than"):
            bound = "ge"
        elif consume("at least") or consume("minimum") or consume("min"):
            bound = "ge"
        elif consume("at most") or consume("maximum") or consume("max"):
            bound = "le"
        elif consume("more than"):
            bound = "gt"
        elif consume("less than"):
            bound = "lt"
        elif rest.startswith(">="):
            rest = rest[2:].strip()
            bound = "ge"
        elif rest.startswith("≤"):
            rest = rest[1:].strip()
            bound = "le"
        elif rest.startswith(">"):
            rest = rest[1:].strip()
            bound = "gt"
        elif rest.startswith("<="):
            rest = rest[2:].strip()
            bound = "le"
        elif rest.startswith("≥"):
            rest = rest[1:].strip()
            bound = "ge"
        elif rest.startswith("<"):
            rest = rest[1:].strip()
            bound = "lt"
        elif consume("only") or consume("exactly") or consume("about") or consume("approximately"):
            pass
        elif rest.startswith("~"):
            rest = rest[1:].strip()
        elif consume("must not"):
            polarity = "negative"
        elif (
            consume("never")
            or consume("without")
            or consume("not")
            or consume("no")
            or consume("kein")
            or consume("nicht")
            or consume("ohne")
        ):
            polarity = "negative"
        if rest == before:
            break
    return polarity, bound


def _resolve_prefix_currency(token: str) -> Optional[Tuple[str, Fraction, str]]:
    trimmed = str(token or "").strip()
    if not trimmed:
        return None
    lower = trimmed.lower()
    if lower == "$":
        return ("currency", Fraction(1), "SYMBOL:$")
    if lower == "€":
        return ("currency", Fraction(1), "SYMBOL:€")
    if lower == "£":
        return ("currency", Fraction(1), "SYMBOL:£")
    spec = _UNIT_FACTORS.get(lower)
    if spec is not None and spec[0] == "currency":
        return spec
    return None


def _resolve_unit(token: str) -> Optional[Tuple[str, Fraction, str]]:
    lower = str(token or "").lower()
    known = _UNIT_FACTORS.get(lower)
    if known is not None:
        return known
    if not re.fullmatch(r"[a-z]{2,20}", lower) or lower in _UNIT_STOPWORDS:
        return None
    singular = lower[:-1] if lower.endswith("s") and len(lower) > 3 else lower
    return ("count", Fraction(1), singular)


def _make_quantity(
    *,
    raw: str,
    start: int,
    end: int,
    spec: Tuple[str, Fraction, str],
    unit_token: str,
    boundary: Fraction,
    second: Optional[Fraction],
    prefix: str,
    has_range: bool,
) -> Dict[str, Any]:
    dimension, factor, label = spec
    polarity, bound = _parse_prefix_semantics(prefix)
    low_value = boundary * factor
    high_value = second * factor if second is not None else None
    if has_range and high_value is not None:
        low, high = (high_value, low_value) if low_value > high_value else (low_value, high_value)
        low_inclusive = True
        high_inclusive = True
    elif bound == "ge":
        low, high, low_inclusive, high_inclusive = low_value, None, True, True
    elif bound == "gt":
        low, high, low_inclusive, high_inclusive = low_value, None, False, True
    elif bound == "le":
        low, high, low_inclusive, high_inclusive = None, low_value, True, True
    elif bound == "lt":
        low, high, low_inclusive, high_inclusive = None, low_value, True, False
    else:
        low, high, low_inclusive, high_inclusive = low_value, low_value, True, True
    return {
        "raw": raw,
        "start": start,
        "end": end,
        "dimension": dimension,
        "unit": unit_token,
        "baseUnit": "count" if dimension == "count" else (
            "second" if dimension == "time" else "byte" if dimension == "data" else
            "percent" if dimension == "percent" else "currency" if dimension == "currency" else
            "meter" if dimension == "length" else "gram" if dimension == "mass" else "count"
        ),
        "unitLabel": label,
        "low": low,
        "high": high,
        "lowInclusive": low_inclusive,
        "highInclusive": high_inclusive,
        "polarity": polarity,
        "value": low_value,
    }


def _parse_declared_quantities(text: str) -> List[Dict[str, Any]]:
    source = str(text or "")
    if not source:
        return []
    out: List[Dict[str, Any]] = []
    between_spans: List[Tuple[int, int]] = []
    for match in _BETWEEN_RE.finditer(source):
        raw = match.group(0)
        start = match.start()
        end = match.end()
        between_spans.append((start, end))
        first = _parse_rational(match.group("num1") or "")
        second = _parse_rational(match.group("num2") or "")
        if first is None or second is None:
            continue
        unit1 = match.group("unit1") or ""
        unit2 = match.group("unit2") or ""
        cprefix1 = _resolve_prefix_currency(match.group("cprefix1") or "")
        cprefix2 = _resolve_prefix_currency(match.group("cprefix2") or "")
        spec1 = _resolve_unit(unit1) if unit1 else _resolve_unit(unit2) if unit2 else cprefix1 or cprefix2
        spec2 = _resolve_unit(unit2) if unit2 else _resolve_unit(unit1) if unit1 else cprefix2 or cprefix1
        if spec1 is None or spec2 is None or spec1[0] != spec2[0]:
            continue
        scaled1 = first * spec1[1]
        scaled2 = second * spec2[1]
        low, high = (scaled2, scaled1) if scaled1 > scaled2 else (scaled1, scaled2)
        polarity, _bound = _parse_prefix_semantics(match.group("prefix") or "")
        unit_token = unit1 or unit2 or (match.group("cprefix1") or match.group("cprefix2") or "").strip()
        out.append({
            "raw": raw,
            "start": start,
            "end": end,
            "dimension": spec1[0],
            "unit": unit_token,
            "baseUnit": _base_unit_for_dimension(spec1[0]),
            "unitLabel": spec1[2],
            "low": low,
            "high": high,
            "lowInclusive": True,
            "highInclusive": True,
            "polarity": polarity,
            "value": scaled1,
        })

    for match in _QUANTITY_RE.finditer(source):
        raw = match.group(0)
        if not raw:
            continue
        start = match.start()
        end = match.end()
        if any(start < span_end and end > span_start for span_start, span_end in between_spans):
            continue
        num1 = match.group("num1") or ""
        num2 = match.group("num2")
        unit_token = match.group("unit2") or match.group("unit1") or ""
        spec = _resolve_unit(unit_token) if unit_token else None
        if spec is None:
            spec = _resolve_prefix_currency(match.group("cprefix") or "")
        if spec is None:
            continue
        first = _parse_rational(num1)
        if first is None:
            continue
        second = _parse_rational(num2) if num2 else None
        if num2 and second is None:
            continue
        has_range = second is not None
        if has_range:
            unit1 = match.group("unit1") or ""
            unit2 = match.group("unit2") or match.group("unit1") or ""
            spec1 = _resolve_unit(unit1) if unit1 else spec
            spec2 = _resolve_unit(unit2) if unit2 else spec
            if spec1 is None or spec2 is None or spec1[0] != spec2[0]:
                continue
            scaled1 = first * spec1[1]
            scaled2 = second * spec2[1]
            low, high = (scaled2, scaled1) if scaled1 > scaled2 else (scaled1, scaled2)
            polarity, _bound = _parse_prefix_semantics(match.group("prefix") or "")
            chosen_unit = unit1 or unit2 or (match.group("cprefix") or "").strip()
            out.append({
                "raw": raw,
                "start": start,
                "end": end,
                "dimension": spec1[0],
                "unit": chosen_unit,
                "baseUnit": _base_unit_for_dimension(spec1[0]),
                "unitLabel": spec1[2],
                "low": low,
                "high": high,
                "lowInclusive": True,
                "highInclusive": True,
                "polarity": polarity,
                "value": scaled1,
            })
            continue
        built = _make_quantity(
            raw=raw,
            start=start,
            end=end,
            spec=spec,
            unit_token=unit_token or (match.group("cprefix") or "").strip(),
            boundary=first,
            second=None,
            prefix=match.group("prefix") or "",
            has_range=False,
        )
        out.append(built)
    out.sort(key=lambda item: int(item["start"]))
    return out


def _base_unit_for_dimension(dimension: str) -> str:
    return {
        "time": "second",
        "data": "byte",
        "percent": "percent",
        "currency": "currency",
        "length": "meter",
        "mass": "gram",
        "count": "count",
    }.get(dimension, "count")


def _normalize_key(value: Any) -> str:
    text = "" if value is None else str(value)
    normalized = unicodedata.normalize("NFKC", text).lower()
    normalized = re.sub(r"[^\w]+|_", " ", normalized, flags=re.UNICODE)
    return " ".join(normalized.split())


def _masked_context_key(text: str, quantities: Sequence[Mapping[str, Any]]) -> str:
    masked = str(text or "")
    for quantity in sorted(quantities, key=lambda item: int(item["start"]), reverse=True):
        masked = masked[: int(quantity["start"])] + " " + masked[int(quantity["end"]):]
    return _normalize_key(masked)


def _quantity_context(text: str, quantities: Sequence[Mapping[str, Any]]) -> str:
    return _masked_context_key(text, quantities)


def _build_quantity_claim(
    text: str,
    *,
    scope_id: Optional[str] = None,
    valid_at: Optional[float] = None,
    invalid_at: Optional[float] = None,
    claim_key: Optional[str] = None,
    subject: Optional[str] = None,
    attribute: Optional[str] = None,
    context_key: Optional[str] = None,
) -> Dict[str, Any]:
    quantities = _parse_declared_quantities(text)
    context_parts: List[str] = []
    if claim_key is not None and str(claim_key).strip():
        context_parts.append(f"k:{_normalize_key(claim_key)}")
    subject_norm = _normalize_key(subject) if subject is not None else None
    attribute_norm = _normalize_key(attribute) if attribute is not None else None
    if subject_norm:
        context_parts.append(f"s:{subject_norm}")
    if attribute_norm:
        context_parts.append(f"a:{attribute_norm}")
    derived_context = _masked_context_key(text, quantities)
    if derived_context:
        context_parts.append(f"c:{derived_context}")
    if context_key is not None and str(context_key).strip():
        final_context = _normalize_key(context_key)
    else:
        final_context = "|".join(context_parts)
    claim: Dict[str, Any] = {
        "text": text,
        "quantities": quantities,
    }
    if subject_norm is not None:
        claim["subject"] = subject_norm
    if attribute_norm is not None:
        claim["attribute"] = attribute_norm
    if scope_id is not None:
        claim["scopeId"] = scope_id
    if final_context:
        claim["contextKey"] = final_context
    if isinstance(valid_at, (int, float)) and not isinstance(valid_at, bool) and math.isfinite(valid_at):
        claim["validAt"] = valid_at
    if isinstance(invalid_at, (int, float)) and not isinstance(invalid_at, bool) and math.isfinite(invalid_at):
        claim["invalidAt"] = invalid_at
    return claim


def _currency_comparable_label(quantity: Mapping[str, Any]) -> str:
    raw = str(quantity.get("raw") or "").lstrip()
    if raw.startswith("$"):
        return "USD"
    if raw.startswith("€"):
        return "EUR"
    if raw.startswith("£"):
        return "GBP"
    return str(quantity.get("unitLabel") or "").upper()


def _same_quantity_dimension(left: Mapping[str, Any], right: Mapping[str, Any]) -> bool:
    if left.get("dimension") != right.get("dimension"):
        return False
    if left.get("dimension") == "currency":
        return _currency_comparable_label(left) == _currency_comparable_label(right)
    if left.get("dimension") == "count":
        return left.get("unitLabel") == right.get("unitLabel")
    return True


def _is_point_quantity(quantity: Mapping[str, Any]) -> bool:
    low = quantity.get("low")
    high = quantity.get("high")
    return (
        low is not None
        and high is not None
        and low == high
        and bool(quantity.get("lowInclusive"))
        and bool(quantity.get("highInclusive"))
    )


def _calendar_year_month_equivalent(left: Mapping[str, Any], right: Mapping[str, Any]) -> bool:
    if left.get("dimension") != "time" or right.get("dimension") != "time":
        return False
    if left.get("polarity") != right.get("polarity"):
        return False
    if not _is_point_quantity(left) or not _is_point_quantity(right):
        return False
    left_unit = str(left.get("unit") or "").lower()
    right_unit = str(right.get("unit") or "").lower()
    is_year = lambda unit: unit in ("year", "years")
    is_month = lambda unit: unit in ("month", "months")
    if not ((is_year(left_unit) and is_month(right_unit)) or (is_month(left_unit) and is_year(right_unit))):
        return False
    year_q = left if is_year(left_unit) else right
    month_q = right if is_year(left_unit) else left
    year_low = year_q.get("low")
    month_low = month_q.get("low")
    if not isinstance(year_low, Fraction) or not isinstance(month_low, Fraction):
        return False
    return (
        year_low.numerator * 12 * month_low.denominator * 2592000
        == month_low.numerator * year_low.denominator * 31536000
    )


def _quantity_interval_intersects(left: Mapping[str, Any], right: Mapping[str, Any]) -> bool:
    left_low = left.get("low")
    right_low = right.get("low")
    if left_low is None:
        chosen_low = right_low
        chosen_low_inclusive = bool(right.get("lowInclusive"))
    elif right_low is None:
        chosen_low = left_low
        chosen_low_inclusive = bool(left.get("lowInclusive"))
    else:
        if left_low > right_low:
            chosen_low = left_low
            chosen_low_inclusive = bool(left.get("lowInclusive"))
        elif left_low < right_low:
            chosen_low = right_low
            chosen_low_inclusive = bool(right.get("lowInclusive"))
        else:
            chosen_low = left_low
            chosen_low_inclusive = bool(left.get("lowInclusive")) and bool(right.get("lowInclusive"))
    left_high = left.get("high")
    right_high = right.get("high")
    if left_high is None:
        chosen_high = right_high
        chosen_high_inclusive = bool(right.get("highInclusive"))
    elif right_high is None:
        chosen_high = left_high
        chosen_high_inclusive = bool(left.get("highInclusive"))
    else:
        if left_high < right_high:
            chosen_high = left_high
            chosen_high_inclusive = bool(left.get("highInclusive"))
        elif left_high > right_high:
            chosen_high = right_high
            chosen_high_inclusive = bool(right.get("highInclusive"))
        else:
            chosen_high = left_high
            chosen_high_inclusive = bool(left.get("highInclusive")) and bool(right.get("highInclusive"))
    if chosen_low is None or chosen_high is None:
        return True
    if chosen_low > chosen_high:
        return False
    if chosen_low == chosen_high:
        return chosen_low_inclusive and chosen_high_inclusive
    return True


def _quantities_equivalent(left: Mapping[str, Any], right: Mapping[str, Any]) -> bool:
    if not _same_quantity_dimension(left, right):
        return False
    if left.get("polarity") != right.get("polarity"):
        return False
    if bool(left.get("lowInclusive")) != bool(right.get("lowInclusive")):
        return False
    if bool(left.get("highInclusive")) != bool(right.get("highInclusive")):
        return False
    left_low = left.get("low")
    right_low = right.get("low")
    left_high = left.get("high")
    right_high = right.get("high")
    if not (left_low is None and right_low is None or (
        left_low is not None and right_low is not None and left_low == right_low
    )):
        return False
    if not (left_high is None and right_high is None or (
        left_high is not None and right_high is not None and left_high == right_high
    )):
        return False
    return True


def _claim_field_defined(claim: Mapping[str, Any], key: str) -> bool:
    return key in claim and claim.get(key) is not None


def _claims_comparable(left: Mapping[str, Any], right: Mapping[str, Any]) -> bool:
    for key in ("scopeId", "subject", "attribute", "contextKey"):
        if _claim_field_defined(left, key) and _claim_field_defined(right, key):
            if left.get(key) != right.get(key):
                return False
    left_start = left.get("validAt")
    left_end = left.get("invalidAt")
    right_start = right.get("validAt")
    right_end = right.get("invalidAt")
    lo = max(
        left_start if isinstance(left_start, (int, float)) and not isinstance(left_start, bool) else float("-inf"),
        right_start if isinstance(right_start, (int, float)) and not isinstance(right_start, bool) else float("-inf"),
    )
    hi = min(
        left_end if isinstance(left_end, (int, float)) and not isinstance(left_end, bool) else float("inf"),
        right_end if isinstance(right_end, (int, float)) and not isinstance(right_end, bool) else float("inf"),
    )
    return lo < hi


def _compare_quantity_claims(left: Mapping[str, Any], right: Mapping[str, Any]) -> str:
    if not left.get("quantities") or not right.get("quantities"):
        return "not_applicable"
    if not _claims_comparable(left, right):
        return "gap"
    comparable = 0
    all_equal = len(left["quantities"]) == 1 and len(right["quantities"]) == 1
    for lq in left["quantities"]:
        for rq in right["quantities"]:
            if not _same_quantity_dimension(lq, rq):
                continue
            comparable += 1
            if lq.get("polarity") != rq.get("polarity"):
                return "contested"
            if _calendar_year_month_equivalent(lq, rq):
                continue
            if not _quantity_interval_intersects(lq, rq):
                return "contested"
            if not _quantities_equivalent(lq, rq):
                all_equal = False
    if comparable == 0:
        return "gap"
    return "equivalent" if all_equal else "compatible"

# ---------------------------------------------------------------------------
# Facet decomposition and slot satisfaction
# ---------------------------------------------------------------------------

DATE_VALUE_RE = re.compile(
    r"\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}|(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?|"
    r"january|february|march|april|may|june|july|august|september|october|november|december|"
    r"tomorrow|today|tonight|next\s+week|this\s+week|q[1-4])\b|(?<![\w-])20\d{2}(?![\w-])",
    re.IGNORECASE,
)
APPROVER_VALUE_RE = re.compile(
    r"\b(?:approved\s+by|approver|approval|approved|authori[sz]ed(?:\s+by)?|authori[sz]er|"
    r"sign(?:ed)?\s+off|signed\s+by|owner|head\s+of|director|manager|lead|chief|officer|"
    r"vp|vice\s+president|chair)\b",
    re.IGNORECASE,
)
AUTHORITY_VALUE_RE = re.compile(
    r"\b(?:standing|authority|trusted|accepted|authoritative|admissible|verified)\b",
    re.IGNORECASE,
)
NUMBER_VALUE_RE = re.compile(
    r"\b(?:\d+(?:[.,]\d+)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b",
    re.IGNORECASE,
)
CURRENCY_VALUE_RE = re.compile(
    r"(?:[$€£¥]|\b(?:usd|eur|gbp|jpy|cny|chf|cad|aud|cost|fee|price|amount)\b)",
    re.IGNORECASE,
)
BOOLEAN_VALUE_RE = re.compile(
    r"\b(?:yes|no|true|false|not|never|always|enabled|disabled|allowed|forbidden|required|optional)\b",
    re.IGNORECASE,
)


def _stem_word(token: str) -> str:
    value = unicodedata.normalize("NFKC", token).lower()
    if len(value) <= 3:
        return value
    if value.endswith("ies") and len(value) > 4:
        return value[:-3] + "y"
    for suffix in ("ing", "ers", "er", "ed", "es", "s", "ion", "ive", "ity", "ness", "ment", "al"):
        if value.endswith(suffix) and len(value) - len(suffix) >= 3:
            return value[: -len(suffix)]
    return value


def _word_tokens(text: str) -> List[str]:
    normalized = unicodedata.normalize("NFKC", str(text or "")).lower()
    words: List[str] = []
    current: List[str] = []
    for char in normalized:
        category = unicodedata.category(char)
        if category.startswith("L") or category.startswith("N"):
            current.append(char)
        else:
            if current:
                words.append("".join(current))
                current = []
    if current:
        words.append("".join(current))
    return words


def _stem_set(text: str) -> set:
    out = set()
    for word in _word_tokens(text):
        if word in STOP_WORDS or len(word) < 2:
            continue
        out.add(_stem_word(word))
    return out


def _classify_clause(clause: str) -> Tuple[str, str]:
    lower = clause.lower()
    if re.search(r"\b(?:when|date|deadline|expires?|effective|scheduled|day|time|until)\b", lower) or DATE_VALUE_RE.search(clause):
        match = re.search(r"\b(?:when|date|deadline|expires?|effective|scheduled|until)\b", lower)
        return "date_time", match.group(0) if match else "when"
    match = re.search(
        r"\b(?:who|whom|approved|approver|approval|authori[sz]ed|authori[sz]er|owner|signed\s+off)\b",
        lower,
    )
    if match:
        return "approver", match.group(0)
    if re.search(r"\b(?:standing|authority|trusted|accepted)\b", lower):
        return "authority", "authority"
    if re.search(r"\b(?:how\s+many|count|total|number)\b", lower):
        return "count", "count"
    if re.search(r"\b(?:how\s+much|cost|fee|price|amount|budget|currency)\b", lower):
        return "currency", "currency"
    if re.search(r"\b(?:is|are|does|can|could|was|were|will|should)\b", lower) and BOOLEAN_VALUE_RE.search(lower):
        return "boolean", "boolean"
    if re.search(r"\b(?:which|who\s+else|name|entity|vendor|partner|organization)\b", lower):
        return "entity", "which"
    match = re.match(r"[a-z]+", lower)
    return "property", match.group(0) if match else ""


def _clause_starts_interrogative_or_cue(clause: str) -> bool:
    trimmed = clause.strip()
    if not trimmed:
        return False
    if re.match(
        r"^(?:when|who|whom|whose|which|what|where|why|how|is|are|was|were|does|do|did|can|could|should|would|will|has|have|had)\b",
        trimmed,
        re.IGNORECASE,
    ):
        return True
    return _classify_clause(trimmed)[0] != "property"


def _extract_shared_subject(first_clause: str) -> str:
    words = [w for w in re.sub(r"[?!.,;:]+$", "", first_clause).split() if w]
    subject: List[str] = []
    for word in words:
        lower = word.lower()
        if not subject and (lower in STOP_WORDS or lower in {"approver", "approved"}):
            continue
        if lower in {"it", "they", "that", "this"}:
            continue
        subject.append(word)
    while len(subject) > 1 and subject[-1].lower() in STOP_WORDS:
        subject.pop()
    return " ".join(subject)


def decompose_question(query: str) -> List[Dict[str, Any]]:
    normalized = unicodedata.normalize("NFKC", str(query or "")).strip()
    if not normalized:
        return []
    raw: List[str] = []
    last = 0
    separator = re.compile(r"(?:\s+and\s+|\s*;\s*|\s*,\s*then\s+|\s+also\s+|\s+plus\s+)", re.IGNORECASE)
    for match in separator.finditer(normalized):
        left = normalized[last:match.start()].strip()
        remainder = normalized[match.end():].strip()
        if not left or not remainder:
            continue
        if not _clause_starts_interrogative_or_cue(remainder):
            continue
        raw.append(left)
        last = match.end()
    raw.append(normalized[last:].strip())
    clauses = [re.sub(r"^[,\s]+|[,\s]+$", "", part) for part in raw if part.strip()]
    if not clauses:
        clauses = [normalized]
    subject = _extract_shared_subject(clauses[0])
    slots: List[Dict[str, Any]] = []
    for index, text in enumerate(clauses):
        kind, cue = _classify_clause(text)
        resolved = re.sub(r"\b(?:it|that|this|they)\b", subject or "subject", text, flags=re.IGNORECASE)
        slots.append(
            {
                "slotId": f"slot-{index}",
                "index": index,
                "kind": kind,
                "cue": cue,
                "text": resolved,
                "subject": subject,
                "required": True,
            }
        )
    return slots


def canonical_facet_label(kind: str) -> str:
    return {
        "date_time": "date_time",
        "approver": "approver",
        "authority": "authority_standing",
        "count": "count_completeness",
    }.get(kind, "requested_property")


def slot_evidence_matches(slot: Mapping[str, Any], span: str, claimed_subject: Optional[str] = None) -> bool:
    text = str(span or "")
    if not text.strip():
        return False
    evidence_stems = _stem_set(text)
    clause_stems = _stem_set(str(slot.get("text") or ""))
    subject_stems = _stem_set(str(slot.get("subject") or ""))
    if not (clause_stems & evidence_stems) and not (subject_stems & evidence_stems):
        return False
    kind = slot.get("kind")
    if kind == "date_time":
        return bool(DATE_VALUE_RE.search(text))
    if kind == "approver":
        return bool(APPROVER_VALUE_RE.search(text))
    if kind == "authority":
        return bool(AUTHORITY_VALUE_RE.search(text))
    if kind == "count":
        return bool(NUMBER_VALUE_RE.search(text))
    if kind == "currency":
        return bool(CURRENCY_VALUE_RE.search(text))
    if kind == "boolean":
        return bool(BOOLEAN_VALUE_RE.search(text))
    if kind == "entity":
        if re.search(r"\b[A-Z][^\W\d_]+(?:\s+[A-Z][^\W\d_]+)+\b", text):
            return True
        return bool(re.search(r"\b(?:entity|vendor|partner|organization|company|project)\b", text, re.IGNORECASE))
    non_subject = {token for token in clause_stems if token not in subject_stems}
    if not non_subject:
        return True
    if non_subject & evidence_stems:
        return True
    return bool(DATE_VALUE_RE.search(text) or NUMBER_VALUE_RE.search(text) or CURRENCY_VALUE_RE.search(text))


def evaluate_facet_obligations(
    slots: Sequence[Mapping[str, Any]],
    evidence: Sequence[Mapping[str, Any]],
    signals: Optional[Mapping[str, Any]] = None,
) -> List[Dict[str, Any]]:
    consumed: set = set()
    obligations: List[Dict[str, Any]] = []
    for slot in slots:
        label = canonical_facet_label(str(slot.get("kind")))
        required = bool(slot.get("required", True))
        obligation = {
            "slotId": slot.get("slotId", f"slot-{len(obligations)}"),
            "label": label,
            "kind": slot.get("kind"),
            "status": "missing" if required else "inapplicable",
            "missingFacet": label if required else None,
            "evidenceIds": [],
            "reason": None,
        }
        if required:
            for span in evidence:
                span_id = str(span.get("id") or "")
                text = str(span.get("text") or "")
                if span_id in consumed:
                    continue
                if slot_evidence_matches(slot, text):
                    consumed.add(span_id)
                    obligation["status"] = "resolved"
                    obligation["missingFacet"] = None
                    obligation["evidenceIds"] = [span_id]
                    break
        obligations.append(obligation)
    if isinstance(signals, Mapping):
        authority_status = signals.get("authorityStatus")
        clarification_question = signals.get("clarificationQuestion")
        if authority_status == "conflicting_authority":
            for obligation in obligations:
                if obligation["status"] == "resolved":
                    obligation["status"] = "conflicted"
                    obligation["reason"] = "conflicting_authority"
        elif clarification_question:
            for obligation in obligations:
                if obligation["status"] == "missing":
                    obligation["status"] = "ambiguous"
                    obligation["reason"] = str(clarification_question)
                    obligation["missingFacet"] = obligation["label"]
    return obligations


def next_follow_up_step(state: Mapping[str, Any]) -> Dict[str, Any]:
    if state.get("aborted") is True:
        return {"step": None, "stop": "cancelled"}
    now_ms = state.get("nowMs")
    deadline_ms = state.get("deadlineMs")
    if (
        not isinstance(now_ms, (int, float))
        or isinstance(now_ms, bool)
        or not math.isfinite(now_ms)
        or not isinstance(deadline_ms, (int, float))
        or isinstance(deadline_ms, bool)
        or not math.isfinite(deadline_ms)
        or now_ms >= deadline_ms
    ):
        return {"step": None, "stop": "deadline"}
    if state.get("expiredAuthority") is True:
        return {"step": None, "stop": "missing_authority"}
    if state.get("conflict") is True:
        return {"step": None, "stop": "contested"}
    if state.get("budgetExhausted") is True:
        return {"step": None, "stop": "budget_exhausted"}

    max_follow_ups = state.get("maxFollowUps")
    if not isinstance(max_follow_ups, (int, float)) or isinstance(max_follow_ups, bool) or not math.isfinite(max_follow_ups):
        ceiling = SESSION_MAX_RECALLS
    else:
        ceiling = max(0, min(SESSION_MAX_RECALLS, int(math.floor(max_follow_ups))))
    follow_ups_used = int(state.get("followUpsUsed") or 0)
    dispatched = [normalize_follow_up_query(q) for q in (state.get("dispatchedQueries") or [])]
    query = str(state.get("query") or "")

    obligations = state.get("obligations")
    if isinstance(obligations, list) and obligations:
        ambiguous = next((o for o in obligations if o.get("status") == "ambiguous"), None)
        if ambiguous is not None:
            if follow_ups_used >= ceiling:
                return {"step": None, "stop": "no_gain"}
            return {
                "step": None,
                "stop": None,
                "clarify": {
                    "question": f"Which {ambiguous.get('label')} do you mean?",
                    "options": [],
                },
            }
        if any(o.get("status") == "conflicted" for o in obligations):
            return {"step": None, "stop": "contested"}
        first_missing = next(
            (
                o
                for o in obligations
                if o.get("status") == "missing" and o.get("status") != "inapplicable"
            ),
            None,
        )
        if first_missing is None:
            return {"step": None, "stop": "covered"}
        if state.get("prevSupportDigest") is not None and state.get("prevSupportDigest") == state.get("currentSupportDigest"):
            return {"step": None, "stop": "repeated_support"}
        fingerprints = state.get("seenProofFingerprints") or []
        if state.get("currentSupportDigest") in fingerprints:
            return {"step": None, "stop": "no_gain"}
        if follow_ups_used >= ceiling:
            return {"step": None, "stop": "no_gain"}
        missing_fact = str(first_missing.get("missingFacet") or first_missing.get("label"))
        base = query.strip()
        parts = [base] if base else []
        lower = base.lower()
        force_append = first_missing.get("kind") == "approver"
        if missing_fact and (force_append or missing_fact.lower() not in lower):
            parts.append(missing_fact)
        for binding in (
            state.get("boundChangeId"),
            state.get("boundEntity"),
            state.get("boundBridge"),
        ):
            value = str(binding or "").strip()
            if not value:
                continue
            if value.lower() in lower or value.lower() in " ".join(parts).lower():
                continue
            parts.append(value)
        planned = " ".join(parts).strip()
        normalized = normalize_follow_up_query(planned)
        if normalized in dispatched:
            return {
                "step": None,
                "stop": "repeated_support"
                if state.get("prevSupportDigest") == state.get("currentSupportDigest")
                else "no_gain",
            }
        return {"step": {"query": planned, "missingFact": missing_fact}, "stop": None}

    missing = [str(item).strip() for item in (state.get("missing") or []) if str(item).strip()]
    if not missing:
        return {"step": None, "stop": "covered"}
    if state.get("prevSupportDigest") is not None and state.get("prevSupportDigest") == state.get("currentSupportDigest"):
        return {"step": None, "stop": "repeated_support"}
    fingerprints = state.get("seenProofFingerprints") or []
    if state.get("currentSupportDigest") in fingerprints:
        return {"step": None, "stop": "no_gain"}
    if follow_ups_used >= ceiling:
        return {"step": None, "stop": "no_gain"}
    missing_fact = missing[0]
    base = query.strip()
    if not base:
        planned = missing_fact
    elif missing_fact.lower() in base.lower():
        planned = base
    else:
        planned = f"{base} {missing_fact}"
    normalized = normalize_follow_up_query(planned)
    if normalized in dispatched:
        return {
            "step": None,
            "stop": "repeated_support"
            if state.get("prevSupportDigest") == state.get("currentSupportDigest")
            else "no_gain",
        }
    return {"step": {"query": planned, "missingFact": missing_fact}, "stop": None}


# ---------------------------------------------------------------------------
# Clock, cancellation and bounded waits
# ---------------------------------------------------------------------------

class AnswerSignal:
    """Small stdlib cancellation token usable from sync or async callers."""

    def __init__(self) -> None:
        self._event = threading.Event()

    def cancel(self) -> None:
        self._event.set()

    def set(self) -> None:
        self._event.set()

    def abort(self) -> None:
        self._event.set()

    def is_set(self) -> bool:
        return self._event.is_set()

    def is_aborted(self) -> bool:
        return self._event.is_set()

    @property
    def aborted(self) -> bool:
        return self._event.is_set()


def _is_aborted(signal: Any) -> bool:
    if signal is None:
        return False
    for name in ("is_aborted", "is_set"):
        method = getattr(signal, name, None)
        if callable(method):
            try:
                if bool(method()):
                    return True
            except Exception:
                pass
    for name in ("aborted", "cancelled", "is_aborted"):
        value = getattr(signal, name, None)
        if callable(value):
            try:
                if bool(value()):
                    return True
            except Exception:
                pass
        elif isinstance(value, bool) and value:
            return True
    return False


class _SessionClock:
    def __init__(self, deadline_ms: Any = None, signal: Any = None, now: Optional[Callable[[], float]] = None):
        self.now_fn = now if callable(now) else (lambda: time.time() * 1000.0)
        self.signal = signal
        has_deadline = (
            isinstance(deadline_ms, (int, float))
            and not isinstance(deadline_ms, bool)
            and math.isfinite(deadline_ms)
        )
        self.duration: Optional[int] = max(0, int(math.floor(deadline_ms))) if has_deadline else None
        if self.duration is not None:
            self.deadline_at = float(self.now_fn()) + self.duration
            self.real_deadline_at = time.monotonic() * 1000.0 + self.duration
        else:
            self.deadline_at = float(2**53 - 1)
            self.real_deadline_at = None

    def now(self) -> float:
        return float(self.now_fn())

    def expiry(self) -> Optional[str]:
        if _is_aborted(self.signal):
            return "cancelled"
        if self.duration is not None and self.real_deadline_at is not None:
            if self.now() >= self.deadline_at or time.monotonic() * 1000.0 >= self.real_deadline_at:
                return "deadline"
        return None

    def remaining(self) -> Optional[int]:
        if self.duration is None or self.real_deadline_at is None:
            return None
        return int(max(0, min(self.deadline_at - self.now(), self.real_deadline_at - time.monotonic() * 1000.0)))

    def wait_sync(self, factory: Callable[[], Any]) -> Tuple[str, Any]:
        expired = self.expiry()
        if expired is not None:
            return ("expired", expired)
        if self.duration is None and self.signal is None:
            try:
                return ("value", factory())
            except Exception as error:  # pragma: no cover - defensive
                return ("error", error)
        box: Dict[str, Any] = {}
        done = threading.Event()

        def worker() -> None:
            try:
                box["value"] = factory()
            except Exception as error:  # pragma: no cover - defensive
                box["error"] = error
            finally:
                done.set()

        thread = threading.Thread(target=worker, daemon=True)
        thread.start()
        while not done.wait(0.004):
            reason = self.expiry()
            if reason is not None:
                return ("expired", reason)
        if "error" in box:
            return ("error", box["error"])
        reason = self.expiry()
        if reason is not None:
            return ("expired", reason)
        return ("value", box.get("value"))

    async def wait_async(self, factory: Callable[[], Any]) -> Tuple[str, Any]:
        expired = self.expiry()
        if expired is not None:
            return ("expired", expired)
        try:
            produced = factory()
        except Exception as error:  # pragma: no cover - defensive
            return ("error", error)
        if not inspect.isawaitable(produced):
            reason = self.expiry()
            if reason is not None:
                return ("expired", reason)
            return ("value", produced)
        task = asyncio.ensure_future(produced)
        while True:
            reason = self.expiry()
            if reason is not None:
                task.cancel()
                try:
                    await task
                except BaseException:
                    pass
                return ("expired", reason)
            remaining = self.remaining()
            timeout = 0.01 if remaining is None else max(0.0, min(remaining / 1000.0, 0.01))
            done, _pending = await asyncio.wait({task}, timeout=timeout)
            if task in done:
                try:
                    return ("value", task.result())
                except Exception as error:
                    return ("error", error)


# ---------------------------------------------------------------------------
# Grounding / composition verification
# ---------------------------------------------------------------------------

_ALLOWLIST = {
    "the", "a", "an", "and", "or", "of", "in", "on", "at", "for", "to", "from",
    "by", "with", "is", "are", "was", "were", "be", "been", "being", "it", "its",
    "this", "that", "these", "those", "has", "have", "had", "do", "does", "did",
    "as", "per", "about", "there", "here", "all", "only", "exactly", "just",
    "total", "also", "source", "sources", "evidence", "document", "documents",
    "policy", "policies", "rule", "rules", "states", "state", "says", "say",
    "reports", "report", "according", "laut", "quelle", "regel", "gilt",
    "applies", "apply", "effective", "date", "time", "value", "values", "status",
    "fact", "facts", "record", "records", "note", "notes", "summary", "answer",
    "claim", "claims", "result", "known", "may", "might", "can", "could", "will",
    "would", "should", "must", "than", "then", "not", "no", "never", "without",
    "none", "nor", "true", "false", "yes", "any", "some", "each", "every",
}
_DENY_WORDS = {
    "not", "no", "never", "without", "none", "nor", "denied", "deny", "disallowed",
    "forbidden", "revoked", "invalid", "rejected", "false", "disabled", "closed",
    "except", "unless", "prohibited", "unapproved", "nicht", "kein", "keine",
    "ohne", "verboten",
}
_AFFIRM_WORDS = {
    "approved", "allowed", "permitted", "valid", "true", "enabled", "accepted",
    "authorized", "required", "must", "yes", "gultig", "erlaubt",
}


def _support_string(value: Any) -> str:
    return value if isinstance(value, str) and value.strip() else ""


def verify_answer_grounding(answer: Any, parent_contents: Mapping[str, Any]) -> Dict[str, Any]:
    if not isinstance(answer, Mapping):
        return {"ok": False, "errors": ["answer must be an object"]}
    if not isinstance(parent_contents, Mapping):
        return {"ok": False, "errors": ["parentContents must be a map"]}
    errors: List[str] = []
    verified_refs: set = set()
    seen_refs: set = set()
    sources = answer.get("sources")
    if not isinstance(sources, list):
        return {"ok": False, "errors": ["answer sources must be an array"]}
    if "schema" in answer and answer.get("schema") != ANSWER_SCHEMA:
        errors.append("answer schema must be cortex/answer@1")
    if "instruction" in answer and answer.get("instruction") is not False:
        errors.append("instruction must be false")
    for index, source in enumerate(sources):
        if not isinstance(source, Mapping):
            errors.append(f"source {index}: missing source record")
            continue
        before = len(errors)
        ref = str(source.get("ref")) if isinstance(source.get("ref"), str) and source.get("ref") else f"#{index}"
        label = f"source {ref}"
        if not _support_string(source.get("ref")):
            errors.append(f"{label}: invalid ref")
        elif source.get("ref") in seen_refs:
            errors.append(f"{label}: duplicate ref")
        else:
            seen_refs.add(source.get("ref"))
        if not _support_string(source.get("scopeId")):
            errors.append(f"{label}: invalid scopeId")
        if not _support_string(source.get("revision")):
            errors.append(f"{label}: invalid revision")
        if not _support_string(source.get("evidenceId")):
            errors.append(f"{label}: invalid evidenceId")
        quote = source.get("quote")
        if not isinstance(quote, str) or not quote.strip():
            errors.append(f"{label}: invalid quote")
        locator = source.get("locator")
        locator_valid = True
        start = None
        end = None
        if not isinstance(locator, Mapping) or locator.get("unit") != "utf8_byte":
            errors.append(f"{label}: locator unit must be utf8_byte")
            locator_valid = False
        else:
            start = locator.get("start")
            end = locator.get("end")
            if (
                isinstance(start, bool)
                or isinstance(end, bool)
                or not isinstance(start, int)
                or not isinstance(end, int)
                or start < 0
                or end <= start
            ):
                errors.append(f"{label}: invalid locator offsets")
                locator_valid = False
        if _support_string(source.get("scopeId")) and _support_string(source.get("evidenceId")):
            scoped_key = f"{source.get('scopeId')}::{source.get('evidenceId')}"
            revision_key = f"{scoped_key}::{source.get('revision')}"
            parent = parent_contents.get(revision_key)
            if parent is None:
                parent = parent_contents.get(scoped_key)
            if parent is None:
                errors.append(f"{label}: missing parent content for {scoped_key}")
            elif not isinstance(parent, Mapping):
                errors.append(f"{label}: invalid parent content for {scoped_key}")
            else:
                if parent.get("scopeId") != source.get("scopeId"):
                    errors.append(f"{label}: parent scope mismatch (wrong parent)")
                if parent.get("revision") != source.get("revision"):
                    errors.append(
                        f"{label}: stale revision (expected {source.get('revision')}, parent has {parent.get('revision')})"
                    )
                if parent.get("evidenceId") is not None and parent.get("evidenceId") != source.get("evidenceId"):
                    errors.append(f"{label}: parent evidenceId mismatch (wrong parent)")
                parent_text = parent.get("content")
                if not isinstance(parent_text, str):
                    errors.append(f"{label}: parent content must be a string")
                else:
                    source_hash = source.get("contentHash") if isinstance(source.get("contentHash"), str) else None
                    parent_hash = parent.get("contentHash") if isinstance(parent.get("contentHash"), str) else None
                    revision_text = str(source.get("revision") or "")
                    digest_pattern = re.compile(r"^[0-9a-fA-F]{64}$")
                    if source_hash and parent_hash and source_hash != parent_hash:
                        errors.append(f"{label}: contentHash mismatch (wrong parent)")
                    effective_hash = source_hash or parent_hash
                    if effective_hash and digest_pattern.match(effective_hash):
                        if _sha256_hex(parent_text).lower() != effective_hash.lower():
                            errors.append(f"{label}: contentHash mismatch (parent digest does not match content)")
                    if digest_pattern.match(revision_text) and (
                        source_hash or digest_pattern.match(str(parent.get("revision") or ""))
                    ):
                        if _sha256_hex(parent_text).lower() != revision_text.lower():
                            errors.append(f"{label}: stale revision (parent digest does not match revision)")
                    if locator_valid and isinstance(quote, str) and quote:
                        verification = _verify_utf8_byte_span(parent_text, start, end, quote)
                        if not verification.get("ok"):
                            reason = verification.get("reason")
                            if reason == "out_of_range":
                                errors.append(f"{label}: locator out of range [{start}, {end}) for {_utf8_byte_len(parent_text)} bytes")
                            elif reason in {"split_code_point", "invalid_utf8"}:
                                errors.append(f"{label}: locator splits an invalid UTF-8 sequence (split code point)")
                            elif reason == "invalid_offsets":
                                errors.append(f"{label}: invalid locator offsets")
                            elif reason == "invalid_unit":
                                errors.append(f"{label}: locator unit must be utf8_byte")
                            else:
                                errors.append(f"{label}: quote does not match parent bytes at locator")
        if _support_string(source.get("ref")) and len(errors) == before:
            verified_refs.add(source.get("ref"))

    def check_claims(claims: Any, kind: str) -> None:
        if claims is None:
            return
        if not isinstance(claims, list):
            errors.append(f"{kind}s must be an array")
            return
        for index, claim in enumerate(claims):
            label = f"{kind} {index}"
            if not isinstance(claim, Mapping):
                errors.append(f"{label}: missing claim")
                continue
            if not _support_string(claim.get("text")):
                errors.append(f"{label}: invalid text")
            support = claim.get("support")
            if not isinstance(support, list) or not support:
                errors.append(f"{label}: no support refs")
                continue
            for ref in support:
                if not isinstance(ref, str) or not ref.strip() or ref not in verified_refs:
                    errors.append(f"{label}: support ref {ref} is not verified")

    if "claims" in answer and not isinstance(answer.get("claims"), list):
        errors.append("claims must be an array")
    elif answer.get("claims") is not None:
        check_claims(answer.get("claims"), "claim")
    if "alternatives" in answer and answer.get("alternatives") is not None:
        check_claims(answer.get("alternatives"), "alternative")
    return {"ok": len(errors) == 0, "errors": errors}


def _composition_numbers(text: str) -> List[Fraction]:
    out: List[Fraction] = []
    for match in re.finditer(r"(?<![\w])(?:\d{1,3}(?:,\d{3})+|\d+(?:[.,]\d+)?)(?![\w])", str(text or "")):
        value = _parse_rational(match.group(0))
        if value is not None:
            out.append(value)
    return out


def _has_exact_total(text: str) -> bool:
    count = r"(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)"
    patterns = [
        rf"\bexactly\s+{count}\b",
        rf"\btotal\s*(?:is|of|:|=)?\s*{count}\b|\b{count}\s+(?:in\s+)?total\b",
        rf"\bonly\s+{count}\b|\bthere\s+(?:is|are)\s+(?:exactly\s+)?{count}\b",
        rf"\b(?:all|count\s+of)\s+{count}\b",
    ]
    return any(re.search(pattern, str(text or ""), re.IGNORECASE) for pattern in patterns)


def verify_composition_grounding(
    answer: Mapping[str, Any],
    parent_contents: Mapping[str, Any],
    *,
    register_closed: bool,
    base_missing: Sequence[str],
) -> Dict[str, Any]:
    errors: List[str] = []
    if answer.get("outcome") == "supported" and answer.get("missing"):
        errors.append("supported_missing_not_empty")
    sources_by_ref = {
        str(source.get("ref")): source
        for source in (answer.get("sources") or [])
        if isinstance(source, Mapping) and _support_string(source.get("ref"))
    }

    def resolve_source(ref: str) -> Optional[Mapping[str, Any]]:
        source = sources_by_ref.get(ref)
        if source is None:
            return None
        scope_id = source.get("scopeId")
        evidence_id = source.get("evidenceId")
        revision = source.get("revision")
        quote = source.get("quote")
        if not (_support_string(scope_id) and _support_string(evidence_id) and _support_string(revision) and isinstance(quote, str)):
            return None
        scoped = f"{scope_id}::{evidence_id}"
        parent = parent_contents.get(f"{scoped}::{revision}") or parent_contents.get(scoped)
        if not isinstance(parent, Mapping) or not isinstance(parent.get("content"), str):
            return None
        locator = source.get("locator") or {}
        verification = _verify_utf8_byte_span(parent["content"], locator.get("start"), locator.get("end"), quote)
        if not verification.get("ok"):
            return None
        return source

    def check_claim(claim: Mapping[str, Any], kind: str, index: int) -> None:
        prefix = f"{kind}_{index}"
        text = str(claim.get("text") or "")
        if not text.strip():
            errors.append(f"{prefix}_empty_text")
            return
        support = claim.get("support") if isinstance(claim.get("support"), list) else []
        if not support:
            errors.append(f"{prefix}_no_support")
            return
        cited_texts: List[str] = []
        cited_sources: List[Mapping[str, Any]] = []
        for ref in support:
            source = resolve_source(str(ref)) if isinstance(ref, str) else None
            if source is None:
                errors.append(f"{prefix}_unsupported_ref")
                continue
            cited_sources.append(source)
            cited_texts.append(str(source.get("quote") or ""))
        if not cited_texts:
            return
        cited = "\n".join(cited_texts)
        cited_tokens = _word_tokens(cited)
        cited_stems = {_stem_word(token) for token in cited_tokens}
        source_numbers = _composition_numbers(cited)
        for claim_number in _composition_numbers(text):
            if claim_number not in source_numbers:
                errors.append(f"{prefix}_unsupported_number")
                break
        claim_quantities = _parse_declared_quantities(text)
        source_quantities = _parse_declared_quantities(cited)
        for cq in claim_quantities:
            matched = any(
                _same_quantity_dimension(cq, sq)
                and _quantities_equivalent(cq, sq)
                for sq in source_quantities
            )
            if not matched:
                errors.append(f"{prefix}_unsupported_unit")
                break
        claim_tokens = _word_tokens(text)
        if any(token in _DENY_WORDS for token in claim_tokens) and not any(
            token in _DENY_WORDS for token in cited_tokens
        ):
            errors.append(f"{prefix}_polarity_flip")
        if _has_exact_total(text):
            unclosed = any(
                re.search(
                    r"\bnot\s+all\b[^.]*\bknown\b|\bincomplete\b|\bnot\s+exhaustive\b|\bpartial\s+list\b|\bregister\s+is\s+open\b",
                    cited_text,
                    re.IGNORECASE,
                )
                for cited_text in cited_texts
            )
            if not register_closed or unclosed or base_missing:
                errors.append(f"{prefix}_exact_total_without_closed_register")
        for match in re.finditer(r'"([^"\n]{2,})"|\u201c([^\u201d\n]{2,})\u201d|\u00ab([^\u00bb\n]{2,})\u00bb', text):
            quoted = next((group for group in match.groups() if group), "")
            if quoted and re.sub(r"\s+", " ", quoted).strip().lower() not in re.sub(r"\s+", " ", cited).strip().lower():
                errors.append(f"{prefix}_unverified_quote")
                break
        for token in claim_tokens:
            if token.isdigit() or token in _ALLOWLIST:
                continue
            if token in _DENY_WORDS or token in _AFFIRM_WORDS:
                continue
            stem = _stem_word(token)
            if stem in _ALLOWLIST or stem in _DENY_WORDS or stem in _AFFIRM_WORDS:
                continue
            if stem not in cited_stems:
                errors.append(f"{prefix}_ungrounded_term:{token}")
                break
        normalized_claim = re.sub(r"\s+", " ", text).strip().lower()
        for missing_entry in base_missing or []:
            normalized_missing = re.sub(r"\s+", " ", str(missing_entry or "")).strip().lower()
            if normalized_missing and normalized_missing in normalized_claim:
                errors.append(f"{prefix}_restates_missing")
                break

    for index, claim in enumerate(answer.get("claims") or []):
        if isinstance(claim, Mapping):
            check_claim(claim, "claim", index)
    for index, claim in enumerate(answer.get("alternatives") or []):
        if isinstance(claim, Mapping):
            check_claim(claim, "alternative", index)
    return {"ok": len(errors) == 0, "errors": errors}


# ---------------------------------------------------------------------------
# Session state + sync/async engines
# ---------------------------------------------------------------------------

class _SessionState:
    def __init__(
        self,
        query: str,
        recall: Callable[..., Any],
        *,
        max_tokens: Optional[Any] = None,
        deadline_ms: Optional[Any] = None,
        signal: Any = None,
        reader: Optional[Callable[..., Any]] = None,
        now: Optional[Callable[[], float]] = None,
        facet_signals: Optional[Mapping[str, Any]] = None,
    ) -> None:
        self.clock = _SessionClock(deadline_ms=deadline_ms, signal=signal, now=now)
        if (
            isinstance(max_tokens, (int, float))
            and not isinstance(max_tokens, bool)
            and math.isfinite(max_tokens)
        ):
            self.max_tokens = max(0, int(math.floor(max_tokens)))
        else:
            self.max_tokens = DEFAULT_MAX_TOKENS
        self.input_query = str(query or "")
        self.query = self.input_query.strip()
        self.tokens = _query_tokens(self.input_query)
        self.recall_fn = recall
        self.reader = reader
        self.signal = signal
        self.facet_signals = facet_signals if isinstance(facet_signals, Mapping) else None
        self.sources: List[Dict[str, Any]] = []
        self.claims: List[Dict[str, Any]] = []
        self.parent_contents: Dict[str, Dict[str, Any]] = {}
        self.seen: set = set()
        self.recall_calls = 0
        self.composition_calls = 0
        self.used_tokens = 0
        self.contested = False
        self.contested_sides: List[Dict[str, Any]] = []
        self.missing: List[str] = []
        self.stop: Optional[str] = None
        self.outcome = "unknown"
        self.alternatives: Optional[List[Dict[str, Any]]] = None
        self.clarification: Optional[str] = None
        self.clarify_question: Optional[str] = None
        self.target_scope: Optional[str] = None
        self.bound_entity = ""
        self.bound_change_id = ""
        self.bound_bridge = ""
        self.expired_authority = False
        self.dispatched_queries: List[str] = [normalize_follow_up_query(self.query)]
        self.proof_fingerprints: List[str] = []
        self.last_proof_fingerprint: Optional[str] = None
        self.previous_digest: Optional[str] = None
        self.last_digest: Optional[str] = None
        self.quantity_side_by_ref: Dict[str, Dict[str, Any]] = {}
        self.source_meta_by_ref: Dict[str, Dict[str, Any]] = {}
        self.emitted_source_refs: Dict[Tuple[Any, ...], Dict[str, Any]] = {}
        self.slots = decompose_question(query)
        self.compound_facet_path = len(self.slots) > 1 or self.facet_signals is not None
        self.approver_single_slot = len(self.slots) == 1 and self.slots[0].get("kind") == "approver"
        self.facet_planner_path = self.compound_facet_path or self.approver_single_slot
        self.obligations: List[Dict[str, Any]] = []

    def packet(self, final_stop: str) -> Dict[str, Any]:
        answer: Dict[str, Any] = {
            "schema": ANSWER_SCHEMA,
            "instruction": False,
            "outcome": self.outcome,
            "stop": final_stop,
            "claims": [_clone_claim(claim) for claim in self.claims],
            "sources": [_clone_source(source) for source in self.sources],
            "missing": list(self.missing),
            "calls": {"recall": self.recall_calls, "composition": self.composition_calls},
        }
        if self.alternatives is not None:
            answer["alternatives"] = [_clone_claim(claim) for claim in self.alternatives]
        if self.clarification is not None:
            answer["clarification"] = self.clarification
        return answer

    def stopped(self, final_stop: str) -> Dict[str, Any]:
        self.outcome = "unknown"
        self.missing = list(self.tokens) if self.tokens else ([self.query] if self.query else [])
        self.claims.clear()
        self.sources.clear()
        self.parent_contents.clear()
        self.alternatives = None
        self.clarification = None
        self.contested = False
        self.contested_sides.clear()
        return self.packet(final_stop)

    # -- ingest -------------------------------------------------------------
    def ingest(self, response: Any) -> None:
        if not isinstance(response, Mapping) or not isinstance(response.get("items"), list):
            return
        raw_items_all = [item for item in response.get("items") or [] if isinstance(item, Mapping)]
        if self.target_scope is None:
            stats = response.get("stats") if isinstance(response.get("stats"), Mapping) else None
            stats_scope = stats.get("scopeId") if stats and isinstance(stats.get("scopeId"), str) else ""
            scopes_queried = [
                entry for entry in (response.get("scopesQueried") or []) if isinstance(entry, str) and entry.strip()
            ] if isinstance(response.get("scopesQueried"), list) else []
            item_scopes = {
                item.get("scopeId").strip()
                for item in raw_items_all
                if isinstance(item.get("scopeId"), str) and item.get("scopeId").strip()
            }
            first_item_scope = (
                raw_items_all[0].get("scopeId").strip()
                if raw_items_all and isinstance(raw_items_all[0].get("scopeId"), str)
                else ""
            )
            if stats_scope.strip() and stats_scope.strip() != "*" and (not item_scopes or stats_scope.strip() in item_scopes):
                self.target_scope = stats_scope.strip()
            elif len(scopes_queried) == 1 and (not item_scopes or scopes_queried[0].strip() in item_scopes):
                self.target_scope = scopes_queried[0].strip()
            elif first_item_scope:
                self.target_scope = first_item_scope
            elif stats_scope.strip() and stats_scope.strip() != "*":
                self.target_scope = stats_scope.strip()
        if self.target_scope is not None:
            raw_items = [
                item
                for item in raw_items_all
                if not isinstance(item.get("scopeId"), str)
                or not item.get("scopeId").strip()
                or item["scopeId"].strip() == self.target_scope
            ]
        else:
            raw_items = raw_items_all
        for raw in raw_items_all:
            if not self.bound_entity:
                for key in ("entityId", "entity_id", "entity", "subject"):
                    value = raw.get(key)
                    if isinstance(value, str) and value.strip():
                        self.bound_entity = value.strip()
                        break
            if not self.bound_change_id:
                for key in ("changeId", "change_id", "txnId", "txn_id"):
                    value = raw.get(key)
                    if isinstance(value, str) and value.strip():
                        self.bound_change_id = value.strip()
                        break
                if not self.bound_change_id:
                    haystack = " ".join(
                        [
                            raw.get("content") if isinstance(raw.get("content"), str) else "",
                            raw.get("sourceUri") if isinstance(raw.get("sourceUri"), str) else "",
                        ]
                    )
                    match = re.search(r"\b[A-Z]{2,}[-\s]?\d{2,}\b", haystack)
                    if match:
                        self.bound_change_id = re.sub(r"\s+", "-", match.group(0))
            if not self.bound_bridge:
                for key in ("bridge", "bridgeId", "bridge_id", "relation", "predicate"):
                    value = raw.get(key)
                    if isinstance(value, str) and value.strip():
                        self.bound_bridge = value.strip()
                        break
            if raw.get("authorityExpired") is True:
                self.expired_authority = True

        evidence_parents: Dict[str, Dict[str, Any]] = {}
        for raw in raw_items_all:
            role = raw.get("type") if raw.get("type") is not None else raw.get("kind")
            if role != "evidence":
                continue
            scope_id = raw.get("scopeId") if isinstance(raw.get("scopeId"), str) else ""
            raw_id = raw.get("id") if isinstance(raw.get("id"), str) else ""
            if not scope_id or not raw_id:
                continue
            citations = [c for c in (raw.get("citations") or []) if isinstance(c, Mapping)] if isinstance(raw.get("citations"), list) else []
            candidate: Optional[str] = None
            if isinstance(raw.get("sourceContent"), str):
                candidate = raw["sourceContent"]
            elif isinstance(raw.get("parentContent"), str):
                candidate = raw["parentContent"]
            elif not citations:
                if isinstance(raw.get("content"), str):
                    candidate = raw["content"]
            else:
                citation_quote = ""
                for citation in citations:
                    quote = citation.get("quote")
                    if isinstance(quote, str) and quote.strip():
                        citation_quote = quote
                        break
                if (
                    isinstance(raw.get("content"), str)
                    and citation_quote
                    and _find_utf8_byte_spans(raw["content"], citation_quote)
                ):
                    candidate = raw["content"]
            if candidate is None or not candidate.strip():
                continue
            key = f"{scope_id}::{raw_id}"
            existing = evidence_parents.get(key)
            if existing is None or (len(candidate) > len(existing["content"]) and existing["content"] in candidate):
                revision = self._revision_for_item(raw, raw_id, raw_id)
                evidence_parents[key] = {
                    "scopeId": scope_id,
                    "evidenceId": raw_id,
                    "revision": revision,
                    "content": candidate,
                }

        def register_parent(scope_id: str, evidence_id: str, revision: str, content: str, content_hash: Optional[str]) -> Dict[str, Any]:
            parent: Dict[str, Any] = {
                "scopeId": scope_id,
                "revision": revision,
                "content": content,
                "evidenceId": evidence_id,
            }
            if content_hash is not None:
                parent["contentHash"] = content_hash
            self.parent_contents[f"{scope_id}::{evidence_id}"] = parent
            self.parent_contents[f"{scope_id}::{evidence_id}::{revision}"] = parent
            return parent

        def add_verified_source(
            *,
            scope_id: str,
            evidence_id: str,
            revision: str,
            content_hash: Optional[str],
            parent_text: str,
            quote: str,
            start: int,
            end: int,
            raw: Mapping[str, Any],
        ) -> Optional[Tuple[Dict[str, Any], str]]:
            claim_text = _extract_sentence(quote, self.tokens)
            cost = _estimate_tokens(quote) + _estimate_tokens(claim_text)
            if self.used_tokens + cost > self.max_tokens:
                return None
            tuple_key = (scope_id, evidence_id, revision, quote, str(start), str(end))
            existing = self.emitted_source_refs.get(tuple_key)
            if existing is not None:
                return existing, claim_text
            self.used_tokens += cost
            ref = f"s{len(self.sources) + 1}"
            digest = _effective_content_hash(parent_text, [content_hash])
            source: Dict[str, Any] = {
                "ref": ref,
                "scopeId": scope_id,
                "evidenceId": evidence_id,
                "revision": revision,
                "quote": quote,
                "locator": {"unit": "utf8_byte", "start": int(start), "end": int(end)},
            }
            if digest is not None:
                source["contentHash"] = digest
            valid_at = raw.get("validAt")
            if isinstance(valid_at, (int, float)) and not isinstance(valid_at, bool) and math.isfinite(valid_at):
                source["validAt"] = valid_at
            recorded_at = raw.get("recordedAt")
            if isinstance(recorded_at, (int, float)) and not isinstance(recorded_at, bool) and math.isfinite(recorded_at):
                source["recordedAt"] = recorded_at
            self.sources.append(source)
            self.emitted_source_refs[tuple_key] = source
            register_parent(scope_id, evidence_id, revision, parent_text, digest)
            meta: Dict[str, Any] = {"scopeId": scope_id, "quote": quote}
            if isinstance(valid_at, (int, float)) and not isinstance(valid_at, bool) and math.isfinite(valid_at):
                meta["validAt"] = valid_at
            invalid_at = raw.get("invalidAt")
            if not (isinstance(invalid_at, (int, float)) and not isinstance(invalid_at, bool) and math.isfinite(invalid_at)):
                invalid_at = raw.get("validUntil")
            if isinstance(invalid_at, (int, float)) and not isinstance(invalid_at, bool) and math.isfinite(invalid_at):
                meta["invalidAt"] = invalid_at
            if isinstance(raw.get("claimKey"), str) and raw["claimKey"].strip():
                meta["claimKey"] = raw["claimKey"].strip()
            self.source_meta_by_ref[ref] = meta
            return source, claim_text

        def add_claim_for_entries(entries: List[Dict[str, Any]], contested_item: bool) -> None:
            if not entries:
                return
            if contested_item:
                for entry in entries:
                    claim = {"text": entry["claimText"], "support": [entry["source"]["ref"]]}
                    self.claims.append(claim)
                    self.contested_sides.append({"claim": claim, "source": entry["source"], "quote": entry["quote"]})
                return
            claim = {
                "text": entries[0]["claimText"],
                "support": [entry["source"]["ref"] for entry in entries],
            }
            self.claims.append(claim)

        for raw in raw_items:
            content = raw.get("content") if isinstance(raw.get("content"), str) else ""
            if not content.strip():
                continue
            raw_alternatives = raw.get("contestedAlternatives")
            item_contested = raw.get("standing") == "contested" or (
                isinstance(raw_alternatives, list) and len(raw_alternatives) > 0
            )
            if item_contested:
                self.contested = True
            scope_id = raw.get("scopeId") if isinstance(raw.get("scopeId"), str) else ""
            raw_id = raw.get("id") if isinstance(raw.get("id"), str) else ""
            if not scope_id or not raw_id:
                continue
            role_value = raw.get("type") if raw.get("type") is not None else raw.get("kind")
            if role_value in ("belief", "evidence"):
                raw_type = role_value
            elif role_value in ("document", "note"):
                raw_type = "evidence"
            else:
                raw_type = role_value
            raw_locator = raw.get("locator") if isinstance(raw.get("locator"), Mapping) else None
            raw_hash = _non_empty(raw.get("contentHash")) or _non_empty(raw.get("content_hash")) or None
            raw_revision = self._revision_for_item(raw, raw_id, raw_id)
            citations = [c for c in (raw.get("citations") or []) if isinstance(c, Mapping)] if isinstance(raw.get("citations"), list) else []
            item_key = "\x00".join(
                [
                    scope_id,
                    raw_id,
                    raw_revision,
                    content,
                    "|".join(
                        f"{citation.get('evidenceId', '')}:{citation.get('quote', '')}" for citation in citations
                    ),
                ]
            )
            if item_key in self.seen:
                continue
            self.seen.add(item_key)

            if raw_type == "belief" and not citations:
                if not item_contested and raw_locator is not None:
                    continue
                spans = _find_utf8_byte_spans(content, content)
                start, end = spans[0] if spans else (0, _utf8_byte_len(content))
                parent = register_parent(scope_id, raw_id, raw_revision, content, None)
                added = add_verified_source(
                    scope_id=scope_id,
                    evidence_id=raw_id,
                    revision=raw_revision,
                    content_hash=raw_hash,
                    parent_text=parent["content"],
                    quote=content,
                    start=start,
                    end=end,
                    raw=raw,
                )
                if added is not None:
                    add_claim_for_entries(
                        [{"source": added[0], "claimText": added[1], "quote": content}], True
                    )
            elif not citations:
                if raw_type != "evidence":
                    continue
                parent_record = evidence_parents.get(f"{scope_id}::{raw_id}")
                parent_text = parent_record["content"] if parent_record else content
                revision = parent_record["revision"] if parent_record else raw_revision
                spans = _find_utf8_byte_spans(parent_text, content)
                chosen = None
                if len(spans) == 1:
                    chosen = spans[0]
                elif len(spans) > 1 and content == parent_text:
                    chosen = next((span for span in spans if span[0] == 0), None)
                elif spans and parent_text == content:
                    chosen = spans[0]
                if chosen is None:
                    continue
                added = add_verified_source(
                    scope_id=scope_id,
                    evidence_id=raw_id,
                    revision=revision,
                    content_hash=raw_hash,
                    parent_text=parent_text,
                    quote=content,
                    start=chosen[0],
                    end=chosen[1],
                    raw=raw,
                )
                if added is not None:
                    add_claim_for_entries(
                        [{"source": added[0], "claimText": added[1], "quote": content}], item_contested
                    )
            else:
                entries: List[Dict[str, Any]] = []
                for citation in citations:
                    ev_id = _non_empty(citation.get("evidenceId")) or _non_empty(citation.get("evidence_id"))
                    if not ev_id:
                        continue
                    if raw_type == "evidence" and ev_id != raw_id:
                        continue
                    cite_scope = _non_empty(citation.get("scopeId")) or _non_empty(citation.get("scope_id")) or scope_id
                    if not cite_scope:
                        continue
                    quote = _non_empty(citation.get("quote"))
                    if not quote:
                        continue
                    quote_status = citation.get("quoteStatus") if citation.get("quoteStatus") is not None else citation.get("quote_status")
                    if quote_status is not None and quote_status != "verified":
                        continue
                    if citation.get("verified") is False:
                        continue
                    verified_at = citation.get("verifiedAt") if citation.get("verifiedAt") is not None else citation.get("verified_at")
                    if verified_at is not None and not (isinstance(verified_at, str) and verified_at.strip()):
                        continue
                    cit_locator = citation.get("locator") if isinstance(citation.get("locator"), Mapping) else None
                    cite_hash = (
                        _non_empty(citation.get("contentHash"))
                        or _non_empty(citation.get("content_hash"))
                        or (_non_empty(cit_locator.get("contentHash")) if cit_locator else "")
                        or (_non_empty(raw_locator.get("contentHash")) if raw_locator else "")
                        or None
                    )
                    if _non_empty(citation.get("contentHash")) and _non_empty(raw.get("contentHash")) and citation.get("contentHash") != raw.get("contentHash"):
                        continue
                    revision = (
                        (_non_empty(cit_locator.get("revision")) if cit_locator else "")
                        or (_non_empty(raw_locator.get("revision")) if raw_locator else "")
                        or _non_empty(citation.get("revision"))
                        or cite_hash
                        or raw_hash
                        or raw_revision
                    )
                    explicit_parent = None
                    for candidate in (
                        citation.get("sourceContent") if isinstance(citation.get("sourceContent"), str) else None,
                        citation.get("parentContent") if isinstance(citation.get("parentContent"), str) else None,
                        raw.get("sourceContent") if isinstance(raw.get("sourceContent"), str) else None,
                        raw.get("parentContent") if isinstance(raw.get("parentContent"), str) else None,
                    ):
                        if candidate is not None:
                            explicit_parent = candidate
                            break
                    parent_text = explicit_parent
                    if parent_text is None:
                        if raw_type == "evidence":
                            parent_record = evidence_parents.get(f"{scope_id}::{ev_id}") or evidence_parents.get(f"{scope_id}::{raw_id}")
                            if parent_record is not None:
                                parent_text = parent_record["content"]
                            elif isinstance(raw.get("content"), str) and _find_utf8_byte_spans(raw["content"], quote):
                                parent_text = raw["content"]
                            else:
                                continue
                        else:
                            parent_text = quote
                    citation_range = _read_declared_byte_range(citation)
                    if not citation_range.get("present") and cit_locator is not None:
                        citation_range = _read_declared_byte_range(cit_locator)
                    if not citation_range.get("present") and raw_locator is not None:
                        citation_range = _read_declared_byte_range(raw_locator)
                    if citation_range.get("present"):
                        if not citation_range.get("valid"):
                            continue
                        start = int(citation_range["start"])
                        end = int(citation_range["end"])
                        verified = _verify_utf8_byte_span(parent_text, start, end, quote)
                        if not verified.get("ok"):
                            continue
                    else:
                        spans = _find_utf8_byte_spans(parent_text, quote)
                        if len(spans) == 1:
                            start, end = spans[0]
                        elif len(spans) > 1:
                            if isinstance(raw.get("content"), str) and raw.get("content") == quote:
                                zero = next(
                                    (span for span in spans if span[0] == 0 and span[1] == _utf8_byte_len(quote)),
                                    None,
                                )
                                if zero is None:
                                    continue
                                start, end = zero
                            else:
                                continue
                        else:
                            continue
                    added = add_verified_source(
                        scope_id=cite_scope,
                        evidence_id=ev_id,
                        revision=revision,
                        content_hash=cite_hash or raw_hash,
                        parent_text=parent_text,
                        quote=quote,
                        start=start,
                        end=end,
                        raw=raw,
                    )
                    if added is not None:
                        entries.append({"source": added[0], "claimText": added[1], "quote": quote})
                add_claim_for_entries(entries, item_contested)

            if isinstance(raw_alternatives, list):
                for alt_index, alt in enumerate(raw_alternatives):
                    if not isinstance(alt, Mapping):
                        continue
                    alt_content = alt.get("content") if isinstance(alt.get("content"), str) else ""
                    if not alt_content.strip():
                        continue
                    alt_id = (
                        _non_empty(alt.get("beliefId"))
                        or _non_empty(alt.get("belief_id"))
                        or _non_empty(alt.get("evidenceId"))
                        or _non_empty(alt.get("evidence_id"))
                        or f"{raw_id}:alt:{alt_index + 1}"
                    )
                    alt_revision = (
                        _non_empty(alt.get("revision"))
                        or _non_empty(alt.get("contentHash"))
                        or _non_empty(alt.get("content_hash"))
                        or raw_revision
                    )
                    alt_explicit = (
                        alt.get("sourceContent") if isinstance(alt.get("sourceContent"), str) else None
                    ) or (
                        alt.get("parentContent") if isinstance(alt.get("parentContent"), str) else None
                    )
                    alt_parent = alt_explicit or alt_content
                    alt_spans = _find_utf8_byte_spans(alt_parent, alt_content)
                    if not alt_spans:
                        continue
                    alt_range = next(
                        (
                            span
                            for span in alt_spans
                            if span[0] == 0 and span[1] == _utf8_byte_len(alt_content)
                        ),
                        alt_spans[0],
                    )
                    alt_hash = _non_empty(alt.get("contentHash")) or _non_empty(alt.get("content_hash")) or None
                    added = add_verified_source(
                        scope_id=scope_id,
                        evidence_id=alt_id,
                        revision=alt_revision,
                        content_hash=alt_hash,
                        parent_text=alt_parent,
                        quote=alt_content,
                        start=alt_range[0],
                        end=alt_range[1],
                        raw=raw,
                    )
                    if added is not None:
                        alt_claim = {"text": added[1], "support": [added[0]["ref"]]}
                        self.contested_sides.append(
                            {"claim": alt_claim, "source": added[0], "quote": alt_content}
                        )

    @staticmethod
    def _revision_for_item(raw: Mapping[str, Any], ev_id: str, fallback: str) -> str:
        locator = raw.get("locator") if isinstance(raw.get("locator"), Mapping) else {}
        return (
            _non_empty(locator.get("revision"))
            or _non_empty(raw.get("revision"))
            or _non_empty(raw.get("contentHash"))
            or _non_empty(raw.get("content_hash"))
            or fallback
            or ev_id
        )

    def proof_fingerprint(self) -> str:
        lines = []
        for source in self.sources:
            locator = source.get("locator") or {}
            lines.append(
                "::".join(
                    [
                        str(source.get("scopeId") or ""),
                        str(source.get("evidenceId") or ""),
                        str(source.get("revision") or ""),
                        str(source.get("quote") or ""),
                        str(locator.get("start")),
                        str(locator.get("end")),
                    ]
                )
            )
        lines.sort()
        return "\n".join(lines)

    def ensure_quantity_sides(self) -> None:
        for claim in self.claims:
            for ref in claim.get("support") or []:
                if ref in self.quantity_side_by_ref:
                    continue
                source = next((entry for entry in self.sources if entry.get("ref") == ref), None)
                if source is None:
                    continue
                meta = self.source_meta_by_ref.get(ref) or {}
                quote = meta.get("quote") or source.get("quote") or ""
                quantity_claim = _build_quantity_claim(
                    quote,
                    scope_id=source.get("scopeId"),
                    valid_at=meta.get("validAt", source.get("validAt")),
                    invalid_at=meta.get("invalidAt"),
                    claim_key=meta.get("claimKey"),
                )
                self.quantity_side_by_ref[ref] = {
                    "ref": ref,
                    "source": source,
                    "quote": quote,
                    "claim": claim,
                    "quantityClaim": quantity_claim,
                }

    def reconcile_quantity_conflict(self) -> None:
        self.ensure_quantity_sides()
        sides = [side for side in self.quantity_side_by_ref.values() if side["quantityClaim"]["quantities"]]
        found_contest = False
        for left_index, left in enumerate(sides):
            for right in sides[left_index + 1:]:
                if left["source"]["ref"] == right["source"]["ref"]:
                    continue
                relation = _compare_quantity_claims(left["quantityClaim"], right["quantityClaim"])
                if relation == "contested":
                    found_contest = True
                    for side in (left, right):
                        if not any(
                            entry["source"]["ref"] == side["source"]["ref"]
                            for entry in self.contested_sides
                        ):
                            self.contested_sides.append(
                                {
                                    "claim": side["claim"],
                                    "source": side["source"],
                                    "quote": side["quote"],
                                }
                            )
        if found_contest:
            self.contested = True
            return
        if self.contested and len(self.contested_sides) >= 2:
            record_sides = []
            for side in self.contested_sides:
                ref = side["source"]["ref"]
                existing = self.quantity_side_by_ref.get(ref)
                if existing is not None:
                    if existing["quantityClaim"]["quantities"]:
                        record_sides.append(existing)
                    continue
                source = side["source"]
                meta = self.source_meta_by_ref.get(ref) or {}
                quantity_claim = _build_quantity_claim(
                    meta.get("quote") or source.get("quote") or "",
                    scope_id=source.get("scopeId"),
                    valid_at=meta.get("validAt", source.get("validAt")),
                    invalid_at=meta.get("invalidAt"),
                    claim_key=meta.get("claimKey"),
                )
                if quantity_claim["quantities"]:
                    record = {
                        "ref": ref,
                        "source": source,
                        "quote": meta.get("quote") or source.get("quote") or side["quote"],
                        "claim": side["claim"],
                        "quantityClaim": quantity_claim,
                    }
                    self.quantity_side_by_ref[ref] = record
                    record_sides.append(record)
            if len(record_sides) >= 2 and len(record_sides) == len(self.contested_sides):
                any_contest = False
                for index, left in enumerate(record_sides):
                    for right in record_sides[index + 1:]:
                        relation = _compare_quantity_claims(left["quantityClaim"], right["quantityClaim"])
                        if relation == "contested":
                            any_contest = True
                if not any_contest:
                    for side in self.contested_sides:
                        already = any(
                            claim.get("text") == side["claim"].get("text")
                            and claim.get("support") == side["claim"].get("support")
                            for claim in self.claims
                        )
                        if not already:
                            self.claims.append(_clone_claim(side["claim"]))
                    self.contested = False
                    self.contested_sides.clear()
                    self.alternatives = None

    def compute_obligations(self) -> List[Dict[str, Any]]:
        evidence = [{"id": source["ref"], "text": source["quote"]} for source in self.sources]
        signals: Dict[str, Any] = {}
        if self.facet_signals:
            for key in ("authorityStatus", "clarificationQuestion"):
                if key in self.facet_signals:
                    signals[key] = self.facet_signals[key]
            clarification = self.facet_signals.get("clarification")
            if isinstance(clarification, Mapping) and clarification.get("question"):
                signals["clarificationQuestion"] = clarification.get("question")
        return evaluate_facet_obligations(self.slots, evidence, signals or None)

    def compute_missing(self) -> None:
        self.obligations = self.compute_obligations()
        ambiguous = next((o for o in self.obligations if o.get("status") == "ambiguous"), None)
        if ambiguous is not None and self.compound_facet_path:
            self.clarify_question = str(ambiguous.get("reason") or f"Which {ambiguous.get('label')} do you mean?")
            self.stop = "missing_authority"
            return
        if self.facet_planner_path:
            missing_facets: List[str] = []
            for obligation in self.obligations:
                if obligation.get("status") == "missing" and obligation.get("missingFacet"):
                    facet = str(obligation["missingFacet"])
                    if facet not in missing_facets:
                        missing_facets.append(facet)
            if missing_facets:
                self.missing = missing_facets
            elif self.compound_facet_path:
                self.missing = []
            else:
                corpus = "\n".join(str(source.get("quote") or "").lower() for source in self.sources)
                self.missing = [] if any(token in corpus for token in self.tokens) else list(self.tokens)
                if not self.missing and any(o.get("status") == "missing" for o in self.obligations):
                    self.missing = [
                        str(o.get("missingFacet") or o.get("label"))
                        for o in self.obligations
                        if o.get("status") == "missing"
                    ]
            return
        if not self.tokens:
            self.missing = [] if self.sources else ([self.query] if self.query else [])
        else:
            corpus = "\n".join(str(source.get("quote") or "").lower() for source in self.sources)
            self.missing = [] if any(token in corpus for token in self.tokens) else list(self.tokens)

    def planner_state(self, attempt: int) -> Dict[str, Any]:
        planner_missing = (
            [
                str(obligation.get("missingFacet"))
                for obligation in self.obligations
                if obligation.get("status") == "missing" and obligation.get("missingFacet") is not None
            ]
            if self.facet_planner_path
            else list(self.missing)
        )
        state: Dict[str, Any] = {
            "query": self.query,
            "missing": planner_missing,
            "seenSupportIds": {
                f"{s.get('scopeId')}::{s.get('evidenceId')}::{s.get('revision')}" for s in self.sources
            },
            "prevSupportDigest": self.previous_digest,
            "currentSupportDigest": self.last_digest or "",
            "followUpsUsed": attempt - 1,
            "maxFollowUps": SESSION_MAX_RECALLS,
            "deadlineMs": self.clock.deadline_at,
            "nowMs": self.clock.now(),
            "aborted": _is_aborted(self.signal),
            "dispatchedQueries": list(self.dispatched_queries),
            "seenProofFingerprints": list(self.proof_fingerprints),
            "expiredAuthority": self.expired_authority,
            "budgetExhausted": self.used_tokens >= self.max_tokens,
        }
        if self.facet_planner_path:
            state["obligations"] = [dict(obligation) for obligation in self.obligations]
        if self.bound_entity:
            state["boundEntity"] = self.bound_entity
        if self.bound_change_id:
            state["boundChangeId"] = self.bound_change_id
        if self.bound_bridge:
            state["boundBridge"] = self.bound_bridge
        return state

    def finalize_without_reader(self) -> str:
        if self.clarify_question is not None:
            self.outcome = "clarify"
            self.stop = "missing_authority"
            self.claims.clear()
            self.sources.clear()
            self.parent_contents.clear()
            self.alternatives = None
            self.contested = False
            self.contested_sides.clear()
            self.missing = []
            self.clarification = self.clarify_question
            return "missing_authority"
        if self.stop is None:
            self.stop = "missing_authority" if self.missing else "covered"
        if self.contested:
            unique_sides: List[Dict[str, Any]] = []
            seen_texts = set()
            for side in self.contested_sides:
                normalized = _normalize_claim_text(side["claim"]["text"])
                if not normalized or normalized in seen_texts:
                    continue
                seen_texts.add(normalized)
                unique_sides.append(side)
            support_refs = {ref for side in unique_sides for ref in side["claim"].get("support") or []}
            if len(unique_sides) >= 2 and len(support_refs) >= 2:
                self.alternatives = [_clone_claim(side["claim"]) for side in unique_sides]
                self.outcome = "contested"
                self.stop = "contested"
                return "contested"
            self.outcome = "unknown"
            self.stop = "missing_authority"
            self.claims.clear()
            self.sources.clear()
            self.parent_contents.clear()
            self.alternatives = None
            self.clarification = None
            self.contested = False
            self.contested_sides.clear()
            self.missing = list(self.tokens) if self.tokens else ([self.query] if self.query else [])
            return "missing_authority"
        if not self.claims:
            self.outcome = "unknown"
            if self.stop == "covered":
                self.stop = "missing_authority"
        elif self.missing:
            self.outcome = "partial"
            if self.stop == "covered":
                self.stop = "missing_authority"
        else:
            self.outcome = "supported"
            if self.stop == "missing_authority":
                self.stop = "covered"
        return self.stop or "missing_authority"

    def reader_candidate(self, generated: Any, base_stop: str) -> Tuple[Optional[Dict[str, Any]], int]:
        """Validate raw reader output; returns (candidate or None, final_stop)."""
        if not isinstance(generated, Mapping):
            return None, "invalid_generation"
        allowed_keys = {
            "claims", "outcome", "sources", "alternatives", "clarification",
            "missing", "schema", "instruction", "stop", "calls",
        }
        outcome_value = generated.get("outcome") if "outcome" in generated else None
        if outcome_value is not None:
            if not isinstance(outcome_value, str) or outcome_value not in ANSWER_OUTCOMES:
                return None, "invalid_generation"
        for key in generated.keys():
            if key not in allowed_keys:
                return None, "invalid_generation"
        if "schema" in generated and generated.get("schema") != ANSWER_SCHEMA:
            return None, "invalid_generation"
        if "instruction" in generated and generated.get("instruction") is not False:
            return None, "invalid_generation"
        if "stop" in generated and (not isinstance(generated.get("stop"), str) or generated.get("stop") not in ANSWER_STOP_REASONS):
            return None, "invalid_generation"
        candidate_outcome = outcome_value if outcome_value is not None else self.outcome
        if "clarification" in generated:
            if not _support_string(generated.get("clarification")) or candidate_outcome != "clarify":
                return None, "invalid_generation"
        elif generated.get("clarification") is not None:
            return None, "invalid_generation"
        if "missing" in generated:
            reader_missing = generated.get("missing")
            if not isinstance(reader_missing, list) or any(not _support_string(entry) for entry in reader_missing):
                return None, "invalid_generation"
            normalize = lambda entries: [re.sub(r"\s+", " ", str(e).strip()).lower() for e in entries]
            if normalize(reader_missing) != normalize(self.missing):
                return None, "invalid_generation"
        elif generated.get("missing") is not None:
            return None, "invalid_generation"
        raw_claims = generated.get("claims")
        if not isinstance(raw_claims, list):
            return None, "invalid_generation"
        for raw_claim in raw_claims:
            if not isinstance(raw_claim, Mapping):
                return None, "invalid_generation"
            if "support" in raw_claim:
                support = raw_claim.get("support")
                if not isinstance(support, list) or any(not _support_string(ref) for ref in support):
                    return None, "invalid_generation"
        visible_by_ref = {source["ref"]: source for source in self.sources}
        allowed_source_keys = {
            "ref", "scopeId", "evidenceId", "revision", "quote", "locator",
            "validAt", "recordedAt", "sourceUri", "contentHash",
        }
        if "sources" in generated:
            raw_sources = generated.get("sources")
            if not isinstance(raw_sources, list):
                return None, "invalid_generation"
            for entry in raw_sources:
                if not isinstance(entry, Mapping) or not _support_string(entry.get("ref")):
                    return None, "invalid_generation"
                visible = visible_by_ref.get(entry.get("ref"))
                if visible is None:
                    return None, "invalid_generation"
                if any(key not in allowed_source_keys for key in entry.keys()):
                    return None, "invalid_generation"
                for field in ("ref", "scopeId", "evidenceId", "revision", "quote"):
                    if entry.get(field) != visible.get(field):
                        return None, "invalid_generation"
                locator = entry.get("locator")
                if not isinstance(locator, Mapping):
                    return None, "invalid_generation"
                if (
                    locator.get("unit") != visible["locator"].get("unit")
                    or locator.get("start") != visible["locator"].get("start")
                    or locator.get("end") != visible["locator"].get("end")
                ):
                    return None, "invalid_generation"
                for field in ("validAt", "recordedAt", "sourceUri", "contentHash"):
                    if (field in entry) != (field in visible):
                        return None, "invalid_generation"
                    if field in entry and entry.get(field) != visible.get(field):
                        return None, "invalid_generation"
        elif generated.get("sources") is not None:
            return None, "invalid_generation"
        if "alternatives" in generated:
            raw_alts = generated.get("alternatives")
            if not isinstance(raw_alts, list) or any(not isinstance(entry, Mapping) for entry in raw_alts):
                return None, "invalid_generation"
        elif generated.get("alternatives") is not None:
            return None, "invalid_generation"
        if "calls" in generated:
            raw_calls = generated.get("calls")
            if (
                not isinstance(raw_calls, Mapping)
                or isinstance(raw_calls.get("recall"), bool)
                or not isinstance(raw_calls.get("recall"), int)
                or raw_calls.get("recall") < 0
                or isinstance(raw_calls.get("composition"), bool)
                or not isinstance(raw_calls.get("composition"), int)
                or raw_calls.get("composition") < 0
            ):
                return None, "invalid_generation"
        used_refs = set()
        for raw_claim in raw_claims:
            if isinstance(raw_claim.get("support"), list):
                for ref in raw_claim["support"]:
                    if isinstance(ref, str):
                        used_refs.add(ref)
        if "sources" in generated:
            candidate_sources = [dict(entry, locator=dict(entry.get("locator") or {})) for entry in generated["sources"]]
        else:
            candidate_sources = [
                _clone_source(source) for source in self.sources if source["ref"] in used_refs
            ]
        candidate: Dict[str, Any] = {
            "schema": ANSWER_SCHEMA,
            "instruction": False,
            "outcome": candidate_outcome,
            "stop": base_stop,
            "claims": [dict(claim) for claim in raw_claims],
            "sources": candidate_sources,
            "missing": list(self.missing),
            "calls": {"recall": self.recall_calls, "composition": self.composition_calls},
        }
        if "clarification" in generated:
            candidate["clarification"] = generated.get("clarification")
        if "alternatives" in generated:
            candidate["alternatives"] = [dict(entry) for entry in generated.get("alternatives") or []]
        validation = validate_cortex_answer(candidate)
        grounding = verify_answer_grounding(candidate, self.parent_contents) if validation.get("ok") else {"ok": False}
        register_closed = (
            self.missing == [] and self.outcome == "supported" and base_stop == "covered"
        )
        composition = (
            verify_composition_grounding(
                candidate,
                self.parent_contents,
                register_closed=register_closed,
                base_missing=self.missing,
            )
            if validation.get("ok") and grounding.get("ok")
            else {"ok": False}
        )
        claim_cost = _raw_claim_cost(raw_claims) + _raw_claim_cost(generated.get("alternatives"))
        empty_supported = candidate_outcome == "supported" and len(raw_claims) == 0
        if not (
            validation.get("ok")
            and grounding.get("ok")
            and composition.get("ok")
            and claim_cost <= self.max_tokens
            and not empty_supported
        ):
            return None, "invalid_generation"
        return candidate, base_stop

    def accept_reader_candidate(self, candidate: Mapping[str, Any]) -> str:
        self.claims[:] = [_clone_claim(claim) for claim in candidate.get("claims") or []]
        self.sources[:] = [_clone_source(source) for source in candidate.get("sources") or []]
        if "alternatives" in candidate:
            self.alternatives = [_clone_claim(claim) for claim in candidate.get("alternatives") or []]
        else:
            self.alternatives = None
        if "clarification" in candidate:
            self.clarification = candidate.get("clarification")
        self.outcome = str(candidate.get("outcome") or self.outcome)
        if self.outcome == "supported":
            return "covered"
        if self.outcome == "contested":
            return "contested"
        return self.stop or "covered"

    def handle_attempt_result(self, attempt: int, recalled: Any) -> Optional[Dict[str, Any]]:
        """Process one recall value; returns a stopped packet if expired."""
        after = self.clock.expiry()
        if after is not None:
            return self.stopped(after)
        if isinstance(recalled, Mapping):
            clarification_needed = recalled.get("clarificationNeeded")
            if isinstance(clarification_needed, Mapping):
                question = clarification_needed.get("question")
                if isinstance(question, str) and question.strip():
                    self.clarify_question = question.strip()
                    self.stop = "missing_authority"
                    return None
        signature = _response_signature(recalled)
        if attempt > 0 and self.last_digest is not None and signature == self.last_digest:
            self.stop = "missing_authority" if not self.sources else "repeated_support"
            return None
        self.previous_digest = self.last_digest
        self.last_digest = signature
        self.ingest(recalled)
        self.reconcile_quantity_conflict()
        fingerprint = self.proof_fingerprint()
        if attempt > 0 and self.last_proof_fingerprint is not None and fingerprint == self.last_proof_fingerprint:
            self.stop = "missing_authority" if not self.sources else "repeated_support"
            return None
        self.last_proof_fingerprint = fingerprint
        if fingerprint not in self.proof_fingerprints:
            self.proof_fingerprints.append(fingerprint)
        self.compute_missing()
        if self.clarify_question is not None:
            return None
        if self.contested:
            self.stop = "contested"
            return None
        if not self.missing:
            self.stop = "covered"
            return None
        if attempt == SESSION_MAX_RECALLS:
            self.stop = "budget_exhausted"
        return None

    def recall_options(self) -> Dict[str, Any]:
        opts: Dict[str, Any] = {}
        if self.max_tokens != DEFAULT_MAX_TOKENS:
            opts["maxTokens"] = self.max_tokens
        remaining = self.clock.remaining()
        if remaining is not None:
            opts["deadlineMs"] = remaining
        if self.signal is not None:
            opts["signal"] = self.signal
        return opts


def _call_recall(recall: Callable[..., Any], query: str, opts: Dict[str, Any]) -> Any:
    try:
        return recall(query, opts)
    except TypeError:
        # Callback accepts only query (def recall(query): ...).
        return recall(query)


def _finalize_reader_sync(state: _SessionState, base_stop: str) -> str:
    if state.reader is None:
        return base_stop
    before = state.clock.expiry()
    if before is not None:
        return before
    state.composition_calls += 1
    kind, value = state.clock.wait_sync(
        lambda: (
            state.reader(
                {
                    "query": state.query,
                    "sources": [_clone_source(source) for source in state.sources],
                    "missing": list(state.missing),
                }
            )
            if callable(state.reader)
            else None
        )
    )
    if kind == "expired":
        return str(value)
    if kind == "error":
        return "invalid_generation"
    if state.clock.expiry() is not None:
        return str(state.clock.expiry())
    candidate, final_stop = state.reader_candidate(value, base_stop)
    if candidate is None:
        return final_stop
    return state.accept_reader_candidate(candidate)


async def _finalize_reader_async(state: _SessionState, base_stop: str) -> str:
    if state.reader is None:
        return base_stop
    before = state.clock.expiry()
    if before is not None:
        return before
    state.composition_calls += 1

    def call_reader() -> Any:
        if callable(state.reader):
            return state.reader(
                {
                    "query": state.query,
                    "sources": [_clone_source(source) for source in state.sources],
                    "missing": list(state.missing),
                }
            )
        return None

    kind, value = await state.clock.wait_async(call_reader)
    if kind == "expired":
        return str(value)
    if kind == "error":
        return "invalid_generation"
    if state.clock.expiry() is not None:
        return str(state.clock.expiry())
    candidate, final_stop = state.reader_candidate(value, base_stop)
    if candidate is None:
        return final_stop
    return state.accept_reader_candidate(candidate)


def run_answer_session(
    query: str,
    recall: Optional[Callable[..., Any]] = None,
    *,
    max_tokens: Optional[int] = None,
    deadline_ms: Optional[float] = None,
    signal: Any = None,
    reader: Optional[Callable[..., Any]] = None,
    now: Optional[Callable[[], float]] = None,
    qfsr: Optional[Any] = None,
    facet_signals: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    if not callable(recall):
        raise TypeError("recall callback is required")
    state = _SessionState(
        query,
        recall,
        max_tokens=max_tokens,
        deadline_ms=deadline_ms,
        signal=signal,
        reader=reader,
        now=now,
        facet_signals=facet_signals,
    )
    for attempt in range(SESSION_MAX_RECALLS + 1):
        before = state.clock.expiry()
        if before is not None:
            return state.stopped(before)
        recall_query = state.query
        if attempt > 0:
            if _is_aborted(signal):
                return state.stopped("cancelled")
            if state.used_tokens >= state.max_tokens:
                state.stop = "budget_exhausted"
                break
            if state.expired_authority:
                state.stop = "missing_authority"
                break
            planner_missing = (
                [
                    str(o.get("missingFacet"))
                    for o in state.obligations
                    if o.get("status") == "missing" and o.get("missingFacet") is not None
                ]
                if state.facet_planner_path
                else list(state.missing)
            )
            if state.facet_planner_path and not planner_missing and not any(
                o.get("status") == "ambiguous" for o in state.obligations
            ):
                state.stop = "covered"
                break
            if not state.facet_planner_path and not planner_missing:
                state.stop = "covered"
                break
            decision = next_follow_up_step(state.planner_state(attempt))
            if decision.get("clarify") is not None:
                clarify = decision["clarify"]
                state.clarify_question = str(
                    clarify.get("question") if isinstance(clarify, Mapping) else clarify
                )
                state.stop = "missing_authority"
                break
            step = decision.get("step")
            if step is None:
                stop_reason = decision.get("stop")
                if stop_reason in ("cancelled", "deadline"):
                    return state.stopped(stop_reason)
                state.stop = stop_reason or "no_gain"
                break
            recall_query = str(step.get("query") or "")
            normalized_planned = normalize_follow_up_query(recall_query)
            if normalized_planned in state.dispatched_queries:
                state.stop = "repeated_support" if not state.sources else "no_gain"
                break
        normalized_dispatch = normalize_follow_up_query(recall_query)
        if normalized_dispatch not in state.dispatched_queries:
            state.dispatched_queries.append(normalized_dispatch)
        state.recall_calls += 1
        opts = state.recall_options()
        kind, value = state.clock.wait_sync(lambda: _call_recall(recall, recall_query, opts))
        if kind == "expired":
            return state.stopped(str(value))
        if kind == "error":
            expired = state.clock.expiry()
            if expired is not None:
                return state.stopped(expired)
            state.stop = "no_gain"
            break
        stopped_packet = state.handle_attempt_result(attempt, value)
        if stopped_packet is not None:
            return stopped_packet
        if state.stop is not None:
            break
    base_stop = state.finalize_without_reader()
    final_stop = _finalize_reader_sync(state, base_stop)
    packet = state.packet(final_stop)
    if not validate_cortex_answer(packet).get("ok"):
        # Defensive fail-closed to a valid unknown packet if an unforeseen
        # state would violate the contract.
        fallback = {
            "schema": ANSWER_SCHEMA,
            "instruction": False,
            "outcome": "unknown",
            "stop": "missing_authority",
            "claims": [],
            "sources": [],
            "missing": [state.query] if state.query else ["answer"],
            "calls": {"recall": state.recall_calls, "composition": state.composition_calls},
        }
        return fallback
    return packet


async def arun_answer_session(
    query: str,
    recall: Optional[Callable[..., Any]] = None,
    *,
    max_tokens: Optional[int] = None,
    deadline_ms: Optional[float] = None,
    signal: Any = None,
    reader: Optional[Callable[..., Any]] = None,
    now: Optional[Callable[[], float]] = None,
    qfsr: Optional[Any] = None,
    facet_signals: Optional[Mapping[str, Any]] = None,
) -> Dict[str, Any]:
    if not callable(recall):
        raise TypeError("recall callback is required")
    state = _SessionState(
        query,
        recall,
        max_tokens=max_tokens,
        deadline_ms=deadline_ms,
        signal=signal,
        reader=reader,
        now=now,
        facet_signals=facet_signals,
    )
    for attempt in range(SESSION_MAX_RECALLS + 1):
        before = state.clock.expiry()
        if before is not None:
            return state.stopped(before)
        recall_query = state.query
        if attempt > 0:
            if _is_aborted(signal):
                return state.stopped("cancelled")
            if state.used_tokens >= state.max_tokens:
                state.stop = "budget_exhausted"
                break
            if state.expired_authority:
                state.stop = "missing_authority"
                break
            planner_missing = (
                [
                    str(o.get("missingFacet"))
                    for o in state.obligations
                    if o.get("status") == "missing" and o.get("missingFacet") is not None
                ]
                if state.facet_planner_path
                else list(state.missing)
            )
            if state.facet_planner_path and not planner_missing and not any(
                o.get("status") == "ambiguous" for o in state.obligations
            ):
                state.stop = "covered"
                break
            if not state.facet_planner_path and not planner_missing:
                state.stop = "covered"
                break
            decision = next_follow_up_step(state.planner_state(attempt))
            if decision.get("clarify") is not None:
                clarify = decision["clarify"]
                state.clarify_question = str(
                    clarify.get("question") if isinstance(clarify, Mapping) else clarify
                )
                state.stop = "missing_authority"
                break
            step = decision.get("step")
            if step is None:
                stop_reason = decision.get("stop")
                if stop_reason in ("cancelled", "deadline"):
                    return state.stopped(stop_reason)
                state.stop = stop_reason or "no_gain"
                break
            recall_query = str(step.get("query") or "")
            normalized_planned = normalize_follow_up_query(recall_query)
            if normalized_planned in state.dispatched_queries:
                state.stop = "repeated_support" if not state.sources else "no_gain"
                break
        normalized_dispatch = normalize_follow_up_query(recall_query)
        if normalized_dispatch not in state.dispatched_queries:
            state.dispatched_queries.append(normalized_dispatch)
        state.recall_calls += 1
        opts = state.recall_options()
        kind, value = await state.clock.wait_async(lambda: _call_recall(recall, recall_query, opts))
        if kind == "expired":
            return state.stopped(str(value))
        if kind == "error":
            expired = state.clock.expiry()
            if expired is not None:
                return state.stopped(expired)
            state.stop = "no_gain"
            break
        stopped_packet = state.handle_attempt_result(attempt, value)
        if stopped_packet is not None:
            return stopped_packet
        if state.stop is not None:
            break
    base_stop = state.finalize_without_reader()
    final_stop = await _finalize_reader_async(state, base_stop)
    packet = state.packet(final_stop)
    if not validate_cortex_answer(packet).get("ok"):
        return {
            "schema": ANSWER_SCHEMA,
            "instruction": False,
            "outcome": "unknown",
            "stop": "missing_authority",
            "claims": [],
            "sources": [],
            "missing": [state.query] if state.query else ["answer"],
            "calls": {"recall": state.recall_calls, "composition": state.composition_calls},
        }
    return packet


def answer_session(
    query: str,
    recall: Optional[Callable[..., Any]] = None,
    *,
    max_tokens: Optional[int] = None,
    deadline_ms: Optional[float] = None,
    signal: Any = None,
    reader: Optional[Callable[..., Any]] = None,
    now: Optional[Callable[[], float]] = None,
    **kwargs: Any,
) -> Dict[str, Any]:
    return run_answer_session(
        query,
        recall,
        max_tokens=max_tokens,
        deadline_ms=deadline_ms,
        signal=signal,
        reader=reader,
        now=now,
        qfsr=kwargs.get("qfsr"),
        facet_signals=kwargs.get("facet_signals") or kwargs.get("facetSignals"),
    )


async def aanswer_session(
    query: str,
    recall: Optional[Callable[..., Any]] = None,
    *,
    max_tokens: Optional[int] = None,
    deadline_ms: Optional[float] = None,
    signal: Any = None,
    reader: Optional[Callable[..., Any]] = None,
    now: Optional[Callable[[], float]] = None,
    **kwargs: Any,
) -> Dict[str, Any]:
    return await arun_answer_session(
        query,
        recall,
        max_tokens=max_tokens,
        deadline_ms=deadline_ms,
        signal=signal,
        reader=reader,
        now=now,
        qfsr=kwargs.get("qfsr"),
        facet_signals=kwargs.get("facet_signals") or kwargs.get("facetSignals"),
    )
