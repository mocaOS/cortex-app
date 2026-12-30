"""Wave 111 p111-20 positive control: Python unit table parity.

Independent stdlib-only ``unittest`` proving exact ``Fraction`` equivalence and
conflict detection in ``cortex_memory.answer_session`` for the missing TypeScript
units (``tb``/``tib``, ``month``/``quarter``/``year``, ``nzd``/``sgd``), plus
``usd``/``eur``/``gbp`` and every existing time/data/currency unit and alias.

Fixtures are frozen in-memory evidence records passed to ``answer_session`` via
a recall double: no daemon, network, model, wall clock, or third-party package.
"""

from __future__ import annotations

import hashlib
import importlib
import sys
import unittest
from fractions import Fraction
from pathlib import Path
from typing import Any, Dict, List, Sequence, Tuple

SDK_ROOT = Path(__file__).resolve().parents[1]
if str(SDK_ROOT) not in sys.path:
    sys.path.insert(0, str(SDK_ROOT))

from cortex_memory import answer_session, validate_cortex_answer  # noqa: E402

ANSWER_SESSION = importlib.import_module("cortex_memory.answer_session")

SCOPE = "scope:p111-20-unit-table"
NOW_MS = 1_700_000_000_000

# (exact factor to base unit, all registered aliases)
EXPECTED_TIME: List[Tuple[Fraction, List[str]]] = [
    (Fraction(1, 1000), ["ms", "msec", "millisecond", "milliseconds"]),
    (Fraction(1), ["s", "sec", "secs", "second", "seconds"]),
    (Fraction(60), ["min", "mins", "minute", "minutes"]),
    (Fraction(3600), ["h", "hr", "hrs", "hour", "hours"]),
    (Fraction(86400), ["d", "day", "days"]),
    (Fraction(604800), ["wk", "wks", "week", "weeks"]),
    (Fraction(2592000), ["month", "months"]),
    (Fraction(7776000), ["quarter", "quarters"]),
    (Fraction(31536000), ["year", "years"]),
]

EXPECTED_DATA: List[Tuple[Fraction, List[str]]] = [
    (Fraction(1), ["b", "byte", "bytes"]),
    (Fraction(1000), ["kb", "kilobyte", "kilobytes"]),
    (Fraction(10**6), ["mb", "megabyte", "megabytes"]),
    (Fraction(10**9), ["gb", "gigabyte", "gigabytes"]),
    (Fraction(10**12), ["tb", "terabyte", "terabytes"]),
    (Fraction(1024), ["kib", "kibibyte", "kibibytes"]),
    (Fraction(1024**2), ["mib", "mebibyte", "mebibytes"]),
    (Fraction(1024**3), ["gib", "gibibyte", "gibibytes"]),
    (Fraction(1024**4), ["tib", "tebibyte", "tebibytes"]),
]

CURRENCY_CODES = [
    "usd", "eur", "gbp", "jpy", "chf", "cad", "aud", "cny", "inr", "sek", "nok", "nzd", "sgd",
]
CURRENCY_SYMBOLS = ["$", "€", "£"]
PERCENT_ALIASES = ["%", "percent", "pct", "prozent"]
SPECIAL_CURRENCIES = ["nzd", "sgd", "usd", "eur", "gbp"]


def _probe(alias: str) -> str:
    return f"7 {alias}" if alias.isalpha() else f"7{alias}"


