"""Unit tests for Hermes recall proof projection and consent/checkpoint gates."""

from __future__ import annotations

import sys
import unittest
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parents[1]
if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

import p75_proof  # noqa: E402


class ProjectHermesRecallProofTests(unittest.TestCase):
    def test_schema_constant(self) -> None:
        self.assertEqual(
            p75_proof.P75_HERMES_PROOF_SCHEMA,
            "cortex/p75-hermes-proof@1",
        )

    def test_projects_camel_case_proof_fields_and_verified_quotes(self) -> None:
        clarification = {"ambiguousTerms": ["atlas"], "reason": "ambiguous"}
        living = {"blocks": [{"id": "block-1"}]}
        response = {
            "status": "ok",
            "clarificationNeeded": clarification,
            "livingBlocks": living,
            "items": [
                {
                    "id": "belief-1",
                    "citations": [
                        {
                            "evidenceId": "ev-1",
                            "quote": "integer cents",
                            "verifiedAt": "2026-12-26T00:00:00Z",
                        },
                        {
                            "evidence_id": "ev-2",
                            "quote": "second quote",
                            "verified_at": "2026-12-26T00:01:00Z",
                        },
                        {"evidenceId": "ev-3", "quote": "", "verifiedAt": None},
                        {"evidenceId": "ev-4", "quote": "   ", "verifiedAt": None},
                        {"evidenceId": "ev-5", "quote": None, "verifiedAt": None},
                        "bare string citation",
                    ],
                },
                {"id": "belief-2", "citations": []},
                {"id": "belief-3"},
                "not an item",
            ],
        }

        projected = p75_proof.project_hermes_recall_proof(response)

        self.assertEqual(
            projected["schema"], p75_proof.P75_HERMES_PROOF_SCHEMA
        )
        self.assertEqual(projected["status"], "ok")
        self.assertEqual(projected["clarification_needed"], clarification)
        self.assertEqual(projected["living_blocks"], living)
        self.assertEqual(
            projected["verified_quotes"],
            [
                {
                    "evidence_id": "ev-1",
                    "quote": "integer cents",
                    "verified_at": "2026-12-26T00:00:00Z",
                },
                {
                    "evidence_id": "ev-2",
                    "quote": "second quote",
                    "verified_at": "2026-12-26T00:01:00Z",
                },
            ],
        )

    def test_supports_snake_case_and_explanation_fallback(self) -> None:
        clarification = {"question": "Which scope?"}
        living = {"blocks": []}
        response = {
            "status": "partial",
            "clarification_needed": clarification,
            "living_blocks": living,
            "items": [],
        }

        projected = p75_proof.project_hermes_recall_proof(response)

        self.assertEqual(projected["status"], "partial")
        self.assertEqual(projected["clarification_needed"], clarification)
        self.assertEqual(projected["living_blocks"], living)
        self.assertEqual(projected["verified_quotes"], [])

        nested = p75_proof.project_hermes_recall_proof(
            {"explanation": {"clarificationNeeded": clarification}}
        )
        self.assertEqual(nested["clarification_needed"], clarification)

    def test_defaults_status_and_preserves_null_fields(self) -> None:
        empty = p75_proof.project_hermes_recall_proof({})
        self.assertEqual(empty["status"], "nothing_known")
        self.assertIsNone(empty["clarification_needed"])
        self.assertIsNone(empty["living_blocks"])
        self.assertEqual(empty["verified_quotes"], [])

        with_items = p75_proof.project_hermes_recall_proof(
            {"items": [{"citations": []}]}
        )
        self.assertEqual(with_items["status"], "ok")


class ValidateConsentAndCheckpointTests(unittest.TestCase):
    def test_sync_allowed_requires_all_three_conditions(self) -> None:
        allowed = p75_proof.validate_hermes_consent_and_checkpoint(
            sync_turns=True,
            consent_granted=True,
            read_only=False,
            checkpoint_required=False,
            checkpoint_evidence_id=None,
        )
        self.assertEqual(
            allowed,
            {
                "schema": p75_proof.P75_HERMES_PROOF_SCHEMA,
                "sync_allowed": True,
                "checkpoint_ok": True,
                "block_compaction": False,
                "reasons": [],
            },
        )

        cases = [
            {"sync_turns": False},
            {"consent_granted": False},
            {"read_only": True},
        ]
        for override in cases:
            kwargs = {
                "sync_turns": True,
                "consent_granted": True,
                "read_only": False,
                "checkpoint_required": False,
                "checkpoint_evidence_id": None,
            }
            kwargs.update(override)
            result = p75_proof.validate_hermes_consent_and_checkpoint(**kwargs)
            self.assertFalse(result["sync_allowed"], override)
            self.assertTrue(result["reasons"], override)
            self.assertTrue(result["checkpoint_ok"], override)
            self.assertFalse(result["block_compaction"], override)

    def test_checkpoint_required_with_evidence_is_ok(self) -> None:
        result = p75_proof.validate_hermes_consent_and_checkpoint(
            sync_turns=True,
            consent_granted=True,
            read_only=False,
            checkpoint_required=True,
            checkpoint_evidence_id="  ev-checkpoint  ",
        )
        self.assertTrue(result["sync_allowed"])
        self.assertTrue(result["checkpoint_ok"])
        self.assertFalse(result["block_compaction"])
        self.assertEqual(result["reasons"], [])

    def test_missing_or_blank_checkpoint_evidence_blocks_compaction(self) -> None:
        for evidence_id in (None, "", "   "):
            result = p75_proof.validate_hermes_consent_and_checkpoint(
                sync_turns=True,
                consent_granted=True,
                read_only=False,
                checkpoint_required=True,
                checkpoint_evidence_id=evidence_id,
            )
            self.assertFalse(result["checkpoint_ok"], evidence_id)
            self.assertTrue(result["block_compaction"], evidence_id)
            self.assertTrue(
                any("checkpoint" in reason for reason in result["reasons"])
            )

    def test_read_only_blocks_required_checkpoint_even_with_evidence(self) -> None:
        result = p75_proof.validate_hermes_consent_and_checkpoint(
            sync_turns=True,
            consent_granted=True,
            read_only=True,
            checkpoint_required=True,
            checkpoint_evidence_id="ev-1",
        )
        self.assertFalse(result["sync_allowed"])
        self.assertFalse(result["checkpoint_ok"])
        self.assertTrue(result["block_compaction"])
        self.assertIn("read_only", result["reasons"])


if __name__ == "__main__":
    unittest.main()
