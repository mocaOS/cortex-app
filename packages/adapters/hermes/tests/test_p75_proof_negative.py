"""Independent negative/failure controls for Hermes proof projection (Wave 75).

Stdlib ``unittest`` only. These cases prove fail-closed behavior in
``p75_proof``:

* ``sync_turns=True`` without explicit consent or while read-only never allows
  turn sync;
* required compaction checkpoints with a missing/blank evidence id, or while
  read-only, are rejected and compaction is blocked;
* empty/null citations are excluded from ``verified_quotes``.
"""

from __future__ import annotations

import sys
import unittest
from collections.abc import Mapping
from pathlib import Path
from typing import Any

PLUGIN_DIR = Path(__file__).resolve().parents[1]
if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

import p75_proof  # noqa: E402

VALID_QUOTE = (
    "Renewal requires written notice at least thirty days before the term ends."
)


def _validate(**overrides: Any) -> dict:
    params: dict[str, Any] = {
        "sync_turns": True,
        "consent_granted": True,
        "read_only": False,
        "checkpoint_required": False,
        "checkpoint_evidence_id": None,
    }
    params.update(overrides)
    result = p75_proof.validate_hermes_consent_and_checkpoint(**params)
    if not isinstance(result, dict):
        raise AssertionError(f"expected dict result, got {type(result).__name__}")
    return result


def _entry_quote(entry: Any) -> Any:
    if isinstance(entry, str):
        return entry
    if isinstance(entry, Mapping):
        if "quote" in entry:
            return entry.get("quote")
        if "text" in entry:
            return entry.get("text")
    return None


def _entry_evidence_id(entry: Any) -> Any:
    if isinstance(entry, Mapping):
        for key in ("evidenceId", "evidence_id"):
            value = entry.get(key)
            if isinstance(value, str):
                return value
    return None


class HermesProofSurfaceTests(unittest.TestCase):
    """The contract module exposes the expected schema and callables."""

    def test_schema_and_exports_are_present(self) -> None:
        self.assertEqual(
            "cortex/p75-hermes-proof@1", p75_proof.P75_HERMES_PROOF_SCHEMA
        )
        self.assertTrue(callable(p75_proof.project_hermes_recall_proof))
        self.assertTrue(callable(p75_proof.validate_hermes_consent_and_checkpoint))


class HermesConsentNegativeTests(unittest.TestCase):
    """Turn sync requires both opt-in and writable operation."""

    def test_sync_turns_without_consent_is_not_allowed(self) -> None:
        for consent_granted in (False, None):
            with self.subTest(consent_granted=consent_granted):
                decision = _validate(
                    sync_turns=True,
                    consent_granted=consent_granted,
                    read_only=False,
                )
                self.assertIs(decision.get("sync_allowed"), False)

    def test_sync_turns_while_read_only_is_not_allowed(self) -> None:
        for read_only in (True,):
            with self.subTest(read_only=read_only):
                decision = _validate(
                    sync_turns=True,
                    consent_granted=True,
                    read_only=read_only,
                )
                self.assertIs(decision.get("sync_allowed"), False)

    def test_sync_turns_with_consent_and_writable_is_allowed(self) -> None:
        decision = _validate(
            sync_turns=True,
            consent_granted=True,
            read_only=False,
        )
        self.assertIs(decision.get("sync_allowed"), True)


class HermesCheckpointNegativeTests(unittest.TestCase):
    """A required checkpoint fails closed when evidence is unusable."""

    def _assert_checkpoint_rejected(self, decision: dict) -> None:
        self.assertIs(decision.get("checkpoint_ok"), False)
        self.assertIs(decision.get("block_compaction"), True)

    def test_required_checkpoint_missing_evidence_blocks_compaction(self) -> None:
        for checkpoint_evidence_id in (None,):
            with self.subTest(checkpoint_evidence_id=checkpoint_evidence_id):
                decision = _validate(
                    sync_turns=False,
                    consent_granted=False,
                    read_only=False,
                    checkpoint_required=True,
                    checkpoint_evidence_id=checkpoint_evidence_id,
                )
                self._assert_checkpoint_rejected(decision)

    def test_required_checkpoint_blank_evidence_blocks_compaction(self) -> None:
        for checkpoint_evidence_id in ("", "   ", "\t\n"):
            with self.subTest(checkpoint_evidence_id=checkpoint_evidence_id):
                decision = _validate(
                    sync_turns=False,
                    consent_granted=False,
                    read_only=False,
                    checkpoint_required=True,
                    checkpoint_evidence_id=checkpoint_evidence_id,
                )
                self._assert_checkpoint_rejected(decision)

    def test_required_checkpoint_while_read_only_blocks_compaction(self) -> None:
        decision = _validate(
            sync_turns=False,
            consent_granted=True,
            read_only=True,
            checkpoint_required=True,
            checkpoint_evidence_id="ckpt-evidence-valid-1",
        )
        self._assert_checkpoint_rejected(decision)

    def test_required_checkpoint_with_writable_evidence_is_allowed(self) -> None:
        decision = _validate(
            sync_turns=False,
            consent_granted=True,
            read_only=False,
            checkpoint_required=True,
            checkpoint_evidence_id="ckpt-evidence-valid-1",
        )
        self.assertIs(decision.get("checkpoint_ok"), True)
        self.assertIs(decision.get("block_compaction"), False)


