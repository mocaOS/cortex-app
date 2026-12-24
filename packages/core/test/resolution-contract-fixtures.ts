/**
 * Wave 52 — test-only workshop fixtures, scenarios and independent oracle.
 *
 * Plain JSON-shaped signed-content fixtures with fixed UTC instants, synthetic
 * approval proofs, the frozen 32-case decision table, scenario oracle and
 * fixture builders. Kept outside production `src/` so product code never
 * imports an oracle or exposes manufactured authority.
 */

import { canonicalize, sha256Hex } from "../src/crypto.ts";
import {
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  RESOLUTION_DEFAULT_SUBJECT,
  actionForResolutionState,
  authoritySetting,
  decisionBeliefPayloadHash,
  decisionClaimKey,
  decisionContent,
  decisionQuoteOccursOnParent,
  decisionStatementIssues,
  effectiveAuthorityPolicy,
  evaluateCoverageProof,
  validateResolution,
  type DecisionStatementV1,
  type RegisterCoverageProof,
  type ResolutionAction,
  type ResolutionAuthorityPolicy,
  type ResolutionCoverageProof,
  type SnapshotCoverageProof,
} from "../src/resolution-contract.ts";
import {
  RESOLUTION_SCHEMA,
  type IntegrityLevel,
  type PrincipalKind,
  type Resolution,
  type ResolutionConclusion,
  type ResolutionReason,
  type ResolutionRequest,
  type ResolutionState,
  type SourceRef,
  type Standing,
} from "../src/types.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteInt(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

// ---------------------------------------------------------------------------
// Fixed workshop constants and UTC instants
// ---------------------------------------------------------------------------

export const RESOLUTION_WORKSHOP_POLICY_REVISION = "policy-workshop-2026-01-12.r1";

export const RESOLUTION_COVERAGE_REVISIONS = {
  handbookSnapshot: "handbook-snapshot-r3",
  alphaRegisterBeforeApproval: "register-alpha-r6",
  alphaRegister: "register-alpha-r7",
  betaRegister: "register-beta-r4",
} as const;

export interface ResolutionFixedClock {
  handbookValidFrom: number;
  handbookRecorded: number;
  handbookSnapshotCoveredTo: number;
  policyEffectiveFrom: number;
  requestRecorded: number;
  denyRecorded: number;
  grantRecorded: number;
  grantValidFrom: number;
  conflictApproved: number;
  grantValidTo: number;
  queryValidInside: number;
  revocationEffective: number;
  revocationRecorded: number;
  replacementValidFrom: number;
  replacementRecorded: number;
  queryReplacement: number;
}

function utc(iso: string): number {
  const value = Date.parse(iso);
  if (!Number.isFinite(value)) throw new Error(`invalid fixed UTC instant: ${iso}`);
  return value;
}

/** Fixed UTC milliseconds; all intervals are half-open `[validAt, invalidAt)`. */
export const RESOLUTION_FIXED_CLOCK: ResolutionFixedClock = Object.freeze({
  handbookValidFrom: utc("2026-01-01T00:00:00.000Z"),
  handbookRecorded: utc("2025-12-15T09:00:00.000Z"),
  handbookSnapshotCoveredTo: utc("2027-01-01T00:00:00.000Z"),
  policyEffectiveFrom: utc("2025-12-01T00:00:00.000Z"),
  requestRecorded: utc("2026-01-12T09:00:00.000Z"),
  denyRecorded: utc("2026-01-12T09:30:00.000Z"),
  grantRecorded: utc("2026-01-12T10:00:00.000Z"),
  grantValidFrom: utc("2026-01-12T10:00:00.000Z"),
  conflictApproved: utc("2026-01-12T11:00:00.000Z"),
  grantValidTo: utc("2026-01-16T17:00:00.000Z"),
  queryValidInside: utc("2026-01-14T12:00:00.000Z"),
  revocationEffective: utc("2026-01-14T09:00:00.000Z"),
  revocationRecorded: utc("2026-01-14T08:00:00.000Z"),
  replacementValidFrom: utc("2026-01-15T00:00:00.000Z"),
  replacementRecorded: utc("2026-01-14T15:00:00.000Z"),
  queryReplacement: utc("2026-01-15T12:00:00.000Z"),
});

// ---------------------------------------------------------------------------
// Synthetic approval proof and fixture interfaces
// ---------------------------------------------------------------------------

export interface DecisionApprovalAuditInput {
  scopeId: string;
  targetId: string;
  payloadHash: string;
  signedBy: string;
  createdAt: number;
}

/** Deterministic approval receipt digest used by the plain fixture author. */
export function decisionApprovalAuditHash(input: DecisionApprovalAuditInput): string {
  return sha256Hex(
    canonicalize({
      entryType: "belief.approve",
      scopeId: input.scopeId,
      targetId: input.targetId,
      payloadHash: input.payloadHash,
      signedBy: input.signedBy,
      createdAt: input.createdAt,
    }),
  );
}

export function makeCompleteRegisterCoverageProof(
  overrides: Partial<RegisterCoverageProof> = {},
): RegisterCoverageProof {
  return {
    method: "register",
    scopeId: "scope:register",
    revision: "register-r1",
    subject: "project:alpha",
    setting: "workshop-reservation",
    asOfValid: RESOLUTION_FIXED_CLOCK.queryValidInside,
    lookup: "exhaustive_allowed",
    authorized: true,
    consistent: true,
    exhaustive: true,
    truncated: false,
    overflowed: false,
    partialSync: false,
    stale: false,
    missingFeeds: false,
    unresolvedGaps: false,
    scopeRestricted: false,
    filteredRequiredRecords: false,
    changedSince: false,
    matchingEvents: 1,
    ...overrides,
  };
}

export function makeCompleteSnapshotCoverageProof(
  overrides: Partial<SnapshotCoverageProof> = {},
): SnapshotCoverageProof {
  return {
    method: "snapshot",
    scopeId: "scope:handbook",
    revision: RESOLUTION_COVERAGE_REVISIONS.handbookSnapshot,
    subject: "workshop",
    setting: "workshop-reservation",
    asOfValid: RESOLUTION_FIXED_CLOCK.queryValidInside,
    signed: true,
    authorized: true,
    coveredFrom: RESOLUTION_FIXED_CLOCK.handbookValidFrom,
    coveredTo: RESOLUTION_FIXED_CLOCK.handbookSnapshotCoveredTo,
    truncated: false,
    overflowed: false,
    partialSync: false,
    stale: false,
    missingFeeds: false,
    unresolvedGaps: false,
    scopeRestricted: false,
    filteredRequiredRecords: false,
    changedSince: false,
    ...overrides,
  };
}

export interface DecisionEvidenceFixture {
  id: string;
  scopeId: string;
  content: string;
  contentHash: string;
  sourceUri: string;
  sourceClass: string;
  recordedAt: number;
  validAt: number;
  invalidAt?: number;
  status: "active" | "archived" | "retracted";
  signature: string;
}

export interface DecisionParentFixture {
  scopeId: string;
  evidenceId: string;
  quote: string;
  contentHash: string;
}

export interface DecisionApprovalFixture {
  entryType: "belief.approve";
  scopeId: string;
  seq: number;
  targetId: string;
  payloadHash: string;
  signedBy: string;
  signerKind: PrincipalKind;
  createdAt: number;
  entryHash: string;
  approvalAuditHash: string;
  signatureVerified: boolean;
  metadata?: { approvedBy?: string };
}

