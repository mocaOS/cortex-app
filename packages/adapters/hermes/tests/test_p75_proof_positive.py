"""Wave 75 positive control for the Hermes recall proof projection.

Stdlib ``unittest`` only. Exercises the frozen ``p75_proof`` provider surface:

* verified quotes survive projection with their evidence id, exact quote text
  and verification timestamp;
* ``clarification_needed`` and ``living_blocks`` pass through unchanged;
* a consented writable sync with a valid checkpoint evidence id allows sync,
  reports the checkpoint as valid and does not block compaction.
"""

from __future__ import annotations

import copy
import importlib
import sys
import unittest
from pathlib import Path
from typing import Any, Dict, Mapping, Optional

PLUGIN_DIR = Path(__file__).resolve().parents[1]
if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

try:
    from p75_proof import (
        P75_HERMES_PROOF_SCHEMA,
        project_hermes_recall_proof,
        validate_hermes_consent_and_checkpoint,
    )
except ImportError:  # package import fallback, matching sibling Hermes tests
    _adapters_dir = str(PLUGIN_DIR.parent)
    if _adapters_dir not in sys.path:
        sys.path.insert(0, _adapters_dir)
    _p75_proof = importlib.import_module(f"{PLUGIN_DIR.name}.p75_proof")
    P75_HERMES_PROOF_SCHEMA = _p75_proof.P75_HERMES_PROOF_SCHEMA
    project_hermes_recall_proof = _p75_proof.project_hermes_recall_proof
    validate_hermes_consent_and_checkpoint = (
        _p75_proof.validate_hermes_consent_and_checkpoint
    )

HASH_A = "a1" * 32
HASH_B = "b2" * 32
VERIFIED_AT_A = "2026-12-26T00:00:00.000Z"
VERIFIED_AT_B = "2026-12-26T00:05:00.000Z"
SCOPE_ID = "scope-pi-task-resume"


def _first_key(mapping: Mapping[str, Any], *keys: str) -> Optional[Any]:
    for key in keys:
        if key in mapping:
            return mapping[key]
    return None


def _entry_field(entry: Any, *keys: str) -> Any:
    if not isinstance(entry, Mapping):
        return None
    return _first_key(entry, *keys)


def _entry_quote(entry: Any) -> Optional[str]:
    if isinstance(entry, str):
        return entry
    quote = _entry_field(entry, "quote", "text")
    return quote if isinstance(quote, str) else None


def _make_citation(
    evidence_id: str,
    quote: str,
    verified_at: str,
    content_hash: str,
) -> Dict[str, Any]:
    return {
        "evidenceId": evidence_id,
        "evidence_id": evidence_id,
        "contentHash": content_hash,
        "content_hash": content_hash,
        "quote": quote,
        "quoteDigest": HASH_A,
        "quote_digest": HASH_A,
        "verifiedAt": verified_at,
        "verified_at": verified_at,
        "quoteStatus": "verified",
        "quote_status": "verified",
    }