class HermesVerifiedQuoteNegativeTests(unittest.TestCase):
    """Empty/null citations must never be presented as verified quotes."""

    def test_empty_and_null_citations_are_excluded_from_verified_quotes(self) -> None:
        response = {
            "status": "ok",
            "items": [
                {
                    "id": "ev_1",
                    "type": "evidence",
                    "content": VALID_QUOTE,
                    "text": VALID_QUOTE,
                    "quote": VALID_QUOTE,
                    "citations": [
                        {
                            "evidenceId": "ev_1",
                            "evidence_id": "ev_1",
                            "quote": VALID_QUOTE,
                            "verifiedAt": "2026-12-26T00:00:00Z",
                            "verified_at": "2026-12-26T00:00:00Z",
                            "sourceUri": "https://example.test/policy#renewal",
                        },
                        {
                            "evidenceId": "ev_empty",
                            "quote": "",
                            "verifiedAt": "2026-12-26T00:00:00Z",
                        },
                        {
                            "evidenceId": "ev_null",
                            "quote": None,
                            "verifiedAt": None,
                        },
                        {
                            "evidenceId": "ev_missing",
                            "verifiedAt": "2026-12-26T00:00:00Z",
                        },
                        None,
                        "",
                        {},
                    ],
                }
            ],
            "clarificationNeeded": {
                "kind": "ambiguous_query",
                "question": "Which renewal clause applies?",
            },
            "livingBlocks": {"blocks": []},
        }

        result = p75_proof.project_hermes_recall_proof(response)
        self.assertIsInstance(result, dict)
        if "schema" in result:
            self.assertEqual(
                p75_proof.P75_HERMES_PROOF_SCHEMA, result.get("schema")
            )

        verified = result.get("verified_quotes")
        self.assertIsInstance(verified, list)
        quotes = [_entry_quote(entry) for entry in verified]
        evidence_ids = [_entry_evidence_id(entry) for entry in verified]

        self.assertIn(VALID_QUOTE, quotes)
        for bad in ("", None):
            self.assertNotIn(bad, quotes)
        for entry in verified:
            quote = _entry_quote(entry)
            self.assertIsInstance(quote, str)
            self.assertTrue(quote.strip(), f"blank verified quote entry: {entry!r}")
        for excluded_id in ("ev_empty", "ev_null", "ev_missing"):
            self.assertNotIn(excluded_id, evidence_ids)

    def test_only_empty_or_null_citations_yield_no_verified_quotes(self) -> None:
        response = {
            "status": "ok",
            "items": [
                {
                    "id": "ev_1",
                    "type": "evidence",
                    "content": "A claim with only unverified citations.",
                    "citations": [
                        {"evidenceId": "ev_1", "quote": ""},
                        {"evidenceId": "ev_2", "quote": None},
                        {"evidenceId": "ev_3", "quote": "   "},
                        {"evidenceId": "ev_4"},
                        None,
                        {},
                    ],
                }
            ],
        }

        result = p75_proof.project_hermes_recall_proof(response)
        self.assertIsInstance(result, dict)
        verified = result.get("verified_quotes")
        self.assertEqual([], list(verified or []))

    def test_missing_citations_field_yields_no_verified_quotes(self) -> None:
        result = p75_proof.project_hermes_recall_proof(
            {"status": "ok", "items": [{"id": "ev_1", "content": "No citations."}]}
        )
        self.assertIsInstance(result, dict)
        self.assertEqual([], list(result.get("verified_quotes") or []))


if __name__ == "__main__":
    unittest.main()
