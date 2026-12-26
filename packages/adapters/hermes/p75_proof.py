"""Hermes recall proof projection and consent/checkpoint validation.

Stdlib-only helpers that preserve verified recall quotes, clarification
metadata and living blocks in provider output, and evaluate whether automatic
turn sync and pre-compression checkpoints are permitted.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

P75_HERMES_PROOF_SCHEMA = "cortex/p75-hermes-proof@1"


def _first_non_none(source: Mapping[str, Any], keys: tuple[str, ...]) -> Any:
    for key in keys:
        if key in source and source.get(key) is not None:
            return source.get(key)
    return None


def _clarification_needed(source: Mapping[str, Any]) -> Any:
    value = _first_non_none(source, ("clarification_needed", "clarificationNeeded"))
    if value is not None:
        return value
    explanation = source.get("explanation")
    if isinstance(explanation, Mapping):
        return _first_non_none(
            explanation, ("clarificationNeeded", "clarification_needed")
        )
    return None


def _verified_quotes(source: Mapping[str, Any]) -> list[dict[str, Any]]:
    quotes: list[dict[str, Any]] = []
    raw_items = source.get("items")
    if not isinstance(raw_items, (list, tuple)):
        return quotes
    for item in raw_items:
        if not isinstance(item, Mapping):
            continue
        raw_citations = item.get("citations")
        if not isinstance(raw_citations, (list, tuple)):
            continue
        for citation in raw_citations:
            if not isinstance(citation, Mapping):
                continue
            quote = citation.get("quote")
            if not isinstance(quote, str) or not quote.strip():
                continue
            evidence_id = _first_non_none(citation, ("evidence_id", "evidenceId"))
            if evidence_id is None:
                evidence_id = ""
            elif not isinstance(evidence_id, str):
                evidence_id = str(evidence_id)
            verified_at = _first_non_none(citation, ("verified_at", "verifiedAt"))
            quotes.append(
                {
                    "evidence_id": evidence_id,
                    "quote": quote,
                    "verified_at": verified_at,
                }
            )
    return quotes


def project_hermes_recall_proof(response: dict) -> dict:
    """Project a Hermes recall response onto the canonical proof fields."""

    source: Mapping[str, Any] = response if isinstance(response, Mapping) else {}
    raw_items = source.get("items")
    raw_status = source.get("status")
    status = str(raw_status).strip().lower() if raw_status is not None else ""
    if not status:
        has_items = isinstance(raw_items, (list, tuple)) and len(raw_items) > 0
        status = "ok" if has_items else "nothing_known"
    return {
        "schema": P75_HERMES_PROOF_SCHEMA,
        "status": status,
        "clarification_needed": _clarification_needed(source),
        "living_blocks": _first_non_none(source, ("living_blocks", "livingBlocks")),
        "verified_quotes": _verified_quotes(source),
    }


def validate_hermes_consent_and_checkpoint(
    *,
    sync_turns: bool,
    consent_granted: bool,
    read_only: bool,
    checkpoint_required: bool,
    checkpoint_evidence_id: str | None,
) -> dict:
    """Evaluate automatic transcript sync and checkpoint compaction gates."""

    reasons: list[str] = []
    sync_allowed = (
        sync_turns is True and consent_granted is True and not read_only
    )
    if sync_turns is not True:
        reasons.append("sync_turns_disabled")
    if consent_granted is not True:
        reasons.append("consent_not_granted")
    if read_only:
        reasons.append("read_only")

    checkpoint_ok = True
    block_compaction = False
    if checkpoint_required is True:
        has_checkpoint_evidence = bool(
            checkpoint_evidence_id is not None
            and str(checkpoint_evidence_id).strip()
        )
        if read_only or not has_checkpoint_evidence:
            checkpoint_ok = False
            block_compaction = True
            if read_only:
                reasons.append("checkpoint_blocked_read_only")
            if not has_checkpoint_evidence:
                reasons.append("checkpoint_evidence_missing")

    return {
        "schema": P75_HERMES_PROOF_SCHEMA,
        "sync_allowed": sync_allowed,
        "checkpoint_ok": checkpoint_ok,
        "block_compaction": block_compaction,
        "reasons": reasons,
    }
