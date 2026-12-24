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