class HermesRecallProofPositiveTests(unittest.TestCase):
    def test_verified_quotes_clarification_and_living_blocks_pass_through(self) -> None:
        quote_a = "Pi checkpoint confirms the resume test count stays green."
        quote_b = "Hermes handoff preserved the outstanding task item."
        verified_quotes = [
            {
                "evidenceId": "ev_pi_checkpoint",
                "evidence_id": "ev_pi_checkpoint",
                "quote": quote_a,
                "verifiedAt": VERIFIED_AT_A,
                "verified_at": VERIFIED_AT_A,
            },
            {
                "evidenceId": "ev_pi_handoff",
                "evidence_id": "ev_pi_handoff",
                "quote": quote_b,
                "verifiedAt": VERIFIED_AT_B,
                "verified_at": VERIFIED_AT_B,
            },
        ]
        clarification = {
            "ambiguousTerms": ["checkpoint"],
            "candidateInterpretations": [
                {
                    "id": "interp:pi-resume",
                    "label": "Resume the Pi task from the verified checkpoint",
                    "scopeId": SCOPE_ID,
                }
            ],
        }
        living_blocks = {
            "schema": "cortex/p74-living-recall@1",
            "activeBlocks": [
                {
                    "blockId": "blk_pi_task_resume",
                    "scopeId": SCOPE_ID,
                    "slug": "pi-task-resume",
                    "heading": "Pi task resume",
                    "status": "active",
                    "text": "Resume the Pi task from evidence ev_pi_checkpoint.",
                    "supportIds": ["ev_pi_checkpoint"],
                    "invalidatedSupportIds": [],
                    "repairPaused": False,
                    "overlayApplied": False,
                }
            ],
            "withheldBlocks": [],
            "blockedBlocks": [],
            "wroteToStorage": False,
        }
        citations = [
            _make_citation("ev_pi_checkpoint", quote_a, VERIFIED_AT_A, HASH_A),
            _make_citation("ev_pi_handoff", quote_b, VERIFIED_AT_B, HASH_B),
        ]
        response: Dict[str, Any] = {
            "status": "ok",
            "scope": SCOPE_ID,
            "items": [
                {
                    "id": "bel_pi_task_resume",
                    "type": "belief",
                    "scopeId": SCOPE_ID,
                    "content": "Pi task resume is anchored to two verified quotes.",
                    "instruction": False,
                    "citations": citations,
                }
            ],
            "verifiedQuotes": copy.deepcopy(verified_quotes),
            "verified_quotes": copy.deepcopy(verified_quotes),
            "clarificationNeeded": copy.deepcopy(clarification),
            "clarification_needed": copy.deepcopy(clarification),
            "explanation": {
                "clarificationNeeded": copy.deepcopy(clarification),
                "clarification_needed": copy.deepcopy(clarification),
            },
            "livingBlocks": copy.deepcopy(living_blocks),
            "living_blocks": copy.deepcopy(living_blocks),
        }

        result = project_hermes_recall_proof(response)

        self.assertIsInstance(result, dict)
        self.assertEqual(P75_HERMES_PROOF_SCHEMA, "cortex/p75-hermes-proof@1")
        self.assertEqual(result.get("schema"), P75_HERMES_PROOF_SCHEMA)

        projected_quotes = _first_key(
            result, "verified_quotes", "verifiedQuotes", "quotes"
        )
        self.assertIsInstance(projected_quotes, list)
        self.assertGreaterEqual(len(projected_quotes), 2)
        for evidence_id, quote, verified_at in (
            ("ev_pi_checkpoint", quote_a, VERIFIED_AT_A),
            ("ev_pi_handoff", quote_b, VERIFIED_AT_B),
        ):
            matches = [
                entry for entry in projected_quotes if _entry_quote(entry) == quote
            ]
            self.assertTrue(
                matches, f"verified quote missing from projection: {quote!r}"
            )
            entry = matches[0]
            if isinstance(entry, Mapping):
                self.assertEqual(
                    _entry_field(entry, "evidence_id", "evidenceId"),
                    evidence_id,
                )
                self.assertEqual(
                    _entry_field(entry, "verified_at", "verifiedAt"),
                    verified_at,
                )
                status = _entry_field(
                    entry, "quote_status", "quoteStatus", "status"
                )
                if status is not None:
                    self.assertEqual(status, "verified")

        self.assertEqual(
            _first_key(result, "clarification_needed", "clarificationNeeded"),
            clarification,
        )
        self.assertEqual(
            _first_key(result, "living_blocks", "livingBlocks"),
            living_blocks,
        )

    def test_consented_writable_sync_with_valid_checkpoint(self) -> None:
        result = validate_hermes_consent_and_checkpoint(
            sync_turns=True,
            consent_granted=True,
            read_only=False,
            checkpoint_required=True,
            checkpoint_evidence_id="ev_pi_checkpoint",
        )

        self.assertIsInstance(result, dict)
        self.assertIs(result.get("sync_allowed"), True)
        self.assertIs(result.get("checkpoint_ok"), True)
        self.assertIs(result.get("block_compaction"), False)
        if "schema" in result:
            self.assertEqual(result["schema"], P75_HERMES_PROOF_SCHEMA)


if __name__ == "__main__":
    unittest.main()
