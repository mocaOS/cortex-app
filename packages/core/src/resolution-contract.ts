/**
 * Wave 52 — pure decision-resolution runtime contract (`cortex/resolution@1`, §4).
 *
 * Genuine runtime types and validation only:
 *  - canonical signed-content decision statement schema/helpers
 *    (`cortex/decision-statement@1`);
 *  - explicit versioned local authority policy lookup and bounds;
 *  - register/snapshot completeness proof evaluation (fail-closed);
 *  - state-specific `Resolution` runtime validation and exact-span quote check.
 *
 * Deterministic: reads no clock, does no I/O, touches no database and never
 * calls a model/provider. Test-only workshop data, signed-content fixtures,
 * synthetic approval proofs and the independent scenario oracle live in
 * `packages/core/test/resolution-contract-fixtures.ts`, so production core
 * never imports an oracle or exposes manufactured authority.
 */

import { canonicalize, sha256Hex } from "./crypto.ts";
import type { RecallVisibilityView } from "./source-filter.ts";
import {
  RESOLUTION_MISSING_FIELDS,
  RESOLUTION_REASONS,
  RESOLUTION_SCHEMA,
  RESOLUTION_STATES,
  type IntegrityLevel,
  type Resolution,
  type ResolutionCoverage,
  type ResolutionMissingField,
  type ResolutionReason,
  type ResolutionRequest,
  type ResolutionState,
  type SourceRef,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Frozen constants
// ---------------------------------------------------------------------------

export const DECISION_STATEMENT_SCHEMA = "cortex/decision-statement@1" as const;
export type DecisionStatementSchema = typeof DECISION_STATEMENT_SCHEMA;

export const DECISION_ROLES = ["default", "request", "grant", "deny", "revoke"] as const;
export type DecisionRole = (typeof DECISION_ROLES)[number];

export const RESOLUTION_AUTHORITY_POLICY_SCHEMA =
  "cortex/resolution-authority-policy@1" as const;
export type ResolutionAuthorityPolicySchema = typeof RESOLUTION_AUTHORITY_POLICY_SCHEMA;

/** Wildcard subject permitted only on a setting-wide `default` statement. */
export const RESOLUTION_DEFAULT_SUBJECT = "*" as const;

/** §4.2 bounded lookup caps. */
export const RESOLUTION_MAX_RELEVANCE_POOL = 40;
export const RESOLUTION_MAX_REGISTER_EVENTS = 32;
export const RESOLUTION_MAX_REFERENCE_FOLLOWUPS = 4;

// ---------------------------------------------------------------------------
// Canonical signed-content decision statements
// ---------------------------------------------------------------------------

export interface DecisionStatementV1 {
  schema: DecisionStatementSchema;
  reference: string;
  role: DecisionRole;
  subject: string;
  setting: string;
  value?: string;
  unit?: string;
  target?: string;
  validAt: number;
  invalidAt?: number;
}

export interface DecisionBeliefPayloadInput {
  scopeId: string;
  kind: "fact" | "procedure";
  claimKey: string;
  content: string;
  derivedFrom: readonly string[];
  validAt?: number;
  invalidAt?: number;
  builderModel?: string;
  builderEndpoint?: string;
  integrity?: IntegrityLevel;
}

/** Mirrors the engine's signed belief payload preimage for new assertions. */
export function decisionBeliefPayloadHash(input: DecisionBeliefPayloadInput): string {
  return sha256Hex(
    canonicalize({
      scopeId: input.scopeId,
      kind: input.kind,
      claimKey: input.claimKey,
      content: input.content,
      derivedFrom: [...input.derivedFrom].sort(),
      validAt: input.validAt ?? null,
      invalidAt: input.invalidAt ?? null,
      builderModel: input.builderModel ?? null,
      builderEndpoint: input.builderEndpoint ?? null,
      ...(input.integrity !== undefined ? { integrity: input.integrity } : {}),
    }),
  );
}

export function decisionClaimKey(statement: Pick<DecisionStatementV1, "subject" | "setting">): string {
  return `${statement.subject}#${statement.setting}`;
}

export function decisionContent(statement: DecisionStatementV1): string {
  return canonicalize(statement);
}

export function decisionContentHash(statement: DecisionStatementV1): string {
  return sha256Hex(decisionContent(statement));
}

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

export function decisionStatementIssues(statement: unknown): string[] {
  if (!isRecord(statement)) return ["statement_not_object"];
  const issues: string[] = [];
  if (statement.schema !== DECISION_STATEMENT_SCHEMA) issues.push("statement_schema_invalid");
  const role = statement.role;
  if (typeof role !== "string" || !(DECISION_ROLES as readonly string[]).includes(role)) {
    issues.push("statement_role_invalid");
  }
  const reference = statement.reference;
  const subject = statement.subject;
  const setting = statement.setting;
  if (!isNonEmptyString(reference)) issues.push("statement_reference_missing");
  if (!isNonEmptyString(subject)) issues.push("statement_subject_missing");
  if (!isNonEmptyString(setting)) issues.push("statement_setting_missing");
  if (
    subject === RESOLUTION_DEFAULT_SUBJECT &&
    role !== "default"
  ) {
    issues.push("statement_wildcard_subject_only_for_default");
  }
  const value = statement.value;
  const unit = statement.unit;
  if (value !== undefined && !isNonEmptyString(value)) issues.push("statement_value_invalid");
  if (unit !== undefined && !isNonEmptyString(unit)) issues.push("statement_unit_invalid");
  if (unit !== undefined && value === undefined) issues.push("statement_unit_without_value");
  if ((role === "default" || role === "grant") && value === undefined) {
    issues.push("statement_value_required");
  }
  const target = statement.target;
  if (role === "deny" || role === "revoke") {
    if (!isNonEmptyString(target)) issues.push("statement_target_required");
    if (isNonEmptyString(target) && target === reference) issues.push("statement_target_self");
  } else if (role === "grant") {
    if (target !== undefined && !isNonEmptyString(target)) issues.push("statement_target_invalid");
    if (isNonEmptyString(target) && target === reference) issues.push("statement_target_self");
  } else if (target !== undefined) {
    issues.push("statement_target_not_allowed");
  }
  const validAt = statement.validAt;
  if (!isFiniteInt(validAt)) issues.push("statement_valid_at_invalid");
  const invalidAt = statement.invalidAt;
  if (invalidAt !== undefined) {
    if (!isFiniteInt(invalidAt)) issues.push("statement_invalid_at_invalid");
    else if (isFiniteInt(validAt) && invalidAt <= validAt) {
      issues.push("statement_interval_invalid");
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Authority policy and completeness proofs
// ---------------------------------------------------------------------------

export interface ResolutionSettingPolicy {
  setting: string;
  /** Scopes permitted to hold a signed default rule for this setting. */
  defaultSourceScopes: string[];
  /** Scopes permitted to answer complete register/snapshot lookups. */
  registerSourceScopes: string[];
  /** Scopes permitted to hold request/grant/deny/revoke decision records. */
  decisionScopes: string[];
  /** Authorized human/curator decision makers for this setting. */
  decisionMakerPrincipalIds: string[];
  /** General-rule subjects answerable from the policy source without personal register coverage. */
  generalDefaultSubjects?: string[];
  /** Optional authoritative subject alias map: alias -> canonical identity. */
  subjectAliases?: Record<string, string>;
}

export interface ResolutionAuthorityPolicy {
  schema: ResolutionAuthorityPolicySchema;
  revision: string;
  /** Half-open local-policy validity interval `[effectiveFrom, effectiveTo)`. */
  effectiveFrom: number;
  effectiveTo?: number;
  issuedAt: number;
  settings: ResolutionSettingPolicy[];
}

export interface RegisterCoverageProof {
  method: "register";
  scopeId: string;
  revision: string;
  subject: string;
  setting: string;
  asOfValid: number;
  lookup: "exhaustive_allowed";
  authorized: boolean;
  consistent: boolean;
  exhaustive: boolean;
  truncated: boolean;
  overflowed: boolean;
  partialSync: boolean;
  stale: boolean;
  missingFeeds: boolean;
  unresolvedGaps: boolean;
  scopeRestricted: boolean;
  filteredRequiredRecords: boolean;
  changedSince: boolean;
  matchingEvents: number;
}

export interface SnapshotCoverageProof {
  method: "snapshot";
  scopeId: string;
  revision: string;
  subject: string;
  setting: string;
  asOfValid: number;
  signed: boolean;
  authorized: boolean;
  /** Half-open covered interval `[coveredFrom, coveredTo)`. */
  coveredFrom: number;
  coveredTo: number;
  truncated: boolean;
  overflowed: boolean;
  partialSync: boolean;
  stale: boolean;
  missingFeeds: boolean;
  unresolvedGaps: boolean;
  scopeRestricted: boolean;
  filteredRequiredRecords: boolean;
  changedSince: boolean;
}

export type ResolutionCoverageProof = RegisterCoverageProof | SnapshotCoverageProof;

export const COVERAGE_FAILURES = [
  "missing_revision",
  "unauthorized_source",
  "unsigned_snapshot",
  "outside_covered_interval",
  "subject_mismatch",
  "setting_mismatch",
  "instant_mismatch",
  "inconsistent_lookup",
  "incomplete_register",
  "truncated",
  "overflow",
  "partial_sync",
  "stale",
  "missing_feeds",
  "unresolved_gap",
  "scope_restriction",
  "filtered_required_record",
  "changed_since_snapshot",
] as const;
export type CoverageFailure = (typeof COVERAGE_FAILURES)[number];

export interface CoverageEvaluation {
  complete: boolean;
  failures: CoverageFailure[];
  missing: ResolutionMissingField[];
  coverage?: ResolutionCoverage;
}

export function coverageProofFailures(
  proof: ResolutionCoverageProof,
  request: ResolutionRequest,
  asOfValid: number,
): CoverageFailure[] {
  const failures: CoverageFailure[] = [];
  const add = (failure: CoverageFailure): void => {
    if (!failures.includes(failure)) failures.push(failure);
  };
  if (!isNonEmptyString(proof.revision)) add("missing_revision");
  if (!proof.authorized) add("unauthorized_source");
  if (proof.subject !== request.subject) add("subject_mismatch");
  if (proof.setting !== request.setting) add("setting_mismatch");
  if (proof.asOfValid !== asOfValid) add("instant_mismatch");
  if (proof.truncated) add("truncated");
  if (proof.overflowed) add("overflow");
  if (proof.partialSync) add("partial_sync");
  if (proof.stale) add("stale");
  if (proof.missingFeeds) add("missing_feeds");
  if (proof.unresolvedGaps) add("unresolved_gap");
  if (proof.scopeRestricted) add("scope_restriction");
  if (proof.filteredRequiredRecords) add("filtered_required_record");
  if (proof.changedSince) add("changed_since_snapshot");
  if (proof.method === "register") {
    if (proof.lookup !== "exhaustive_allowed") add("inconsistent_lookup");
    if (!proof.consistent || !proof.exhaustive) add("incomplete_register");
    if (proof.matchingEvents > RESOLUTION_MAX_REGISTER_EVENTS) add("overflow");
  } else {
    if (!proof.signed) add("unsigned_snapshot");
    if (!(proof.coveredFrom <= asOfValid && asOfValid < proof.coveredTo)) {
      add("outside_covered_interval");
    }
  }
  return failures;
}

export function evaluateCoverageProof(
  proof: ResolutionCoverageProof,
  request: ResolutionRequest,
  asOfValid: number,
): CoverageEvaluation {
  const failures = coverageProofFailures(proof, request, asOfValid);
  if (failures.length > 0) {
    return { complete: false, failures, missing: ["coverage"] };
  }
  return {
    complete: true,
    failures: [],
    missing: [],
    coverage: { method: proof.method, revision: proof.revision },
  };
}

// ---------------------------------------------------------------------------
// Authority policy and signed-content consistency
// ---------------------------------------------------------------------------

/** Policy effective at a recorded UTC instant; overlapping revisions are ambiguous. */
export function effectiveAuthorityPolicy(
  policies: readonly ResolutionAuthorityPolicy[],
  asOfRecorded: number,
): ResolutionAuthorityPolicy | undefined {
  const effective = policies.filter(
    (policy) =>
      policy.schema === RESOLUTION_AUTHORITY_POLICY_SCHEMA &&
      policy.effectiveFrom <= asOfRecorded &&
      (policy.effectiveTo === undefined || asOfRecorded < policy.effectiveTo),
  );
  return effective.length === 1 ? effective[0] : undefined;
}

export function authoritySetting(
  policy: ResolutionAuthorityPolicy,
  setting: string,
): ResolutionSettingPolicy | undefined {
  return policy.settings.find((entry) => entry.setting === setting);
}

export function validateDecisionStatement(statement: unknown): string[] {
  return decisionStatementIssues(statement);
}

/** Exact-span check: a decisive quote must occur verbatim on its live parent. */
export function decisionQuoteOccursOnParent(parentContent: string, quote: string): boolean {
  return quote.length > 0 && parentContent.includes(quote);
}

// ---------------------------------------------------------------------------
// `Resolution` structural and state-specific constraints (§4.3)
// ---------------------------------------------------------------------------

export type ResolutionAction = "answer" | "clarify" | "review" | "withhold";

export const RESOLUTION_STATE_REASONS: Readonly<
  Record<ResolutionState, readonly ResolutionReason[]>
> = {
  supported: ["authorized_grant", "applicable_default"],
  partial: ["missing_support", "ambiguous_subject", "incomplete_coverage", "budget"],
  contested: ["conflict"],
  unknown: ["missing_support", "incomplete_coverage", "budget"],
};

export function actionForResolutionState(state: ResolutionState): ResolutionAction {
  switch (state) {
    case "supported":
      return "answer";
    case "partial":
      return "clarify";
    case "contested":
      return "review";
    case "unknown":
      return "withhold";
  }
}

function sourceRefIssues(ref: unknown, label: string): string[] {
  if (!isRecord(ref)) return [`${label}_not_object`];
  const issues: string[] = [];
  if (!isNonEmptyString(ref.scopeId)) issues.push(`${label}_scope_missing`);
  if (!isNonEmptyString(ref.evidenceId)) issues.push(`${label}_evidence_missing`);
  if (!isSha256Hex(ref.contentHash)) issues.push(`${label}_content_hash_invalid`);
  if (!isNonEmptyString(ref.quote)) issues.push(`${label}_quote_missing`);
  if (ref.locator !== undefined) {
    if (!isRecord(ref.locator) || !isNonEmptyString(ref.locator.kind)) {
      issues.push(`${label}_locator_invalid`);
    }
  }
  if (ref.beliefId !== undefined && !isNonEmptyString(ref.beliefId)) {
    issues.push(`${label}_belief_id_invalid`);
  }
  if (ref.approvalAuditHash !== undefined && !isSha256Hex(ref.approvalAuditHash)) {
    issues.push(`${label}_approval_audit_hash_invalid`);
  }
  return issues;
}

function conclusionIssues(value: unknown): string[] {
  if (!isRecord(value)) return ["conclusion_not_object"];
  const issues: string[] = [];
  if (!isNonEmptyString(value.value)) issues.push("conclusion_value_missing");
  if (value.unit !== undefined && !isNonEmptyString(value.unit)) issues.push("conclusion_unit_invalid");
  const validAt = value.validAt;
  const invalidAt = value.invalidAt;
  if (validAt !== undefined && !isFiniteInt(validAt)) issues.push("conclusion_valid_at_invalid");
  if (invalidAt !== undefined && !isFiniteInt(invalidAt)) issues.push("conclusion_invalid_at_invalid");
  if (isFiniteInt(validAt) && isFiniteInt(invalidAt) && invalidAt <= validAt) {
    issues.push("conclusion_interval_invalid");
  }
  return issues;
}


/**
 * Verify a returned resolution stays inside the shared recall visibility view
 * (eligible evidence/belief ids, allowed scopes and pinned envelope clocks).
 */
export function resolutionVisibilityIssues(
  resolution: Resolution,
  visibility: RecallVisibilityView,
  allowedScopes?: readonly string[],
): string[] {
  const issues: string[] = [];
  const allowed = allowedScopes !== undefined ? new Set(allowedScopes) : undefined;
  const checkRef = (
    ref: SourceRef,
    kind: "basis" | "alternative",
  ): void => {
    if (!isNonEmptyString(ref.quote)) issues.push(`${kind}_quote_missing`);
    if (!isNonEmptyString(ref.contentHash)) issues.push(`${kind}_content_hash_missing`);
    if (allowed !== undefined && !allowed.has(ref.scopeId)) {
      issues.push(`${kind}_scope_not_allowed`);
    }
    if (
      visibility.eligibleEvidenceIds !== undefined &&
      !visibility.eligibleEvidenceIds.has(ref.evidenceId)
    ) {
      issues.push(`${kind}_evidence_not_eligible`);
    }
    if (
      ref.beliefId !== undefined &&
      visibility.eligibleBeliefIds !== undefined &&
      !visibility.eligibleBeliefIds.has(ref.beliefId)
    ) {
      issues.push(`${kind}_belief_not_eligible`);
    }
  };
  for (const ref of Array.isArray(resolution.basis) ? resolution.basis : []) {
    checkRef(ref, "basis");
  }
  for (const ref of Array.isArray(resolution.alternatives) ? resolution.alternatives : []) {
    checkRef(ref, "alternative");
  }
  if (
    visibility.asOfValid !== undefined &&
    resolution.asOfValid !== visibility.asOfValid
  ) {
    issues.push("as_of_valid_mismatch");
  }
  if (
    visibility.asOfRecorded !== undefined &&
    resolution.asOfRecorded !== visibility.asOfRecorded
  ) {
    issues.push("as_of_recorded_mismatch");
  }
  return issues;
}

/**
 * Runtime structural validation of a `Resolution` payload. Empty array means
 * the state-specific §4.3 constraints hold; otherwise stable issue codes name
 * every violation.
 */
export function validateResolution(value: unknown): string[] {
  if (!isRecord(value)) return ["resolution_not_object"];
  const issues: string[] = [];
  if (value.schema !== RESOLUTION_SCHEMA) issues.push("schema_invalid");
  const state = value.state;
  const reason = value.reason;
  const validState =
    typeof state === "string" && (RESOLUTION_STATES as readonly string[]).includes(state);
  const validReason =
    typeof reason === "string" && (RESOLUTION_REASONS as readonly string[]).includes(reason);
  if (!validState) issues.push("state_invalid");
  if (!validReason) issues.push("reason_invalid");
  if (!isFiniteInt(value.asOfValid)) issues.push("as_of_valid_invalid");
  if (!isFiniteInt(value.asOfRecorded)) issues.push("as_of_recorded_invalid");
  if (!isNonEmptyString(value.policyRevision)) issues.push("policy_revision_missing");
  if (value.instruction !== false) issues.push("instruction_must_be_false");
  if (validState && validReason) {
    const allowed = RESOLUTION_STATE_REASONS[state as ResolutionState];
    if (!allowed.includes(reason as ResolutionReason)) issues.push("reason_state_mismatch");
  }
  const hasCoverage = value.coverage !== undefined && value.coverage !== null;
  if (hasCoverage) {
    if (!isRecord(value.coverage)) issues.push("coverage_not_object");
    else {
      if (value.coverage.method !== "register" && value.coverage.method !== "snapshot") {
        issues.push("coverage_method_invalid");
      }
      if (!isNonEmptyString(value.coverage.revision)) issues.push("coverage_revision_missing");
    }
  }
  if (!Array.isArray(value.basis)) issues.push("basis_not_array");
  else {
    value.basis.forEach((ref, index) => {
      issues.push(...sourceRefIssues(ref, `basis_${index}`));
    });
  }
  if (!Array.isArray(value.alternatives)) issues.push("alternatives_not_array");
  else {
    value.alternatives.forEach((ref, index) => {
      issues.push(...sourceRefIssues(ref, `alternatives_${index}`));
    });
  }
  if (!Array.isArray(value.missing)) issues.push("missing_not_array");
  else {
    const seen = new Set<string>();
    for (const entry of value.missing) {
      if (typeof entry !== "string") issues.push("missing_entry_invalid");
      else {
        if (!(RESOLUTION_MISSING_FIELDS as readonly string[]).includes(entry)) {
          issues.push(`missing_not_allowed:${entry}`);
        }
        if (seen.has(entry)) issues.push(`missing_duplicate:${entry}`);
        seen.add(entry);
      }
    }
  }
  const hasConclusion = value.conclusion !== undefined && value.conclusion !== null;
  if (hasConclusion) issues.push(...conclusionIssues(value.conclusion));
  const basisLength = Array.isArray(value.basis) ? value.basis.length : 0;
  const alternativesLength = Array.isArray(value.alternatives) ? value.alternatives.length : 0;
  const missingList = Array.isArray(value.missing)
    ? value.missing.filter((entry): entry is string => typeof entry === "string")
    : [];
  if (validState) {
    if (state === "supported") {
      if (!hasConclusion) issues.push("supported_requires_conclusion");
      if (basisLength === 0) issues.push("supported_requires_basis");
      if (!hasCoverage) issues.push("supported_requires_coverage");
      if (missingList.length > 0) issues.push("supported_missing_not_empty");
      if (reason === "authorized_grant") {
        const hasReceipt =
          Array.isArray(value.basis) &&
          value.basis.some(
            (ref) => isRecord(ref) && isSha256Hex(ref.approvalAuditHash),
          );
        if (!hasReceipt) issues.push("authorized_grant_requires_approval_receipt");
      }
    } else if (state === "partial") {
      if (hasConclusion) issues.push("partial_must_not_conclude");
      if (Array.isArray(value.missing) && missingList.length === 0) {
        issues.push("partial_requires_missing_field");
      }
      if (reason === "ambiguous_subject" && !missingList.includes("subject")) {
        issues.push("ambiguous_subject_requires_subject_missing");
      }
      if (reason === "incomplete_coverage" && !missingList.includes("coverage")) {
        issues.push("incomplete_coverage_requires_coverage_missing");
      }
    } else if (state === "contested") {
      if (hasConclusion) issues.push("contested_must_not_conclude");
      if (alternativesLength < 2) issues.push("contested_requires_two_alternatives");
      if (missingList.length > 0) issues.push("contested_missing_not_empty");
    } else if (state === "unknown") {
      if (hasConclusion) issues.push("unknown_must_not_conclude");
      if (basisLength > 0) issues.push("unknown_basis_not_empty");
      if (alternativesLength > 0) issues.push("unknown_alternatives_not_empty");
    }
  }
  return issues;
}