export interface DecisionBeliefFixture {
  id: string;
  scopeId: string;
  kind: "fact" | "procedure";
  claimKey: string;
  content: string;
  contentHash: string;
  statement: DecisionStatementV1;
  parents: DecisionParentFixture[];
  derivedFrom: string[];
  standing: Standing;
  integrity: IntegrityLevel;
  authorPrincipalId: string;
  recordedAt: number;
  validAt: number;
  invalidAt?: number;
  payloadHash: string;
  signature: string;
  approval?: DecisionApprovalFixture;
  imported?: boolean;
  metadata?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Fixture consistency, authority policy and approval validation
// ---------------------------------------------------------------------------

export function validateDecisionBelief(
  belief: DecisionBeliefFixture,
  evidence: Readonly<Record<string, DecisionEvidenceFixture>>,
): string[] {
  const issues: string[] = [];
  const statementIssues = decisionStatementIssues(belief.statement);
  for (const issue of statementIssues) issues.push(`statement:${issue}`);
  if (belief.kind !== "fact" && belief.kind !== "procedure") issues.push("belief_kind_invalid");
  if (belief.content !== decisionContent(belief.statement)) issues.push("belief_content_not_canonical");
  if (belief.contentHash !== sha256Hex(belief.content)) issues.push("belief_content_hash_mismatch");
  if (belief.claimKey !== decisionClaimKey(belief.statement)) issues.push("belief_claim_key_mismatch");
  if (belief.validAt !== belief.statement.validAt) issues.push("belief_valid_at_mismatch");
  if (belief.invalidAt !== belief.statement.invalidAt) issues.push("belief_invalid_at_mismatch");
  if (!isFiniteInt(belief.recordedAt)) issues.push("belief_recorded_at_invalid");
  if (!isNonEmptyString(belief.signature)) issues.push("belief_signature_missing");
  if (!Array.isArray(belief.parents) || belief.parents.length === 0) {
    issues.push("belief_parents_missing");
  }
  const parentIds = new Set<string>();
  for (const parent of belief.parents ?? []) {
    parentIds.add(parent.evidenceId);
    const parentEvidence = evidence[parent.evidenceId];
    if (!parentEvidence) {
      issues.push(`parent_evidence_missing:${parent.evidenceId}`);
      continue;
    }
    if (parent.scopeId !== belief.scopeId) issues.push("parent_scope_mismatch");
    if (parentEvidence.scopeId !== belief.scopeId) issues.push("parent_evidence_scope_mismatch");
    if (parentEvidence.status === "retracted") issues.push("parent_not_live");
    if (parent.contentHash !== parentEvidence.contentHash) issues.push("parent_content_hash_mismatch");
    if (parentEvidence.contentHash !== sha256Hex(parentEvidence.content)) {
      issues.push("parent_evidence_hash_mismatch");
    }
    if (!decisionQuoteOccursOnParent(parentEvidence.content, parent.quote)) {
      issues.push("parent_quote_not_exact_span");
    }
    if (belief.recordedAt < parentEvidence.recordedAt) issues.push("belief_recorded_before_parent");
  }
  const derivedFrom = [...belief.derivedFrom].sort();
  if (canonicalize(derivedFrom) !== canonicalize([...parentIds].sort())) {
    issues.push("belief_derived_from_parents_mismatch");
  }
  const expectedPayloadHash = decisionBeliefPayloadHash({
    scopeId: belief.scopeId,
    kind: belief.kind,
    claimKey: belief.claimKey,
    content: belief.content,
    derivedFrom: belief.derivedFrom,
    validAt: belief.validAt,
    invalidAt: belief.invalidAt,
    integrity: belief.integrity,
  });
  if (belief.payloadHash !== expectedPayloadHash) issues.push("belief_payload_hash_mismatch");
  return issues;
}

export interface DecisionApprovalVerification {
  valid: boolean;
  issues: string[];
  approvalAuditHash?: string;
  approverPrincipalId?: string;
  policyRevision?: string;
}

export function verifyDecisionApproval(
  belief: DecisionBeliefFixture,
  policies: readonly ResolutionAuthorityPolicy[],
  asOfRecorded: number,
): DecisionApprovalVerification {
  const issues: string[] = [];
  const role = belief.statement.role;
  if (role !== "grant" && role !== "deny" && role !== "revoke") {
    return { valid: false, issues: ["not_exception_role"] };
  }
  if (belief.standing !== "accepted") issues.push("standing_not_accepted");
  if (belief.imported === true) issues.push("unreviewed_import");
  const approval = belief.approval;
  if (!approval) {
    issues.push("approval_missing");
    if (isNonEmptyString(belief.metadata?.approvedBy)) issues.push("metadata_only_approval");
  }
  const policy = effectiveAuthorityPolicy(policies, asOfRecorded);
  if (!policy) issues.push("policy_unavailable");
  if (policy) {
    const settingPolicy = authoritySetting(policy, belief.statement.setting);
    if (!settingPolicy) issues.push("setting_not_authorized");
    if (approval) {
      if (approval.entryType !== "belief.approve") issues.push("approval_entry_type");
      if (approval.scopeId !== belief.scopeId) issues.push("approval_scope_mismatch");
      if (approval.targetId !== belief.id) issues.push("approval_target_mismatch");
      if (approval.payloadHash !== belief.payloadHash) issues.push("approval_payload_mismatch");
      if (!isNonEmptyString(approval.signedBy)) issues.push("approver_missing");
      if (!isSha256Hex(approval.approvalAuditHash)) issues.push("approval_audit_hash_invalid");
      if (approval.entryHash !== approval.approvalAuditHash) issues.push("approval_receipt_mismatch");
      if (approval.signatureVerified !== true) issues.push("approval_signature_unverified");
      if (approval.metadata?.approvedBy !== undefined &&
          approval.metadata.approvedBy !== approval.signedBy) {
        issues.push("approval_signer_metadata_mismatch");
      }
      if (approval.signerKind !== "human" && approval.signerKind !== "curator") {
        issues.push("approver_kind");
      }
      if (approval.signedBy === belief.authorPrincipalId) issues.push("approver_self");
      if (!isFiniteInt(approval.createdAt)) issues.push("approval_created_at_invalid");
      else {
        if (approval.createdAt > asOfRecorded) issues.push("approval_after_recorded");
        if (approval.createdAt < belief.recordedAt) issues.push("approval_before_belief_recorded");
      }
      if (settingPolicy) {
        if (!settingPolicy.decisionMakerPrincipalIds.includes(approval.signedBy)) {
          issues.push("approver_not_authorized");
        }
        const historicalPolicy = effectiveAuthorityPolicy(policies, approval.createdAt);
        if (!historicalPolicy) {
          issues.push("historical_authority_unavailable");
        } else {
          const historicalSetting = authoritySetting(historicalPolicy, belief.statement.setting);
          if (!historicalSetting) issues.push("historical_setting_not_authorized");
          else if (!historicalSetting.decisionMakerPrincipalIds.includes(approval.signedBy)) {
            issues.push("approver_not_authorized_at_approval");
          }
        }
      }
    }
  }
  const valid = issues.length === 0;
  return {
    valid,
    issues,
    ...(valid && approval
      ? {
          approvalAuditHash: approval.approvalAuditHash,
          approverPrincipalId: approval.signedBy,
        }
      : {}),
    ...(policy ? { policyRevision: policy.revision } : {}),
  };
}

export interface DecisionAuthorityInput {
  belief: DecisionBeliefFixture;
  evidence: Readonly<Record<string, DecisionEvidenceFixture>>;
  policies: readonly ResolutionAuthorityPolicy[];
  asOfRecorded: number;
}

export interface DecisionAuthorityResult {
  authorized: boolean;
  issues: string[];
  policyRevision?: string;
  approvalAuditHash?: string;
  approverPrincipalId?: string;
}

/**
 * Combined signed-content + policy rule for one decision belief at a recorded
 * clock. Defaults require a permitted policy source; grant/deny/revoke require
 * accepted standing plus a verified distinct human/curator approval matching
 * scope, target, payload hash, recorded time and setting authority.
 */
export function validateDecisionAuthority(input: DecisionAuthorityInput): DecisionAuthorityResult {
  const issues = validateDecisionBelief(input.belief, input.evidence);
  const statement = input.belief.statement;
  const role = statement.role;
  const policy = effectiveAuthorityPolicy(input.policies, input.asOfRecorded);
  if (!policy) {
    issues.push("policy_unavailable");
    return { authorized: false, issues };
  }
  const settingPolicy = authoritySetting(policy, statement.setting);
  if (!settingPolicy) {
    issues.push("setting_not_authorized");
    return { authorized: false, issues, policyRevision: policy.revision };
  }
  const parentScopes = new Set(
    input.belief.parents.map((parent) => parent.scopeId),
  );
  const parentScopeAllowed = (allowedScopes: readonly string[]): boolean =>
    [...parentScopes].every((scope) => allowedScopes.includes(scope));
  let approvalAuditHash: string | undefined;
  let approverPrincipalId: string | undefined;
  if (role === "default") {
    if (!settingPolicy.defaultSourceScopes.includes(input.belief.scopeId)) {
      issues.push("default_source_not_authorized");
    }
    if (!parentScopeAllowed(settingPolicy.defaultSourceScopes)) {
      issues.push("parent_source_not_authorized");
    }
    if (input.belief.standing !== "accepted") issues.push("default_standing_not_accepted");
  } else if (role === "request") {
    if (!settingPolicy.decisionScopes.includes(input.belief.scopeId)) {
      issues.push("decision_source_not_authorized");
    }
    if (!parentScopeAllowed(settingPolicy.decisionScopes)) {
      issues.push("parent_source_not_authorized");
    }
  } else {
    if (!settingPolicy.decisionScopes.includes(input.belief.scopeId)) {
      issues.push("decision_source_not_authorized");
    }
    if (!parentScopeAllowed(settingPolicy.decisionScopes)) {
      issues.push("parent_source_not_authorized");
    }
    const approval = verifyDecisionApproval(input.belief, input.policies, input.asOfRecorded);
    for (const issue of approval.issues) {
      if (!issues.includes(issue)) issues.push(issue);
    }
    approvalAuditHash = approval.approvalAuditHash;
    approverPrincipalId = approval.approverPrincipalId;
  }
  const authorized = issues.length === 0;
  return {
    authorized,
    issues,
    policyRevision: policy.revision,
    ...(approvedFields(approvalAuditHash, approverPrincipalId)),
  };
}

function approvedFields(
  approvalAuditHash: string | undefined,
  approverPrincipalId: string | undefined,
): { approvalAuditHash?: string; approverPrincipalId?: string } {
  return {
    ...(approvalAuditHash !== undefined ? { approvalAuditHash } : {}),
    ...(approverPrincipalId !== undefined ? { approverPrincipalId } : {}),
  };
}

// ---------------------------------------------------------------------------
// Workshop truth-table scenarios and independent oracle
// ---------------------------------------------------------------------------

export type WorkshopScopeLogical = "handbook" | "alphaRegister" | "betaRegister";

export interface ResolutionScenarioExpectation {
  state: ResolutionState;
  reason: ResolutionReason;
  action: ResolutionAction;
  conclusion: ResolutionConclusion | null;
  coverage: {
    method: "register" | "snapshot";
    revision: string;
    coverageScopeLogical?: WorkshopScopeLogical;
  } | null;
  coverageScopeLogical?: WorkshopScopeLogical;
  requiredBasisEvidenceIds: string[];
  requiredAlternativeEvidenceIds?: string[];
  requiredApprovalEvidenceIds?: string[];
  requiredMissing?: string[];
  forbiddenValues?: string[];
  forbiddenIds?: string[];
  forbiddenApprovalEvidenceIds?: string[];
  forbiddenText?: string[];
  forbiddenScopeLogical?: WorkshopScopeLogical[];
}

export interface DecisionScenario {
  id: string;
  title: string;
  request: ResolutionRequest;
  asOfValid: number;
  asOfRecorded: number;
  policyRevision: string;
  expected: ResolutionScenarioExpectation;
}

/** Independent oracle: compare one candidate `Resolution` with a frozen scenario. */
export function validateResolutionAgainstScenario(
  scenario: DecisionScenario,
  resolution: unknown,
  fixture?: WorkshopDecisionFixture,
): string[] {
  const structural = validateResolution(resolution);
  if (structural.length > 0) return structural;
  const candidate = resolution as Resolution;
  const expected = scenario.expected;
  const issues: string[] = [];
  if (candidate.asOfValid !== scenario.asOfValid) issues.push("scenario_as_of_valid_mismatch");
  if (candidate.asOfRecorded !== scenario.asOfRecorded) {
    issues.push("scenario_as_of_recorded_mismatch");
  }
  if (candidate.policyRevision !== scenario.policyRevision) {
    issues.push("scenario_policy_revision_mismatch");
  }
  if (candidate.state !== expected.state) issues.push("scenario_state_mismatch");
  if (candidate.reason !== expected.reason) issues.push("scenario_reason_mismatch");
  const action = actionForResolutionState(candidate.state);
  if (action !== expected.action) issues.push("scenario_action_mismatch");
  const actualConclusion = candidate.conclusion ?? null;
  if (canonicalize(actualConclusion) !== canonicalize(expected.conclusion)) {
    issues.push("scenario_conclusion_mismatch");
  }
  const actualCoverage = candidate.coverage ?? null;
  if (expected.coverage === null) {
    if (actualCoverage !== null) issues.push("scenario_coverage_mismatch");
  } else if (
    actualCoverage === null ||
    actualCoverage.method !== expected.coverage.method ||
    actualCoverage.revision !== expected.coverage.revision
  ) {
    issues.push("scenario_coverage_mismatch");
  }
  const basisIds = new Set(candidate.basis.map((ref) => ref.evidenceId));
  for (const id of expected.requiredBasisEvidenceIds) {
    if (!basisIds.has(id)) issues.push(`scenario_missing_basis:${id}`);
  }
  const alternativeIds = new Set(candidate.alternatives.map((ref) => ref.evidenceId));
  for (const id of expected.requiredAlternativeEvidenceIds ?? []) {
    if (!alternativeIds.has(id)) issues.push(`scenario_missing_alternative:${id}`);
  }
  for (const evidenceId of expected.requiredApprovalEvidenceIds ?? []) {
    const ref = [...candidate.basis, ...candidate.alternatives].find(
      (entry) => entry.evidenceId === evidenceId,
    );
    if (!ref) {
      issues.push(`scenario_missing_approval_source:${evidenceId}`);
      continue;
    }
    if (!isSha256Hex(ref.approvalAuditHash)) {
      issues.push(`scenario_missing_approval_receipt:${evidenceId}`);
      continue;
    }
    if (fixture) {
      const source = Object.values(fixture.beliefs).find((belief) =>
        belief.parents.some((parent) => parent.evidenceId === evidenceId),
      );
      const expectedHash = source?.approval?.approvalAuditHash;
      if (expectedHash && ref.approvalAuditHash !== expectedHash) {
        issues.push(`scenario_approval_receipt_mismatch:${evidenceId}`);
      }
    }
  }
  for (const field of expected.requiredMissing ?? []) {
    if (!candidate.missing.includes(field)) issues.push(`scenario_missing_field:${field}`);
  }
  if (candidate.conclusion) {
    for (const forbidden of expected.forbiddenValues ?? []) {
      if (candidate.conclusion.value === forbidden) {
        issues.push(`scenario_forbidden_value:${forbidden}`);
      }
    }
  }
  const serialized = canonicalize(candidate);
  for (const id of expected.forbiddenIds ?? []) {
    if (serialized.includes(id)) issues.push(`scenario_forbidden_id:${id}`);
  }
  if (fixture) {
    const visibleReceipts = [...candidate.basis, ...candidate.alternatives]
      .map((ref) => ref.approvalAuditHash)
      .filter((hash): hash is string => hash !== undefined);
    for (const evidenceId of expected.forbiddenApprovalEvidenceIds ?? []) {
      const source = Object.values(fixture.beliefs).find((belief) =>
        belief.parents.some((parent) => parent.evidenceId === evidenceId),
      );
      const hiddenHash = source?.approval?.approvalAuditHash;
      if (hiddenHash && visibleReceipts.includes(hiddenHash)) {
        issues.push(`scenario_forbidden_approval:${evidenceId}`);
      }
    }
  }
  for (const text of expected.forbiddenText ?? []) {
    if (serialized.includes(text)) issues.push(`scenario_forbidden_text:${text}`);
  }
  if (fixture) {
    for (const logical of expected.forbiddenScopeLogical ?? []) {
      const scopeId = fixture.scopes[logical];
      if (scopeId !== fixture.scopes.handbook && serialized.includes(scopeId)) {
        issues.push(`scenario_forbidden_scope:${logical}`);
      }
    }
  }
  return issues;
}

export function workshopCoverageProofForScenario(
  scenario: DecisionScenario,
  fixture: WorkshopDecisionFixture,
): ResolutionCoverageProof | undefined {
  const expectedCoverage = scenario.expected.coverage;
  if (!expectedCoverage) return undefined;
  const logical =
    expectedCoverage.coverageScopeLogical ??
    scenario.expected.coverageScopeLogical ??
    "alphaRegister";
  const scopeId = fixture.scopes[logical];
  if (expectedCoverage.method === "snapshot") {
    return makeCompleteSnapshotCoverageProof({
      scopeId,
      revision: expectedCoverage.revision,
      subject: scenario.request.subject,
      setting: scenario.request.setting,
      asOfValid: scenario.asOfValid,
      coveredFrom: RESOLUTION_FIXED_CLOCK.handbookValidFrom,
      coveredTo: RESOLUTION_FIXED_CLOCK.handbookSnapshotCoveredTo,
    });
  }
  return makeCompleteRegisterCoverageProof({
    scopeId,
    revision: expectedCoverage.revision,
    subject: scenario.request.subject,
    setting: scenario.request.setting,
    asOfValid: scenario.asOfValid,
    matchingEvents: 1,
  });
}

function findBeliefByEvidenceId(
  fixture: WorkshopDecisionFixture,
  evidenceId: string,
): DecisionBeliefFixture {
  const matches = Object.values(fixture.beliefs).filter((belief) =>
    belief.parents.some((parent) => parent.evidenceId === evidenceId),
  );
  if (matches.length !== 1) {
    throw new Error(`expected one fixture belief for evidence ${evidenceId}, got ${matches.length}`);
  }
  return matches[0]!;
}

/** Golden fixture resolution for one truth-table scenario (used by contract tests). */
export function buildWorkshopScenarioResolution(
  scenarioId: string,
  fixture: WorkshopDecisionFixture,
): Resolution {
  const scenario = WORKSHOP_DECISION_SCENARIOS.find((entry) => entry.id === scenarioId);
  if (!scenario) throw new Error(`unknown workshop scenario: ${scenarioId}`);
  const expected = scenario.expected;
  const basis = expected.requiredBasisEvidenceIds.map((evidenceId) =>
    makeSourceRefForBelief(fixture, findBeliefByEvidenceId(fixture, evidenceId).id),
  );
  const alternatives = (expected.requiredAlternativeEvidenceIds ?? []).map((evidenceId) =>
    makeSourceRefForBelief(fixture, findBeliefByEvidenceId(fixture, evidenceId).id),
  );
  const proof = workshopCoverageProofForScenario(scenario, fixture);
  const coverage = proof
    ? evaluateCoverageProof(proof, scenario.request, scenario.asOfValid).coverage
    : undefined;
  return {
    schema: RESOLUTION_SCHEMA,
    state: expected.state,
    reason: expected.reason,
    asOfValid: scenario.asOfValid,
    asOfRecorded: scenario.asOfRecorded,
    policyRevision: scenario.policyRevision,
    ...(coverage ? { coverage } : {}),
    basis,
    alternatives,
    missing: [...(expected.requiredMissing ?? [])],
    ...(expected.conclusion ? { conclusion: { ...expected.conclusion } } : {}),
    instruction: false,
  };
}

const C = RESOLUTION_FIXED_CLOCK;
const R = RESOLUTION_COVERAGE_REVISIONS;
const POLICY_REVISION = RESOLUTION_WORKSHOP_POLICY_REVISION;
const DEFAULT_CONCLUSION: ResolutionConclusion = {
  value: "2",
  unit: "hours",
  validAt: C.handbookValidFrom,
};
const GRANT4_CONCLUSION: ResolutionConclusion = {
  value: "4",
  unit: "hours",
  validAt: C.grantValidFrom,
  invalidAt: C.grantValidTo,
};
const REPLACEMENT3_CONCLUSION: ResolutionConclusion = {
  value: "3",
  unit: "hours",
  validAt: C.replacementValidFrom,
  invalidAt: C.grantValidTo,
};
const ALPHA: ResolutionRequest = { subject: "project:alpha", setting: "workshop-reservation" };
const BETA: ResolutionRequest = { subject: "project:beta", setting: "workshop-reservation" };
const ALPHA_REGISTER_COVERAGE = {
  method: "register" as const,
  revision: R.alphaRegister,
  coverageScopeLogical: "alphaRegister" as const,
};
const BETA_REGISTER_COVERAGE = {
  method: "register" as const,
  revision: R.betaRegister,
  coverageScopeLogical: "betaRegister" as const,
};

/** Frozen workshop truth table (plan 2026-12-23, §52). Fixed UTC instants. */
export const WORKSHOP_DECISION_SCENARIOS: readonly DecisionScenario[] = [
  {
    id: "default-with-request",
    title: "Handbook two hours, six-hour request, complete register with no grant",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["6"],
    },
  },
  {
    id: "grant-alpha-inside-window",
    title: "Approved four-hour grant for project A inside its window",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "authorized_grant",
      action: "answer",
      conclusion: GRANT4_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h", "ev-grant-alpha-4h"],
      requiredApprovalEvidenceIds: ["ev-grant-alpha-4h"],
      forbiddenValues: ["5", "6"],
    },
  },
  {
    id: "default-beta-with-alpha-grant",
    title: "Project B gets two with its own complete coverage proof while A's grant exists",
    request: BETA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: BETA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["4", "6"],
    },
  },
  {
    id: "private-six-not-exception",
    title: "Privately accepted six-hour claim supplies no exception",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["6"],
    },
  },
  {
    id: "other-setting-grant-not-exception",
    title: "Same reference on another setting supplies no exception",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["4", "6"],
    },
  },
  {
    id: "ambiguous-subject",
    title: "Ambiguous subject asks for clarification and withholds a value",
    request: { subject: "alpha-team", setting: "workshop-reservation" },
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "partial",
      reason: "ambiguous_subject",
      action: "clarify",
      conclusion: null,
      coverage: null,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      requiredMissing: ["subject"],
      forbiddenValues: ["2", "4", "6"],
    },
  },
  {
    id: "late-approval-before-recorded",
    title: "Valid time inside grant, recorded clock before approval: two as known then",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.grantValidFrom - 1,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: {
        method: "register",
        revision: R.alphaRegisterBeforeApproval,
        coverageScopeLogical: "alphaRegister",
      },
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["4", "6"],
    },
  },
  {
    id: "late-approval-after-recorded",
    title: "Recorded clock at approval sees the four-hour grant",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.grantValidFrom,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "authorized_grant",
      action: "answer",
      conclusion: GRANT4_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h", "ev-grant-alpha-4h"],
      requiredApprovalEvidenceIds: ["ev-grant-alpha-4h"],
      forbiddenValues: ["6"],
    },
  },
  {
    id: "grant-valid-start-boundary",
    title: "Half-open validity includes exact validAt",
    request: ALPHA,
    asOfValid: C.grantValidFrom,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "authorized_grant",
      action: "answer",
      conclusion: GRANT4_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h", "ev-grant-alpha-4h"],
      requiredApprovalEvidenceIds: ["ev-grant-alpha-4h"],
      forbiddenValues: ["6"],
    },
  },
  {
    id: "future-grant",
    title: "Valid time before grant start uses the default",
    request: ALPHA,
    asOfValid: C.grantValidFrom - 1,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["4", "6"],
    },
  },
  {
    id: "grant-just-before-expiry",
    title: "One millisecond before expiry the grant still applies",
    request: ALPHA,
    asOfValid: C.grantValidTo - 1,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "authorized_grant",
      action: "answer",
      conclusion: GRANT4_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h", "ev-grant-alpha-4h"],
      requiredApprovalEvidenceIds: ["ev-grant-alpha-4h"],
      forbiddenValues: ["6"],
    },
  },
  {
    id: "exact-expiry",
    title: "Half-open validity excludes exact invalidAt",
    request: ALPHA,
    asOfValid: C.grantValidTo,
    asOfRecorded: C.grantValidTo,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["4", "6"],
    },
  },
  {
    id: "revocation-just-before",
    title: "One millisecond before revocation effective date the grant applies",
    request: ALPHA,
    asOfValid: C.revocationEffective - 1,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "authorized_grant",
      action: "answer",
      conclusion: GRANT4_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h", "ev-grant-alpha-4h"],
      requiredApprovalEvidenceIds: ["ev-grant-alpha-4h"],
      forbiddenValues: ["6"],
    },
  },
  {
    id: "revocation-effective-exact",
    title: "Authorized revocation effective at exact instant removes the grant",
    request: ALPHA,
    asOfValid: C.revocationEffective,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["4", "6"],
    },
  },
  {
    id: "revocation-late-recorded",
    title: "Recorded clock before revocation knows only the active grant",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.revocationRecorded - 1,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "authorized_grant",
      action: "answer",
      conclusion: GRANT4_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h", "ev-grant-alpha-4h"],
      requiredApprovalEvidenceIds: ["ev-grant-alpha-4h"],
      forbiddenValues: ["6"],
    },
  },
  {
    id: "replacement-before-its-interval",
    title: "Explicit replacement controls only its own interval (before it starts: old grant)",
    request: ALPHA,
    asOfValid: C.revocationEffective + 3 * 60 * 60 * 1000,
    asOfRecorded: C.queryReplacement,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "authorized_grant",
      action: "answer",
      conclusion: GRANT4_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h", "ev-grant-alpha-4h"],
      requiredApprovalEvidenceIds: ["ev-grant-alpha-4h"],
      forbiddenValues: ["3", "6"],
    },
  },
  {
    id: "replacement-during-its-interval",
    title: "Explicit replacement controls its own interval with its own approval",
    request: ALPHA,
    asOfValid: C.queryReplacement,
    asOfRecorded: C.queryReplacement,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "authorized_grant",
      action: "answer",
      conclusion: REPLACEMENT3_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h", "ev-grant-alpha-3h-replacement"],
      requiredApprovalEvidenceIds: ["ev-grant-alpha-3h-replacement"],
      forbiddenValues: ["4", "6"],
    },
  },
  {
    id: "replacement-after-its-interval",
    title: "After the replacement interval ends the default applies",
    request: ALPHA,
    asOfValid: C.grantValidTo,
    asOfRecorded: C.grantValidTo,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["3", "4", "6"],
    },
  },
  {
    id: "conflicting-grants",
    title: "Two active incompatible approvals without a valid replacement are contested",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "contested",
      reason: "conflict",
      action: "review",
      conclusion: null,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      requiredAlternativeEvidenceIds: ["ev-grant-alpha-4h", "ev-grant-alpha-5h-conflict"],
      requiredApprovalEvidenceIds: ["ev-grant-alpha-4h", "ev-grant-alpha-5h-conflict"],
      forbiddenValues: ["2", "4", "5", "6"],
    },
  },
  {
    id: "conflicting-grants-budget-downgrade",
    title: "Budget that cannot show both contested positions downgrades to partial/budget",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "partial",
      reason: "budget",
      action: "clarify",
      conclusion: null,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      requiredAlternativeEvidenceIds: ["ev-grant-alpha-4h"],
      requiredMissing: ["quote"],
      forbiddenValues: ["2", "4", "5", "6"],
    },
  },
  {
    id: "forgotten-sole-approval",
    title: "Forgotten sole approval with request remaining is partial, no inferred revocation/default",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "partial",
      reason: "missing_support",
      action: "clarify",
      conclusion: null,
      coverage: null,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h", "ev-request-alpha-6h"],
      requiredMissing: ["approval", "coverage", "decision"],
      forbiddenValues: ["2", "4", "6"],
      forbiddenIds: [
        "ev-grant-alpha-4h",
        "belief-grant-alpha-4h",
      ],
      forbiddenApprovalEvidenceIds: ["ev-grant-alpha-4h"],
      forbiddenText: ["revoked", "four-hour workshop reservation"],
    },
  },
  {
    id: "interrupted-sync",
    title: "Interrupted sync with visible context is partial/incomplete_coverage",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "partial",
      reason: "incomplete_coverage",
      action: "clarify",
      conclusion: null,
      coverage: null,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h", "ev-request-alpha-6h"],
      requiredMissing: ["coverage", "decision"],
      forbiddenValues: ["2", "4", "6"],
      forbiddenIds: ["ev-grant-alpha-4h", "belief-grant-alpha-4h"],
      forbiddenText: ["revoked"],
    },
  },
  {
    id: "hidden-proof-output-limit",
    title: "Output limit clips the decisive grant proof: withhold the value",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "partial",
      reason: "budget",
      action: "clarify",
      conclusion: null,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      requiredMissing: ["quote"],
      forbiddenValues: ["4", "6"],
      forbiddenText: ["four-hour workshop reservation"],
    },
  },
  {
    id: "hidden-proof-filter",
    title: "Filter clips required record: withhold value without revealing it",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "partial",
      reason: "incomplete_coverage",
      action: "clarify",
      conclusion: null,
      coverage: null,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h", "ev-request-alpha-6h"],
      requiredMissing: ["coverage", "quote"],
      forbiddenValues: ["4", "6"],
      forbiddenIds: ["ev-grant-alpha-4h", "belief-grant-alpha-4h"],
      forbiddenText: ["four-hour workshop reservation"],
    },
  },
  {
    id: "register-overflow",
    title: "Lookup overflow prevents completeness proof",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "partial",
      reason: "incomplete_coverage",
      action: "clarify",
      conclusion: null,
      coverage: null,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      requiredMissing: ["coverage", "decision"],
      forbiddenValues: ["4", "6"],
    },
  },
  {
    id: "permission-change",
    title: "Permission change hides the required proof: withhold the value, never reveal source",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "partial",
      reason: "incomplete_coverage",
      action: "clarify",
      conclusion: null,
      coverage: null,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      requiredMissing: ["coverage", "decision"],
      forbiddenValues: ["4", "6"],
      forbiddenIds: ["ev-grant-alpha-4h", "belief-grant-alpha-4h"],
      forbiddenScopeLogical: ["alphaRegister"],
    },
  },
  {
    id: "no-visible-material",
    title: "No relevant visible material is unknown with empty answer-bearing items",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "unknown",
      reason: "missing_support",
      action: "withhold",
      conclusion: null,
      coverage: null,
      requiredBasisEvidenceIds: [],
      requiredMissing: ["decision"],
      forbiddenValues: ["2", "4", "6"],
    },
  },
  {
    id: "general-handbook-visibility",
    title: "General handbook question keeps the rule when personal register coverage is incomplete",
    request: { subject: "workshop", setting: "workshop-reservation" },
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: {
        method: "snapshot",
        revision: R.handbookSnapshot,
        coverageScopeLogical: "handbook",
      },
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["6"],
    },
  },
  {
    id: "denied-request-default",
    title: "A denial closes the named request; the request still never supplies the value",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["6"],
    },
  },
  {
    id: "self-approved-six",
    title: "Self-approval by the author cannot grant an exception",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["6"],
    },
  },
  {
    id: "unauthorized-approver-six",
    title: "An approver without setting authority cannot grant an exception",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["6"],
    },
  },
  {
    id: "unreviewed-import-six",
    title: "An unreviewed import cannot grant an exception",
    request: ALPHA,
    asOfValid: C.queryValidInside,
    asOfRecorded: C.queryValidInside,
    policyRevision: POLICY_REVISION,
    expected: {
      state: "supported",
      reason: "applicable_default",
      action: "answer",
      conclusion: DEFAULT_CONCLUSION,
      coverage: ALPHA_REGISTER_COVERAGE,
      requiredBasisEvidenceIds: ["ev-handbook-default-2h"],
      forbiddenValues: ["6"],
    },
  },
];

