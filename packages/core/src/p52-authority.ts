/**
 * Wave 52 (§4.1) — pure approval evidence adapter over existing signed audit
 * records.
 *
 * A decision statement's signed payload is only trustworthy as an exception
 * when an existing `belief.approve` audit record proves a distinct human or
 * curator, authorized for that setting at the recorded time, approved the
 * exact belief payload. This module verifies that evidence without storage,
 * clock, network, model or randomness:
 *
 *  - verifies the audit record preimage hash and Ed25519 signature using the
 *    canonical audit body (`seq`, scope, type, target, payload hash, previous
 *    hash, signer, recorded time) and the registered principal's public key;
 *  - requires exact payload hash equality with the accepted belief;
 *  - requires a human/curator approver distinct from the belief author;
 *  - requires the setting to be present in the versioned local policy and the
 *    signer to hold an active membership interval covering the approval time
 *    (and the pinned recorded clock when supplied);
 *  - treats audit and belief `metadata` as non-authoritative: only signed
 *    fields can establish approval.
 *
 * Half-open UTC millisecond intervals are used throughout:
 * `grantedAt <= t < revokedAt` (an absent `revokedAt` is open-ended).
 */

import { canonicalize, sha256Hex, verifySignature } from "./crypto.ts";

export const AUTHORITY_POLICY_SCHEMA = "cortex/authority-policy@1" as const;

export type DecisionRole = "default" | "request" | "grant" | "deny" | "revoke";

/** One decision-maker membership interval for a setting (UTC milliseconds). */
export interface AuthorityMembership {
  principalId: string;
  /** Start of membership, inclusive. */
  grantedAt: number;
  /** End of membership, exclusive. Absent means still active. */
  revokedAt?: number;
}

/** Explicit local authority rule for one decision setting. */
export interface SettingAuthority {
  /** Authorized source identifiers (for example scope or register ids). */
  sources: readonly string[];
  /** Authorized decision makers and their membership intervals. */
  decisionMakers: readonly AuthorityMembership[];
}

/** Versioned local authority policy pinned by a resolution request. */
export interface AuthorityPolicy {
  schema: typeof AUTHORITY_POLICY_SCHEMA;
  revision: string;
  settings: Readonly<Record<string, SettingAuthority>>;
}

/**
 * Signed fields of the belief being approved. A real `BeliefRecord` is
 * structurally assignable; `metadata` is never consulted for authorization.
 */
export interface ApprovalBeliefProjection {
  id: string;
  scopeId: string;
  payloadHash: string;
  authorPrincipalId: string;
  standing: string;
  kind?: string;
  /** Role reconstructed from signed decision content, when available. */
  role?: DecisionRole;
  /** Setting reconstructed from signed decision content, when available. */
  setting?: string;
  metadata?: Readonly<Record<string, unknown>>;
}

/** Structural subset of the existing audit log record (`AuditEntry`). */
export interface SignedAuditRecord {
  seq: number;
  scopeId: string;
  entryType: string;
  targetId?: string;
  payloadHash: string;
  prevHash: string;
  entryHash: string;
  signature: string;
  signedBy: string;
  createdAt: number;
  metadata?: Readonly<Record<string, unknown>>;
}

/** Structural subset of the principal registry row used for verification. */
export interface ApprovalPrincipal {
  principalId: string;
  kind: string;
  publicKeyPem: string;
  ownerPrincipalId?: string;
}

export interface ApprovalEvidenceInput {
  policy: AuthorityPolicy;
  setting: string;
  belief: ApprovalBeliefProjection;
  auditEntries: readonly SignedAuditRecord[];
  principals: readonly ApprovalPrincipal[];
  /**
   * Pinned recorded clock (UTC ms). When supplied, the approval must already
   * exist and the approver's membership must still be active at this instant.
   */
  asOfRecorded?: number;
}

