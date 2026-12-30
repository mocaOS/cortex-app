"""Typed wire shapes for the opt-in ``cortex/resolution@1`` contract.

Zero-dependency (stdlib ``typing`` only) mirror of the camelCase JSON keys.
"""

from __future__ import annotations

from typing import Any, Dict, List, Optional, TypedDict


class ResolutionRequest(TypedDict, total=False):
    subject: str
    setting: str
    options: Dict[str, Any]
    ablation: Dict[str, bool]
    deadlineAt: int
    projectId: str
    ambiguousSubject: bool
    aliases: Dict[str, str]


class ResolutionCapability(TypedDict):
    schema: str
    supported: bool


class ResolutionUnsupported(TypedDict):
    schema: str
    status: str
    feature: str
    supportedSchemas: List[str]
    instruction: bool


class ResolutionSourceRef(TypedDict, total=False):
    scopeId: str
    evidenceId: str
    contentHash: str
    quote: str
    beliefId: str
    approvalAuditHash: str


class ResolutionConclusion(TypedDict, total=False):
    value: str
    unit: str
    validAt: int
    invalidAt: int


class ResolutionCoverage(TypedDict):
    method: str
    revision: str


class Resolution(TypedDict, total=False):
    schema: str
    state: str
    reason: str
    asOfValid: int
    asOfRecorded: int
    policyRevision: str
    coverage: ResolutionCoverage
    basis: List[ResolutionSourceRef]
    alternatives: List[ResolutionSourceRef]
    missing: List[str]
    conclusion: ResolutionConclusion
    instruction: bool


# ---------------------------------------------------------------------------
# Wave 105 cited answer session shapes (camelCase wire mirror)
# ---------------------------------------------------------------------------

from typing import Literal  # noqa: E402


class AnswerSourceLocator(TypedDict, total=False):
    unit: Literal["utf8_byte"]
    start: int
    end: int


class AnswerSourceRef(TypedDict, total=False):
    ref: str
    scopeId: str
    evidenceId: str
    revision: str
    quote: str
    locator: AnswerSourceLocator
    validAt: float
    recordedAt: float
    sourceUri: str
    contentHash: str


class AnswerClaim(TypedDict):
    text: str
    support: List[str]


class AnswerCalls(TypedDict):
    recall: int
    composition: int


AnswerOutcome = Literal["supported", "partial", "clarify", "contested", "unknown"]
AnswerStopReason = Literal[
    "covered",
    "repeated_support",
    "missing_authority",
    "contested",
    "no_gain",
    "deadline",
    "cancelled",
    "budget_exhausted",
    "unsupported_capability",
    "invalid_generation",
]


class CortexAnswer(TypedDict, total=False):
    schema: str
    instruction: bool
    outcome: AnswerOutcome
    stop: AnswerStopReason
    claims: List[AnswerClaim]
    sources: List[AnswerSourceRef]
    missing: List[str]
    calls: AnswerCalls
    clarification: str
    alternatives: List[AnswerClaim]


class AnswerPlanStep(TypedDict):
    query: str
    missingFact: str


class AnswerPlannerState(TypedDict, total=False):
    query: str
    missing: List[str]
    seenSupportIds: Any
    prevSupportDigest: Optional[str]
    currentSupportDigest: str
    followUpsUsed: int
    maxFollowUps: int
    deadlineMs: float
    nowMs: float
    aborted: bool


class AnswerReaderInput(TypedDict, total=False):
    query: str
    sources: List[AnswerSourceRef]
    missing: List[str]
    signal: Any


class AnswerReaderResult(TypedDict, total=False):
    claims: List[AnswerClaim]
    outcome: AnswerOutcome
    missing: List[str]
    alternatives: List[AnswerClaim]
    clarification: str
    sources: List[AnswerSourceRef]