def _sha256(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _evidence_item(eid: str, text: str) -> Dict[str, Any]:
    digest = _sha256(text)
    return {
        "id": eid,
        "type": "evidence",
        "scopeId": SCOPE,
        "score": 1,
        "content": text,
        "instruction": False,
        "contentHash": digest,
        "integrity": "verified_internal",
        "recordedAt": NOW_MS,
        "validAt": NOW_MS,
        "sourceUri": f"note://p111-20/{eid}",
        "citations": [
            {
                "evidenceId": eid,
                "contentHash": digest,
                "quote": text,
                "verified": True,
                "quoteStatus": "verified",
            }
        ],
    }


def _conversion_quotes(factor: Fraction, alias: str, base_unit: str) -> Tuple[str, str, str]:
    """Return (alias quote, exact base quote, conflicting base quote)."""
    coefficient = factor.denominator if factor.denominator != 1 else 1
    normalized = factor.numerator
    left = f"{coefficient} {alias}"
    right = f"{normalized} {base_unit}"
    if left == right:
        right = f"{normalized}.0 {base_unit}"
    conflict = f"{normalized + 1} {base_unit}"
    return left, right, conflict


class P11120UnitTablePositiveTest(unittest.TestCase):
    def _answer(self, query: str, texts: Sequence[str]) -> Dict[str, Any]:
        items = [_evidence_item(f"e{index}", text) for index, text in enumerate(texts)]

        def recall(recall_query: str, *args: Any, **kwargs: Any) -> Dict[str, Any]:
            return {"status": "ok", "items": items, "instruction": False}

        result = answer_session(query=query, recall=recall)
        validation = validate_cortex_answer(result)
        self.assertEqual(validation, {"ok": True, "errors": []}, result)
        return result

    def _assert_equivalent(self, query: str, left: str, right: str) -> None:
        result = self._answer(query, [left, right])
        self.assertEqual(result.get("outcome"), "supported", (left, right, result))
        self.assertEqual(result.get("stop"), "covered", (left, right, result))
        self.assertEqual(result.get("alternatives") or [], [], (left, right, result))
        texts = {claim.get("text") for claim in result.get("claims") or []}
        self.assertEqual(texts, {left, right}, (left, right, result))

    def _assert_contested(self, query: str, left: str, right: str) -> None:
        result = self._answer(query, [left, right])
        self.assertEqual(result.get("outcome"), "contested", (left, right, result))
        self.assertEqual(result.get("stop"), "contested", (left, right, result))
        alternatives = result.get("alternatives") or []
        self.assertEqual(len(alternatives), 2, (left, right, result))
        twice = {str(alt.get("text")) for alt in alternatives}
        self.assertEqual(
            {text.strip() for text in twice},
            {left.strip(), right.strip()},
            (left, right, result),
        )

    def test_exact_unit_table_fractions_for_all_aliases(self) -> None:
        for name, spec in ANSWER_SESSION._UNIT_FACTORS.items():
            self.assertEqual(len(spec), 3, name)
            self.assertIsInstance(spec[1], Fraction, (name, spec))

        for dimension, label, families in (
            ("time", "second", EXPECTED_TIME),
            ("data", "byte", EXPECTED_DATA),
        ):
            for factor, aliases in families:
                for alias in aliases:
                    with self.subTest(alias=alias, dimension=dimension):
                        spec = ANSWER_SESSION._UNIT_FACTORS.get(alias)
                        self.assertIsNotNone(spec, f"missing unit alias {alias!r}")
                        self.assertEqual(spec[0], dimension, (alias, spec))
                        self.assertIsInstance(spec[1], Fraction, (alias, spec))
                        self.assertEqual(spec[1], factor, (alias, spec))
                        self.assertEqual(spec[2], label, (alias, spec))

                        parsed = ANSWER_SESSION._parse_declared_quantities(_probe(alias))
                        self.assertEqual(len(parsed), 1, (alias, parsed))
                        quantity = parsed[0]
                        self.assertEqual(quantity["dimension"], dimension, (alias, quantity))
                        self.assertEqual(quantity["unitLabel"], label, (alias, quantity))
                        self.assertIsInstance(quantity["value"], Fraction, (alias, quantity))
                        self.assertEqual(quantity["value"], Fraction(7) * factor, (alias, quantity))

        for code in CURRENCY_CODES:
            with self.subTest(currency=code):
                spec = ANSWER_SESSION._UNIT_FACTORS.get(code)
                self.assertEqual(
                    spec,
                    ("currency", Fraction(1), code.upper()),
                    f"currency {code!r}",
                )
                for token in (code, code.upper()):
                    parsed = ANSWER_SESSION._parse_declared_quantities(_probe(token))
                    self.assertEqual(len(parsed), 1, (token, parsed))
                    quantity = parsed[0]
                    self.assertEqual(quantity["dimension"], "currency", (token, quantity))
                    self.assertEqual(quantity["unitLabel"], code.upper(), (token, quantity))
                    self.assertIsInstance(quantity["value"], Fraction, (token, quantity))
                    self.assertEqual(quantity["value"], Fraction(7), (token, quantity))

        for symbol in CURRENCY_SYMBOLS:
            with self.subTest(symbol=symbol):
                label = f"SYMBOL:{symbol}"
                spec = ANSWER_SESSION._UNIT_FACTORS.get(symbol)
                self.assertEqual(spec, ("currency", Fraction(1), label), symbol)
                parsed = ANSWER_SESSION._parse_declared_quantities(_probe(symbol))
                self.assertEqual(len(parsed), 1, (symbol, parsed))
                quantity = parsed[0]
                self.assertEqual(quantity["dimension"], "currency", (symbol, quantity))
                self.assertEqual(quantity["unitLabel"], label, (symbol, quantity))
                self.assertIsInstance(quantity["value"], Fraction, (symbol, quantity))
                self.assertEqual(quantity["value"], Fraction(7), (symbol, quantity))

        for alias in PERCENT_ALIASES:
            with self.subTest(percent=alias):
                spec = ANSWER_SESSION._UNIT_FACTORS.get(alias)
                self.assertEqual(spec, ("percent", Fraction(1), "percent"), alias)
                parsed = ANSWER_SESSION._parse_declared_quantities(_probe(alias))
                self.assertEqual(len(parsed), 1, (alias, parsed))
                self.assertEqual(parsed[0]["dimension"], "percent", (alias, parsed))
                self.assertEqual(parsed[0]["value"], Fraction(7), (alias, parsed))

    def test_answer_session_equivalence_and_conflict_all_time_data_currency_units(self) -> None:
        time_query = "What is the Atlas duration?"
        for factor, aliases in EXPECTED_TIME:
            for alias in aliases:
                with self.subTest(kind="time", alias=alias):
                    left, right, conflict = _conversion_quotes(factor, alias, "s")
                    self._assert_equivalent(
                        time_query,
                        f"Atlas duration is {left}.",
                        f"Atlas duration is {right}.",
                    )
                    self._assert_contested(
                        time_query,
                        f"Atlas duration is {left}.",
                        f"Atlas duration is {conflict}.",
                    )

        data_query = "What is the Atlas size?"
        for factor, aliases in EXPECTED_DATA:
            for alias in aliases:
                with self.subTest(kind="data", alias=alias):
                    left, right, conflict = _conversion_quotes(factor, alias, "b")
                    self._assert_equivalent(
                        data_query,
                        f"Atlas size is {left}.",
                        f"Atlas size is {right}.",
                    )
                    self._assert_contested(
                        data_query,
                        f"Atlas size is {left}.",
                        f"Atlas size is {conflict}.",
                    )

        budget_query = "What is the Atlas budget?"
        for code in CURRENCY_CODES:
            with self.subTest(kind="currency", code=code):
                self._assert_equivalent(
                    budget_query,
                    f"Atlas budget is 100 {code}.",
                    f"Atlas budget is 100.00 {code}.",
                )
                self._assert_contested(
                    budget_query,
                    f"Atlas budget is 100 {code}.",
                    f"Atlas budget is 101 {code}.",
                )
                self._assert_equivalent(
                    budget_query,
                    f"Atlas budget is 1,000 {code.upper()}.",
                    f"Atlas budget is 1000.00 {code}.",
                )
                self._assert_contested(
                    budget_query,
                    f"Atlas budget is 1000 {code}.",
                    f"Atlas budget is 1000.01 {code}.",
                )

        for symbol in CURRENCY_SYMBOLS:
            with self.subTest(kind="currency-symbol", symbol=symbol):
                self._assert_equivalent(
                    budget_query,
                    f"Atlas budget is 100{symbol}.",
                    f"Atlas budget is 100.00{symbol}.",
                )
                self._assert_contested(
                    budget_query,
                    f"Atlas budget is 100{symbol}.",
                    f"Atlas budget is 101{symbol}.",
                )

        share_query = "What is the Atlas share?"
        for alias in PERCENT_ALIASES:
            with self.subTest(kind="percent", alias=alias):
                token = alias if alias.isalpha() else f"50{alias}"
                left = f"50 {alias}" if alias.isalpha() else token
                self._assert_equivalent(
                    share_query,
                    f"Atlas share is {left}.",
                    "Atlas share is 50.0 percent.",
                )
                self._assert_contested(
                    share_query,
                    f"Atlas share is {left}.",
                    "Atlas share is 51 percent.",
                )

    def test_new_units_exact_cross_family_relations(self) -> None:
        time_query = "What is the Atlas retention?"
        equivalent_time_pairs = [
            ("1 year", "365 days"),
            ("1 year", "31536000 s"),
            ("1 year", "12 months"),
            ("4 quarters", "12 months"),
            ("4 quarters", "360 days"),
            ("4 quarters", "31104000 s"),
            ("1 quarter", "3 months"),
            ("1 quarter", "90 days"),
            ("1 month", "30 days"),
        ]
        for left, right in equivalent_time_pairs:
            with self.subTest(time_equivalent=(left, right)):
                self._assert_equivalent(
                    time_query,
                    f"Atlas retention is {left}.",
                    f"Atlas retention is {right}.",
                )
        conflict_time_pairs = [
            ("1 year", "4 quarters"),
            ("1 year", "366 days"),
            ("1 quarter", "4 months"),
            ("1 month", "31 days"),
        ]
        for left, right in conflict_time_pairs:
            with self.subTest(time_conflict=(left, right)):
                self._assert_contested(
                    time_query,
                    f"Atlas retention is {left}.",
                    f"Atlas retention is {right}.",
                )

        data_query = "What is the Atlas backup size?"
        equivalent_data_pairs = [
            ("1 tb", "1000 gb"),
            ("1 tb", "1000000000000 b"),
            ("0.5 tb", "500 gb"),
            ("1 tib", "1024 gib"),
            ("1 tib", "1099511627776 b"),
        ]
        for left, right in equivalent_data_pairs:
            with self.subTest(data_equivalent=(left, right)):
                self._assert_equivalent(
                    data_query,
                    f"Atlas backup size is {left}.",
                    f"Atlas backup size is {right}.",
                )
        conflict_data_pairs = [
            ("1 tb", "1 tib"),
            ("1 tb", "1000 gib"),
            ("1 tib", "1000 gb"),
            ("1 tib", "1024 gb"),
        ]
        for left, right in conflict_data_pairs:
            with self.subTest(data_conflict=(left, right)):
                self._assert_contested(
                    data_query,
                    f"Atlas backup size is {left}.",
                    f"Atlas backup size is {right}.",
                )

    def test_cross_currency_is_gap_not_contested(self) -> None:
        budget_query = "What is the Atlas budget?"
        for index, left_code in enumerate(SPECIAL_CURRENCIES):
            for right_code in SPECIAL_CURRENCIES[index + 1:]:
                with self.subTest(left=left_code, right=right_code):
                    left_text = f"Atlas budget is 100 {left_code}."
                    right_text = f"Atlas budget is 100 {right_code}."
                    left_claim = ANSWER_SESSION._build_quantity_claim(
                        left_text, claim_key="atlas.budget"
                    )
                    right_claim = ANSWER_SESSION._build_quantity_claim(
                        right_text, claim_key="atlas.budget"
                    )
                    self.assertEqual(
                        ANSWER_SESSION._compare_quantity_claims(left_claim, right_claim),
                        "gap",
                        (left_code, right_code),
                    )
                    result = self._answer(budget_query, [left_text, right_text])
                    self.assertNotEqual(result.get("outcome"), "contested", result)
                    self.assertEqual(result.get("alternatives") or [], [], result)
                    self.assertEqual(
                        {claim.get("text") for claim in result.get("claims") or []},
                        {left_text, right_text},
                        result,
                    )

        symbol_text = "Atlas budget is 100$."
        code_text = "Atlas budget is 100 usd."
        symbol_claim = ANSWER_SESSION._build_quantity_claim(symbol_text, claim_key="atlas.budget")
        code_claim = ANSWER_SESSION._build_quantity_claim(code_text, claim_key="atlas.budget")
        self.assertEqual(
            ANSWER_SESSION._compare_quantity_claims(symbol_claim, code_claim),
            "gap",
        )


if __name__ == "__main__":
    unittest.main()