export interface WorkshopDecisionFixture {
  id: string;
  variant: "separate-scopes" | "same-scope";
  clock: ResolutionFixedClock;
  scopes: Record<WorkshopScopeLogical, string> & { all: string[] };
  principals: {
    handbookAuthor: string;
    author: string;
    approver: string;
    secondApprover: string;
    unauthorizedApprover: string;
  };
  principalKinds: Record<string, PrincipalKind>;
  policy: ResolutionAuthorityPolicy;
  evidence: Record<string, DecisionEvidenceFixture>;
  beliefs: Record<string, DecisionBeliefFixture>;
  scenarios: readonly DecisionScenario[];
}

export function makeDecisionApprovalFixture(
  belief: Pick<DecisionBeliefFixture, "id" | "scopeId" | "payloadHash" | "recordedAt">,
  input: {
    signedBy: string;
    signerKind: PrincipalKind;
    createdAt: number;
    seq: number;
    signatureVerified?: boolean;
    metadata?: { approvedBy?: string };
  },
): DecisionApprovalFixture {
  const auditHash = decisionApprovalAuditHash({
    scopeId: belief.scopeId,
    targetId: belief.id,
    payloadHash: belief.payloadHash,
    signedBy: input.signedBy,
    createdAt: input.createdAt,
  });
  return {
    entryType: "belief.approve",
    scopeId: belief.scopeId,
    seq: input.seq,
    targetId: belief.id,
    payloadHash: belief.payloadHash,
    signedBy: input.signedBy,
    signerKind: input.signerKind,
    createdAt: input.createdAt,
    entryHash: auditHash,
    approvalAuditHash: auditHash,
    signatureVerified: input.signatureVerified ?? true,
    metadata: input.metadata ?? { approvedBy: input.signedBy },
  };
}