export type ApprovalEvidenceReason =
  | "invalid_policy"
  | "setting_not_authorized"
  | "invalid_belief"
  | "setting_mismatch"
  | "role_does_not_require_approval"
  | "standing_not_accepted"
  | "invalid_clock"
  | "missing_approval"
  | "scope_mismatch"
  | "invalid_audit_record"
  | "unknown_signer"
  | "payload_hash_mismatch"
  | "approver_not_human_or_curator"
  | "self_approval"
  | "approval_after_clock"
  | "approver_not_authorized"
  | "membership_not_yet_granted"
  | "membership_revoked";

export interface VerifiedApprovalEvidence {
  ok: true;
  /** `SourceRef.approvalAuditHash` — the verified audit record's entry hash. */
  approvalAuditHash: string;
  approverPrincipalId: string;
  approverKind: "human" | "curator";
  authorPrincipalId: string;
  targetId: string;
  scopeId: string;
  setting: string;
  payloadHash: string;
  approvedAt: number;
  policyRevision: string;
}

export interface RejectedApprovalEvidence {
  ok: false;
  reason: ApprovalEvidenceReason;
}

export type ApprovalEvidenceResult =
  | VerifiedApprovalEvidence
  | RejectedApprovalEvidence;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const DECISION_ROLES: readonly DecisionRole[] = [
  "default",
  "request",
  "grant",
  "deny",
  "revoke",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function policyIsValid(policy: unknown): policy is AuthorityPolicy {
  if (!isRecord(policy)) return false;
  if (policy.schema !== AUTHORITY_POLICY_SCHEMA) return false;
  if (typeof policy.revision !== "string" || policy.revision.trim().length === 0) {
    return false;
  }
  if (!isRecord(policy.settings)) return false;
  for (const rule of Object.values(policy.settings)) {
    if (!isRecord(rule)) return false;
    if (
      !Array.isArray(rule.sources) ||
      !rule.sources.every((source) => isNonEmptyString(source))
    ) {
      return false;
    }
    if (!Array.isArray(rule.decisionMakers)) return false;
    for (const member of rule.decisionMakers) {
      if (!isRecord(member)) return false;
      if (!isNonEmptyString(member.principalId)) return false;
      if (!isFiniteMs(member.grantedAt)) return false;
      if (member.revokedAt !== undefined && !isFiniteMs(member.revokedAt)) return false;
    }
  }
  return true;
}

function reject(reason: ApprovalEvidenceReason): RejectedApprovalEvidence {
  return { ok: false, reason };
}

function lookupPrincipal(
  principals: readonly ApprovalPrincipal[],
  principalId: string,
): ApprovalPrincipal | undefined {
  let found: ApprovalPrincipal | undefined;
  for (const principal of principals) {
    if (!isRecord(principal)) continue;
    if (principal.principalId !== principalId) continue;
    if (found !== undefined) return undefined;
    found = principal;
  }
  return found;
}

type AuditVerification =
  | { ok: true; principal: ApprovalPrincipal }
  | { ok: false; reason: "invalid_audit_record" | "unknown_signer" };

function verifySignedAuditRecord(
  entry: SignedAuditRecord,
  principals: readonly ApprovalPrincipal[],
): AuditVerification {
  if (!isRecord(entry)) return { ok: false, reason: "invalid_audit_record" };
  if (!Number.isSafeInteger(entry.seq) || entry.seq <= 0) {
    return { ok: false, reason: "invalid_audit_record" };
  }
  if (!isNonEmptyString(entry.scopeId)) return { ok: false, reason: "invalid_audit_record" };
  if (!isNonEmptyString(entry.entryType)) return { ok: false, reason: "invalid_audit_record" };
  if (entry.targetId !== undefined && typeof entry.targetId !== "string") {
    return { ok: false, reason: "invalid_audit_record" };
  }
  if (!isNonEmptyString(entry.payloadHash)) return { ok: false, reason: "invalid_audit_record" };
  if (!isNonEmptyString(entry.prevHash)) return { ok: false, reason: "invalid_audit_record" };
  if (!isNonEmptyString(entry.entryHash)) return { ok: false, reason: "invalid_audit_record" };
  if (!isNonEmptyString(entry.signature)) return { ok: false, reason: "invalid_audit_record" };
  if (!isNonEmptyString(entry.signedBy)) return { ok: false, reason: "invalid_audit_record" };
  if (!isFiniteMs(entry.createdAt)) return { ok: false, reason: "invalid_audit_record" };

  const body = {
    seq: entry.seq,
    scopeId: entry.scopeId,
    entryType: entry.entryType,
    targetId: entry.targetId ?? null,
    payloadHash: entry.payloadHash,
    prevHash: entry.prevHash,
    signedBy: entry.signedBy,
    createdAt: entry.createdAt,
  };
  let expectedEntryHash: string;
  try {
    expectedEntryHash = sha256Hex(canonicalize(body));
  } catch {
    return { ok: false, reason: "invalid_audit_record" };
  }
  if (entry.entryHash !== expectedEntryHash) {
    return { ok: false, reason: "invalid_audit_record" };
  }

  const principal = lookupPrincipal(principals, entry.signedBy);
  if (!principal) return { ok: false, reason: "unknown_signer" };
  if (!isNonEmptyString(principal.publicKeyPem)) {
    return { ok: false, reason: "invalid_audit_record" };
  }
  if (!verifySignature(entry.entryHash, entry.signature, principal.publicKeyPem)) {
    return { ok: false, reason: "invalid_audit_record" };
  }
  return { ok: true, principal };
}

type MembershipState = "active" | "not_authorized" | "not_yet_granted" | "revoked";

function membershipStateAt(
  rule: SettingAuthority,
  principalId: string,
  at: number,
): MembershipState {
  const entries = rule.decisionMakers.filter((member) => member.principalId === principalId);
  if (entries.length === 0) return "not_authorized";
  if (
    entries.some(
      (member) =>
        member.grantedAt <= at &&
        (member.revokedAt === undefined || at < member.revokedAt),
    )
  ) {
    return "active";
  }
  if (
    entries.some(
      (member) =>
        member.grantedAt <= at &&
        member.revokedAt !== undefined &&
        member.revokedAt <= at,
    )
  ) {
    return "revoked";
  }
  if (entries.some((member) => member.grantedAt > at)) return "not_yet_granted";
  if (entries.some((member) => member.revokedAt !== undefined && member.revokedAt <= at)) {
    return "revoked";
  }
  return "not_authorized";
}

function membershipFailure(state: Exclude<MembershipState, "active">): RejectedApprovalEvidence {
  switch (state) {
    case "not_authorized":
      return reject("approver_not_authorized");
    case "not_yet_granted":
      return reject("membership_not_yet_granted");
    case "revoked":
      return reject("membership_revoked");
  }
}

/**
 * Whether a source identifier is authorized for a setting by this policy.
 * Pure companion used by resolvers to require a permitted source for defaults.
 */
export function isAuthorizedSettingSource(
  policy: AuthorityPolicy,
  setting: string,
  sourceId: string,
): boolean {
  if (!policyIsValid(policy)) return false;
  if (!isNonEmptyString(setting) || !isNonEmptyString(sourceId)) return false;
  if (!Object.prototype.hasOwnProperty.call(policy.settings, setting)) return false;
  const rule = policy.settings[setting];
  return rule !== undefined && rule.sources.includes(sourceId);
}

/**
 * Verify a signed `belief.approve` audit record as approval evidence for one
 * accepted decision belief under the pinned local authority policy.
 *
 * A missing approval is never inferred from metadata, standing alone, an
 * approval for another scope/target/payload/setting, the author's signature,
 * or a revoked membership.
 */
export function verifyApprovalEvidence(
  input: ApprovalEvidenceInput,
): ApprovalEvidenceResult {
  if (!policyIsValid(input.policy)) return reject("invalid_policy");
  if (!isNonEmptyString(input.setting)) return reject("setting_not_authorized");
  if (
    !Object.prototype.hasOwnProperty.call(input.policy.settings, input.setting) ||
    input.policy.settings[input.setting] === undefined
  ) {
    return reject("setting_not_authorized");
  }
  const rule = input.policy.settings[input.setting];
  if (rule === undefined) return reject("setting_not_authorized");

  const belief = input.belief;
  if (!isRecord(belief)) return reject("invalid_belief");
  if (
    !isNonEmptyString(belief.id) ||
    !isNonEmptyString(belief.scopeId) ||
    !isNonEmptyString(belief.authorPrincipalId) ||
    !isNonEmptyString(belief.standing) ||
    typeof belief.payloadHash !== "string" ||
    !SHA256_HEX.test(belief.payloadHash)
  ) {
    return reject("invalid_belief");
  }
  if (belief.setting !== undefined && belief.setting !== input.setting) {
    return reject("setting_mismatch");
  }
  if (belief.kind !== undefined && belief.kind !== "fact" && belief.kind !== "procedure") {
    return reject("invalid_belief");
  }
  if (belief.role !== undefined) {
    if (!DECISION_ROLES.includes(belief.role)) return reject("invalid_belief");
    if (belief.role === "default" || belief.role === "request") {
      return reject("role_does_not_require_approval");
    }
  }
  if (belief.standing !== "accepted") return reject("standing_not_accepted");

  if (input.asOfRecorded !== undefined && !isFiniteMs(input.asOfRecorded)) {
    return reject("invalid_clock");
  }
  if (!Array.isArray(input.auditEntries) || !Array.isArray(input.principals)) {
    return reject("invalid_belief");
  }

  const candidates = input.auditEntries.filter(
    (entry) =>
      isRecord(entry) &&
      entry.entryType === "belief.approve" &&
      entry.targetId === belief.id,
  );
  if (candidates.length === 0) return reject("missing_approval");

  let firstFailure: RejectedApprovalEvidence | undefined;
  for (const entry of candidates) {
    const fail = (reason: ApprovalEvidenceReason): void => {
      if (firstFailure === undefined) firstFailure = reject(reason);
    };

    if (entry.scopeId !== belief.scopeId) {
      fail("scope_mismatch");
      continue;
    }

    const verified = verifySignedAuditRecord(entry, input.principals);
    if (!verified.ok) {
      fail(verified.reason);
      continue;
    }
    const principal = verified.principal;

    if (entry.payloadHash !== belief.payloadHash) {
      fail("payload_hash_mismatch");
      continue;
    }
    if (principal.kind !== "human" && principal.kind !== "curator") {
      fail("approver_not_human_or_curator");
      continue;
    }
    if (principal.principalId === belief.authorPrincipalId) {
      fail("self_approval");
      continue;
    }
    if (input.asOfRecorded !== undefined && entry.createdAt > input.asOfRecorded) {
      fail("approval_after_clock");
      continue;
    }

    const approvalMembership = membershipStateAt(
      rule,
      principal.principalId,
      entry.createdAt,
    );
    if (approvalMembership !== "active") {
      firstFailure ??= membershipFailure(approvalMembership);
      continue;
    }
    if (input.asOfRecorded !== undefined) {
      const currentMembership = membershipStateAt(
        rule,
        principal.principalId,
        input.asOfRecorded,
      );
      if (currentMembership !== "active") {
        firstFailure ??= membershipFailure(currentMembership);
        continue;
      }
    }

    return {
      ok: true,
      approvalAuditHash: entry.entryHash,
      approverPrincipalId: principal.principalId,
      approverKind: principal.kind,
      authorPrincipalId: belief.authorPrincipalId,
      targetId: belief.id,
      scopeId: belief.scopeId,
      setting: input.setting,
      payloadHash: entry.payloadHash,
      approvedAt: entry.createdAt,
      policyRevision: input.policy.revision,
    };
  }

  return firstFailure ?? reject("missing_approval");
}