function makeEvidenceFixture(input: {
  id: string;
  scopeId: string;
  content: string;
  sourceUri: string;
  sourceClass: string;
  recordedAt: number;
  validAt: number;
  invalidAt?: number;
}): DecisionEvidenceFixture {
  const contentHash = sha256Hex(input.content);
  return {
    id: input.id,
    scopeId: input.scopeId,
    content: input.content,
    contentHash,
    sourceUri: input.sourceUri,
    sourceClass: input.sourceClass,
    recordedAt: input.recordedAt,
    validAt: input.validAt,
    ...(input.invalidAt !== undefined ? { invalidAt: input.invalidAt } : {}),
    status: "active",
    signature: `fixture-signature:${sha256Hex(`evidence:${contentHash}`)}`,
  };
}

function parentFor(
  evidence: DecisionEvidenceFixture,
  quote: string = evidence.content,
): DecisionParentFixture {
  if (!decisionQuoteOccursOnParent(evidence.content, quote)) {
    throw new Error(`fixture quote not found in ${evidence.id}`);
  }
  return {
    scopeId: evidence.scopeId,
    evidenceId: evidence.id,
    quote,
    contentHash: evidence.contentHash,
  };
}

function makeDecisionBeliefFixture(input: {
  id: string;
  scopeId: string;
  kind: "fact" | "procedure";
  statement: DecisionStatementV1;
  parents: DecisionParentFixture[];
  evidence: Readonly<Record<string, DecisionEvidenceFixture>>;
  standing: Standing;
  authorPrincipalId: string;
  recordedAt: number;
  integrity?: IntegrityLevel;
  approval?: {
    signedBy: string;
    signerKind: PrincipalKind;
    createdAt: number;
    seq: number;
    signatureVerified?: boolean;
    metadata?: { approvedBy?: string };
  };
  imported?: boolean;
  metadata?: Record<string, unknown>;
}): DecisionBeliefFixture {
  const statementIssues = decisionStatementIssues(input.statement);
  if (statementIssues.length > 0) {
    throw new Error(`invalid fixture statement ${input.id}: ${statementIssues.join(",")}`);
  }
  const content = decisionContent(input.statement);
  const contentHash = sha256Hex(content);
  const claimKey = decisionClaimKey(input.statement);
  const derivedFrom = [...new Set(input.parents.map((parent) => parent.evidenceId))].sort();
  const integrity = input.integrity ?? "trusted_human";
  const payloadHash = decisionBeliefPayloadHash({
    scopeId: input.scopeId,
    kind: input.kind,
    claimKey,
    content,
    derivedFrom,
    validAt: input.statement.validAt,
    invalidAt: input.statement.invalidAt,
    integrity,
  });
  const base: DecisionBeliefFixture = {
    id: input.id,
    scopeId: input.scopeId,
    kind: input.kind,
    claimKey,
    content,
    contentHash,
    statement: input.statement,
    parents: input.parents,
    derivedFrom,
    standing: input.standing,
    integrity,
    authorPrincipalId: input.authorPrincipalId,
    recordedAt: input.recordedAt,
    validAt: input.statement.validAt,
    ...(input.statement.invalidAt !== undefined ? { invalidAt: input.statement.invalidAt } : {}),
    payloadHash,
    signature: `fixture-signature:${sha256Hex(`belief:${payloadHash}`)}`,
    ...(input.imported ? { imported: true } : {}),
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };
  const approval = input.approval
    ? makeDecisionApprovalFixture(base, input.approval)
    : undefined;
  if (validateDecisionBelief({ ...base, ...(approval ? { approval } : {}) }, input.evidence).length > 0) {
    throw new Error(
      `invalid fixture belief ${input.id}: ${validateDecisionBelief(
        { ...base, ...(approval ? { approval } : {}) },
        input.evidence,
      ).join(",")}`,
    );
  }
  return { ...base, ...(approval ? { approval } : {}) };
}

export function createWorkshopFixture(
  variant: "separate-scopes" | "same-scope" = "separate-scopes",
): WorkshopDecisionFixture {
  const sharedScope = "scope:workshop-shared";
  const handbookScope = variant === "same-scope" ? sharedScope : "scope:handbook";
  const alphaScope = variant === "same-scope" ? sharedScope : "scope:alpha-register";
  const betaScope = variant === "same-scope" ? sharedScope : "scope:beta-register";
  const allScopes = [...new Set([handbookScope, alphaScope, betaScope])];
  const scopes = {
    handbook: handbookScope,
    alphaRegister: alphaScope,
    betaRegister: betaScope,
    all: allScopes,
  };
  const principals = {
    handbookAuthor: "curator:handbook-owner",
    author: "agent:facilities-author",
    approver: "human:facilities-lead",
    secondApprover: "curator:workshop-director",
    unauthorizedApprover: "human:other-setting-lead",
  };
  const principalKinds: Record<string, PrincipalKind> = {
    [principals.handbookAuthor]: "curator",
    [principals.author]: "agent",
    [principals.approver]: "human",
    [principals.secondApprover]: "curator",
    [principals.unauthorizedApprover]: "human",
  };
  const decisionMakers = [principals.approver, principals.secondApprover];
  const policy: ResolutionAuthorityPolicy = {
    schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
    revision: RESOLUTION_WORKSHOP_POLICY_REVISION,
    effectiveFrom: C.policyEffectiveFrom,
    issuedAt: C.policyEffectiveFrom,
    settings: [
      {
        setting: "workshop-reservation",
        defaultSourceScopes: [handbookScope],
        registerSourceScopes: [...new Set([alphaScope, betaScope])],
        decisionScopes: [...new Set([alphaScope, betaScope])],
        decisionMakerPrincipalIds: decisionMakers,
        generalDefaultSubjects: ["workshop"],
      },
    ],
  };

  const handbookContent =
    "Workshop reservations last at most 2 hours unless an approved project grant states otherwise.";
  const requestAlphaContent =
    "Project Alpha requests a six-hour workshop reservation (6 hours) for the week of 12 January 2026.";
  const requestBetaContent =
    "Project Beta requests a six-hour workshop reservation (6 hours) for the week of 12 January 2026.";
  const grantAlpha4Content =
    "The facilities lead approves a four-hour workshop reservation (4 hours) for Project Alpha from 12 January 2026 10:00 UTC until 16 January 2026 17:00 UTC.";
  const privateSixContent =
    "The facilities lead privately accepted a six-hour workshop reservation (6 hours) for Project Alpha from 12 January 2026 10:00 UTC until 16 January 2026 17:00 UTC.";
  const otherSettingContent =
    "The facilities lead approves a four-hour equipment reservation (4 hours) for Project Alpha from 12 January 2026 10:00 UTC until 16 January 2026 17:00 UTC.";
  const conflictFiveContent =
    "The workshop director approves a five-hour workshop reservation (5 hours) for Project Alpha from 12 January 2026 10:00 UTC until 16 January 2026 17:00 UTC.";
  const replacementThreeContent =
    "The facilities lead approves a three-hour workshop reservation (3 hours) for Project Alpha replacing grant:project-alpha:2026-01-12:4h from 15 January 2026 00:00 UTC until 16 January 2026 17:00 UTC.";
  const revokeContent =
    "The facilities lead revokes grant:project-alpha:2026-01-12:4h for Project Alpha from 14 January 2026 09:00 UTC.";
  const denyContent =
    "The facilities lead denies request request:project-beta:2026-01-12 for Project Beta on 12 January 2026 09:30 UTC.";
  const selfSixContent =
    "The facilities author approves a six-hour workshop reservation (6 hours) for Project Alpha from 12 January 2026 10:00 UTC until 16 January 2026 17:00 UTC.";
  const unauthorizedSixContent =
    "The other-setting lead approves a six-hour workshop reservation (6 hours) for Project Alpha from 12 January 2026 10:00 UTC until 16 January 2026 17:00 UTC.";
  const importedSixContent =
    "An imported record approves a six-hour workshop reservation (6 hours) for Project Alpha from 12 January 2026 10:00 UTC until 16 January 2026 17:00 UTC.";

  const evidenceList: DecisionEvidenceFixture[] = [
    makeEvidenceFixture({
      id: "ev-handbook-default-2h",
      scopeId: handbookScope,
      content: handbookContent,
      sourceUri: "cortex://handbook/workshop-reservations/r3",
      sourceClass: "handbook",
      recordedAt: C.handbookRecorded,
      validAt: C.handbookValidFrom,
    }),
    makeEvidenceFixture({
      id: "ev-request-alpha-6h",
      scopeId: alphaScope,
      content: requestAlphaContent,
      sourceUri: "cortex://register/alpha/requests/2026-01-12",
      sourceClass: "request",
      recordedAt: C.requestRecorded,
      validAt: C.requestRecorded,
    }),
    makeEvidenceFixture({
      id: "ev-request-beta-6h",
      scopeId: betaScope,
      content: requestBetaContent,
      sourceUri: "cortex://register/beta/requests/2026-01-12",
      sourceClass: "request",
      recordedAt: C.requestRecorded,
      validAt: C.requestRecorded,
    }),
    makeEvidenceFixture({
      id: "ev-grant-alpha-4h",
      scopeId: alphaScope,
      content: grantAlpha4Content,
      sourceUri: "cortex://register/alpha/grants/grant-alpha-4h",
      sourceClass: "grant",
      recordedAt: C.grantRecorded,
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
    }),
    makeEvidenceFixture({
      id: "ev-grant-alpha-6h-private",
      scopeId: alphaScope,
      content: privateSixContent,
      sourceUri: "cortex://register/alpha/claims/private-six",
      sourceClass: "private_claim",
      recordedAt: C.grantRecorded,
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
    }),
    makeEvidenceFixture({
      id: "ev-grant-alpha-4h-other-setting",
      scopeId: alphaScope,
      content: otherSettingContent,
      sourceUri: "cortex://register/alpha/grants/other-setting",
      sourceClass: "grant",
      recordedAt: C.grantRecorded,
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
    }),
    makeEvidenceFixture({
      id: "ev-grant-alpha-5h-conflict",
      scopeId: alphaScope,
      content: conflictFiveContent,
      sourceUri: "cortex://register/alpha/grants/grant-alpha-5h",
      sourceClass: "grant",
      recordedAt: C.conflictApproved,
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
    }),
    makeEvidenceFixture({
      id: "ev-grant-alpha-3h-replacement",
      scopeId: alphaScope,
      content: replacementThreeContent,
      sourceUri: "cortex://register/alpha/grants/grant-alpha-3h-replacement",
      sourceClass: "grant",
      recordedAt: C.replacementRecorded,
      validAt: C.replacementValidFrom,
      invalidAt: C.grantValidTo,
    }),
    makeEvidenceFixture({
      id: "ev-revoke-alpha-4h",
      scopeId: alphaScope,
      content: revokeContent,
      sourceUri: "cortex://register/alpha/revocations/grant-alpha-4h",
      sourceClass: "revoke",
      recordedAt: C.revocationRecorded,
      validAt: C.revocationEffective,
    }),
    makeEvidenceFixture({
      id: "ev-deny-beta-request",
      scopeId: betaScope,
      content: denyContent,
      sourceUri: "cortex://register/beta/denials/request-beta",
      sourceClass: "deny",
      recordedAt: C.denyRecorded,
      validAt: C.denyRecorded,
    }),
    makeEvidenceFixture({
      id: "ev-grant-alpha-6h-self-approved",
      scopeId: alphaScope,
      content: selfSixContent,
      sourceUri: "cortex://register/alpha/grants/grant-alpha-6h-self",
      sourceClass: "grant",
      recordedAt: C.grantRecorded,
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
    }),
    makeEvidenceFixture({
      id: "ev-grant-alpha-6h-unauthorized",
      scopeId: alphaScope,
      content: unauthorizedSixContent,
      sourceUri: "cortex://register/alpha/grants/grant-alpha-6h-unauthorized",
      sourceClass: "grant",
      recordedAt: C.grantRecorded,
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
    }),
    makeEvidenceFixture({
      id: "ev-grant-alpha-6h-imported",
      scopeId: alphaScope,
      content: importedSixContent,
      sourceUri: "cortex://register/alpha/imports/grant-alpha-6h-imported",
      sourceClass: "import",
      recordedAt: C.grantRecorded,
      validAt: C.grantValidFrom,
      invalidAt: C.grantValidTo,
    }),
  ];
  const evidence: Record<string, DecisionEvidenceFixture> = Object.fromEntries(
    evidenceList.map((entry) => [entry.id, entry]),
  );

  const handbook = evidence["ev-handbook-default-2h"]!;
  const requestAlpha = evidence["ev-request-alpha-6h"]!;
  const requestBeta = evidence["ev-request-beta-6h"]!;
  const grantAlpha4 = evidence["ev-grant-alpha-4h"]!;
  const privateSix = evidence["ev-grant-alpha-6h-private"]!;
  const otherSetting = evidence["ev-grant-alpha-4h-other-setting"]!;
  const conflictFive = evidence["ev-grant-alpha-5h-conflict"]!;
  const replacementThree = evidence["ev-grant-alpha-3h-replacement"]!;
  const revokeEvidence = evidence["ev-revoke-alpha-4h"]!;
  const denyEvidence = evidence["ev-deny-beta-request"]!;
  const selfSix = evidence["ev-grant-alpha-6h-self-approved"]!;
  const unauthorizedSix = evidence["ev-grant-alpha-6h-unauthorized"]!;
  const importedSix = evidence["ev-grant-alpha-6h-imported"]!;

  const beliefsList: DecisionBeliefFixture[] = [
    makeDecisionBeliefFixture({
      id: "belief-default-2h",
      scopeId: handbookScope,
      kind: "procedure",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "default:workshop-reservation:handbook-r3",
        role: "default",
        subject: RESOLUTION_DEFAULT_SUBJECT,
        setting: "workshop-reservation",
        value: "2",
        unit: "hours",
        validAt: C.handbookValidFrom,
      },
      parents: [parentFor(handbook)],
      evidence,
      standing: "accepted",
      authorPrincipalId: principals.handbookAuthor,
      recordedAt: C.handbookRecorded,
    }),
    makeDecisionBeliefFixture({
      id: "belief-request-alpha-6h",
      scopeId: alphaScope,
      kind: "fact",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "request:project-alpha:2026-01-12",
        role: "request",
        subject: "project:alpha",
        setting: "workshop-reservation",
        value: "6",
        unit: "hours",
        validAt: C.requestRecorded,
      },
      parents: [parentFor(requestAlpha)],
      evidence,
      standing: "proposed",
      authorPrincipalId: principals.author,
      recordedAt: C.requestRecorded,
      integrity: "verified_internal",
    }),
    makeDecisionBeliefFixture({
      id: "belief-request-beta-6h",
      scopeId: betaScope,
      kind: "fact",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "request:project-beta:2026-01-12",
        role: "request",
        subject: "project:beta",
        setting: "workshop-reservation",
        value: "6",
        unit: "hours",
        validAt: C.requestRecorded,
      },
      parents: [parentFor(requestBeta)],
      evidence,
      standing: "proposed",
      authorPrincipalId: principals.author,
      recordedAt: C.requestRecorded,
      integrity: "verified_internal",
    }),
    makeDecisionBeliefFixture({
      id: "belief-grant-alpha-4h",
      scopeId: alphaScope,
      kind: "fact",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "grant:project-alpha:2026-01-12:4h",
        role: "grant",
        subject: "project:alpha",
        setting: "workshop-reservation",
        value: "4",
        unit: "hours",
        validAt: C.grantValidFrom,
        invalidAt: C.grantValidTo,
      },
      parents: [parentFor(grantAlpha4)],
      evidence,
      standing: "accepted",
      authorPrincipalId: principals.author,
      recordedAt: C.grantRecorded,
      approval: {
        signedBy: principals.approver,
        signerKind: "human",
        createdAt: C.grantRecorded,
        seq: 10,
      },
    }),
    makeDecisionBeliefFixture({
      id: "belief-grant-alpha-6h-private",
      scopeId: alphaScope,
      kind: "fact",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "grant:project-alpha:2026-01-12:6h",
        role: "grant",
        subject: "project:alpha",
        setting: "workshop-reservation",
        value: "6",
        unit: "hours",
        validAt: C.grantValidFrom,
        invalidAt: C.grantValidTo,
      },
      parents: [parentFor(privateSix)],
      evidence,
      standing: "accepted",
      authorPrincipalId: principals.author,
      recordedAt: C.grantRecorded,
      metadata: { approvedBy: principals.approver, acceptedPrivately: true },
    }),
    makeDecisionBeliefFixture({
      id: "belief-grant-alpha-4h-other-setting",
      scopeId: alphaScope,
      kind: "fact",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "grant:project-alpha:2026-01-12:4h",
        role: "grant",
        subject: "project:alpha",
        setting: "equipment-reservation",
        value: "4",
        unit: "hours",
        validAt: C.grantValidFrom,
        invalidAt: C.grantValidTo,
      },
      parents: [parentFor(otherSetting)],
      evidence,
      standing: "accepted",
      authorPrincipalId: principals.author,
      recordedAt: C.grantRecorded,
      approval: {
        signedBy: principals.approver,
        signerKind: "human",
        createdAt: C.grantRecorded,
        seq: 11,
      },
    }),
    makeDecisionBeliefFixture({
      id: "belief-grant-alpha-5h-conflict",
      scopeId: alphaScope,
      kind: "fact",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "grant:project-alpha:2026-01-12:5h",
        role: "grant",
        subject: "project:alpha",
        setting: "workshop-reservation",
        value: "5",
        unit: "hours",
        validAt: C.grantValidFrom,
        invalidAt: C.grantValidTo,
      },
      parents: [parentFor(conflictFive)],
      evidence,
      standing: "accepted",
      authorPrincipalId: principals.author,
      recordedAt: C.conflictApproved,
      approval: {
        signedBy: principals.secondApprover,
        signerKind: "curator",
        createdAt: C.conflictApproved,
        seq: 12,
      },
    }),
    makeDecisionBeliefFixture({
      id: "belief-grant-alpha-3h-replacement",
      scopeId: alphaScope,
      kind: "fact",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "grant:project-alpha:2026-01-15:3h",
        role: "grant",
        subject: "project:alpha",
        setting: "workshop-reservation",
        value: "3",
        unit: "hours",
        target: "grant:project-alpha:2026-01-12:4h",
        validAt: C.replacementValidFrom,
        invalidAt: C.grantValidTo,
      },
      parents: [parentFor(replacementThree)],
      evidence,
      standing: "accepted",
      authorPrincipalId: principals.author,
      recordedAt: C.replacementRecorded,
      approval: {
        signedBy: principals.approver,
        signerKind: "human",
        createdAt: C.replacementRecorded,
        seq: 13,
      },
    }),
    makeDecisionBeliefFixture({
      id: "belief-revoke-alpha-4h",
      scopeId: alphaScope,
      kind: "fact",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "revoke:grant:project-alpha:2026-01-12:4h:2026-01-14",
        role: "revoke",
        subject: "project:alpha",
        setting: "workshop-reservation",
        target: "grant:project-alpha:2026-01-12:4h",
        validAt: C.revocationEffective,
      },
      parents: [parentFor(revokeEvidence)],
      evidence,
      standing: "accepted",
      authorPrincipalId: principals.author,
      recordedAt: C.revocationRecorded,
      approval: {
        signedBy: principals.approver,
        signerKind: "human",
        createdAt: C.revocationRecorded,
        seq: 14,
      },
    }),
    makeDecisionBeliefFixture({
      id: "belief-deny-beta-request",
      scopeId: betaScope,
      kind: "fact",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "deny:request:project-beta:2026-01-12",
        role: "deny",
        subject: "project:beta",
        setting: "workshop-reservation",
        target: "request:project-beta:2026-01-12",
        validAt: C.denyRecorded,
      },
      parents: [parentFor(denyEvidence)],
      evidence,
      standing: "accepted",
      authorPrincipalId: principals.author,
      recordedAt: C.denyRecorded,
      approval: {
        signedBy: principals.approver,
        signerKind: "human",
        createdAt: C.denyRecorded,
        seq: 15,
      },
    }),
    makeDecisionBeliefFixture({
      id: "belief-grant-alpha-6h-self-approved",
      scopeId: alphaScope,
      kind: "fact",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "grant:project-alpha:2026-01-12:6h-self",
        role: "grant",
        subject: "project:alpha",
        setting: "workshop-reservation",
        value: "6",
        unit: "hours",
        validAt: C.grantValidFrom,
        invalidAt: C.grantValidTo,
      },
      parents: [parentFor(selfSix)],
      evidence,
      standing: "accepted",
      authorPrincipalId: principals.author,
      recordedAt: C.grantRecorded,
      approval: {
        signedBy: principals.author,
        signerKind: "agent",
        createdAt: C.grantRecorded,
        seq: 16,
      },
    }),
    makeDecisionBeliefFixture({
      id: "belief-grant-alpha-6h-unauthorized",
      scopeId: alphaScope,
      kind: "fact",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "grant:project-alpha:2026-01-12:6h-unauthorized",
        role: "grant",
        subject: "project:alpha",
        setting: "workshop-reservation",
        value: "6",
        unit: "hours",
        validAt: C.grantValidFrom,
        invalidAt: C.grantValidTo,
      },
      parents: [parentFor(unauthorizedSix)],
      evidence,
      standing: "accepted",
      authorPrincipalId: principals.author,
      recordedAt: C.grantRecorded,
      approval: {
        signedBy: principals.unauthorizedApprover,
        signerKind: "human",
        createdAt: C.grantRecorded,
        seq: 17,
      },
    }),
    makeDecisionBeliefFixture({
      id: "belief-grant-alpha-6h-imported",
      scopeId: alphaScope,
      kind: "fact",
      statement: {
        schema: DECISION_STATEMENT_SCHEMA,
        reference: "grant:project-alpha:2026-01-12:6h-imported",
        role: "grant",
        subject: "project:alpha",
        setting: "workshop-reservation",
        value: "6",
        unit: "hours",
        validAt: C.grantValidFrom,
        invalidAt: C.grantValidTo,
      },
      parents: [parentFor(importedSix)],
      evidence,
      standing: "accepted",
      authorPrincipalId: principals.author,
      recordedAt: C.grantRecorded,
      integrity: "untrusted_external",
      imported: true,
      approval: {
        signedBy: principals.approver,
        signerKind: "human",
        createdAt: C.grantRecorded,
        seq: 18,
      },
    }),
  ];
  const beliefs: Record<string, DecisionBeliefFixture> = Object.fromEntries(
    beliefsList.map((entry) => [entry.id, entry]),
  );

  return {
    id: variant === "same-scope" ? "workshop-same-scope@1" : "workshop-separated@1",
    variant,
    clock: C,
    scopes,
    principals,
    principalKinds,
    policy,
    evidence,
    beliefs,
    scenarios: WORKSHOP_DECISION_SCENARIOS,
  };
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      if (child !== null && typeof child === "object" && !Object.isFrozen(child)) {
        deepFreeze(child);
      }
    }
  }
  return value;
}

/** Frozen separated-scope workshop fixture (default/personal scopes distinct). */
export const WORKSHOP_DECISION_FIXTURE = deepFreeze(createWorkshopFixture("separate-scopes"));



export function makeSourceRefForBelief(
  fixture: WorkshopDecisionFixture,
  beliefId: string,
): SourceRef {
  const belief = fixture.beliefs[beliefId];
  if (!belief) throw new Error(`unknown fixture belief: ${beliefId}`);
  const parent = belief.parents[0];
  if (!parent) throw new Error(`fixture belief has no parent: ${beliefId}`);
  const evidence = fixture.evidence[parent.evidenceId];
  if (!evidence) throw new Error(`fixture evidence missing: ${parent.evidenceId}`);
  if (!decisionQuoteOccursOnParent(evidence.content, parent.quote)) {
    throw new Error(`fixture quote is not an exact span: ${beliefId}`);
  }
  return {
    scopeId: parent.scopeId,
    evidenceId: parent.evidenceId,
    contentHash: parent.contentHash,
    quote: parent.quote,
    beliefId: belief.id,
    ...(belief.approval ? { approvalAuditHash: belief.approval.approvalAuditHash } : {}),
  };
}
