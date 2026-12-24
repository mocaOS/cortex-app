/**
 * Wave 52 §4.1 — pure decision rules (`rules52`).
 *
 * Combines the frozen `cortex/resolution@1` contract with the independent
 * authority, clock and coverage primitives. The single public entry point,
 * {@link resolveDecisionRules}, is pure: it reads no clock, storage, network,
 * environment, model or randomness, never mutates its input, and returns a
 * structurally valid {@link Resolution}.
 *
 * Responsibilities:
 *  - trusted source policy: effective versioned local policy, setting rule,
 *    explicit default/decision/register scopes and current/historical decision
 *    makers;
 *  - signed-content reconstruction: statements come from canonical signed
 *    content, never from metadata; claim keys, parents, exact-span quotes,
 *    live evidence, value/unit entailment and payload hashes are verified;
 *  - verified approval matching: accepted, distinct human/curator approval
 *    bound to scope, target, exact payload hash, receipt and both clocks, with
 *    current and historical authority, always verified over real signed audit
 *    entries via `p52-authority` (no structural/pre-filled approval fallback);
 *  - temporal projection via `p52-clocks` after excluding malformed
 *    replacements, invalid/missing values, duplicate grant references, target
 *    mismatches and cycles; exact half-open valid and recorded clocks;
 *  - explicit revocation/replacement/denial semantics and contested dissent;
 *  - fail-closed register/snapshot coverage before any default fallback, using
 *    both the frozen contract proof and `q52-coverage`.
 */

import { sha256Hex } from "./crypto.ts";
import { quoteEntailsValueUnit } from "./p52-spans.ts";
import {
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  authoritySetting,
  decisionBeliefPayloadHash,
  decisionClaimKey,
  decisionContent,
  decisionStatementIssues,
  effectiveAuthorityPolicy,
  evaluateCoverageProof,
  type DecisionStatementV1,
  type RegisterCoverageProof,
  type ResolutionAuthorityPolicy,
  type ResolutionSettingPolicy,
  type SnapshotCoverageProof,
} from "./resolution-contract.ts";
import {
  closedRequestRefsAt,
  isEventActiveAt,
  isEventKnownAt,
  resolveDecisionAt,
  type ClockEvent,
} from "./p52-clocks.ts";
import {
  evaluateRegisterCoverage,
  type CoverageInput as Q52CoverageInput,
  type CoverageLookup,
  type RequiredCoverageSource,
} from "./q52-coverage.ts";
import {
  verifyApprovalEvidence,
  type ApprovalPrincipal,
  type AuthorityPolicy,
  type SignedAuditRecord,
} from "./p52-authority.ts";
import {
  RESOLUTION_MISSING_FIELDS,
  RESOLUTION_SCHEMA,
  type Resolution,
  type ResolutionConclusion,
  type ResolutionCoverage,
  type ResolutionMissingField,
  type ResolutionRequest,
  type SourceRef,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Local structural input types (plain JSON-serializable values)
// ---------------------------------------------------------------------------

export interface DecisionEvidenceInput {
  id: string;
  scopeId: string;
  content: string;
  contentHash: string;
  recordedAt: number;
  validAt?: number;
  invalidAt?: number;
  status: string;
  sourceUri?: string;
  sourceClass?: string;
}

export interface DecisionParentInput {
  scopeId: string;
  evidenceId: string;
  quote: string;
  contentHash: string;
}

export interface DecisionBeliefInput {
  id: string;
  scopeId: string;
  kind: string;
  claimKey: string;
  content: string;
  contentHash: string;
  parents: readonly DecisionParentInput[];
  derivedFrom: readonly string[];
  standing: string;
  integrity?: string;
  authorPrincipalId: string;
  recordedAt: number;
  validAt: number;
  invalidAt?: number;
  payloadHash: string;
  builderModel?: string;
  builderEndpoint?: string;
  imported?: boolean;
  metadata?: Readonly<Record<string, unknown>>;
}

/** Optional seam over real signed `belief.approve` audit records. */
export interface SignedApprovalSeam {
  policy: AuthorityPolicy;
  auditEntries: readonly SignedAuditRecord[];
  principals: readonly ApprovalPrincipal[];
}

/** Optional output-budget/packing visibility supplied by the bounded reader. */
export interface DecisionVisibility {
  /** Evidence ids whose decisive quote survived packing; absent means all. */
  packedEvidenceIds?: readonly string[];
  /** Maximum contested alternatives shown; a smaller cap downgrades to budget. */
  maxAlternatives?: number;
}

/** Frozen contract proof plus optional bounded-lookup observation. */
export interface DecisionCoverageWitness {
  proof: RegisterCoverageProof | SnapshotCoverageProof;
  allowedScopes?: readonly string[];
  lookup?: Partial<CoverageLookup>;
  requiredSources?: readonly RequiredCoverageSource[];
}

export type DecisionCoverage = DecisionCoverageWitness | Q52CoverageInput | readonly DecisionCoverage[];

export interface DecisionRulesInput {
  request: ResolutionRequest;
  asOfValid: number;
  asOfRecorded: number;
  /** Authorized visible scopes after grant resolution. */
  allowedScopes: readonly string[];
  /** Versioned local policies; the unique effective revision wins. */
  policies: readonly ResolutionAuthorityPolicy[];
  /** Permitted signed-content decision beliefs for this lookup. */
  beliefs: readonly DecisionBeliefInput[];
  /** Live parent evidence, either as an array or keyed by id. */
  evidence: readonly DecisionEvidenceInput[] | Readonly<Record<string, DecisionEvidenceInput>>;
  /** Register/snapshot completeness proof(s) for the pinned request. */
  coverage?: DecisionCoverage;
  /** Subject alias ambiguity requires clarification. */
  ambiguousSubject?: boolean;
  /** Optional real signed-audit approval seam (`p52-authority`). */
  signedApprovals?: SignedApprovalSeam;
  /** Optional packing/budget visibility seam. */
  visibility?: DecisionVisibility;
  /** Erased evidence/belief ids; absent from every output field. */
  forgottenEvidenceIds?: readonly string[];
  forgottenBeliefIds?: readonly string[];
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const DECISION_ROLES = ["default", "request", "grant", "deny", "revoke"] as const;
type Role = (typeof DECISION_ROLES)[number];
const STATEMENT_KEYS = new Set([
  "schema",
  "reference",
  "role",
  "subject",
  "setting",
  "value",
  "unit",
  "target",
  "validAt",
  "invalidAt",
]);
const SHA256_HEX = /^[0-9a-f]{64}$/;

interface VerifiedApproval {
  approvalAuditHash: string;
  approverPrincipalId: string;
  approverKind: string;
  approvedAt: number;
}

type ApprovalOutcome =
  | { status: "valid"; approval: VerifiedApproval }
  | { status: "missing" }
  | { status: "invalid" }
  | { status: "historical_unavailable" };

interface TrustedBelief {
  belief: DecisionBeliefInput;
  statement: DecisionStatementV1;
  role: Role;
  approval?: VerifiedApproval;
  sourceRefs: SourceRef[];
  event: ClockEvent;
}

interface CoverageEvaluation {
  complete: boolean;
  coverage?: ResolutionCoverage;
  failures: string[];
  filteredQuote: boolean;
}

type Outcome =
  | { kind: "supported"; role: "default" | "grant"; statement: DecisionStatementV1; basis: TrustedBelief[] }
  | { kind: "contested"; alternatives: TrustedBelief[] }
  | { kind: "unknown" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isFiniteMs(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

function orderMissing(fields: Iterable<string>): ResolutionMissingField[] {
  const set = new Set(fields);
  return RESOLUTION_MISSING_FIELDS.filter((field) => set.has(field));
}

function safeClock(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
}

function policyIsValid(policy: unknown): policy is ResolutionAuthorityPolicy {
  if (!isRecord(policy)) return false;
  if (policy.schema !== RESOLUTION_AUTHORITY_POLICY_SCHEMA) return false;
  if (!isNonEmptyString(policy.revision)) return false;
  if (!isFiniteMs(policy.effectiveFrom) || !isFiniteMs(policy.issuedAt)) return false;
  if (policy.effectiveTo !== undefined) {
    if (!isFiniteMs(policy.effectiveTo) || policy.effectiveTo <= policy.effectiveFrom) {
      return false;
    }
  }
  if (!Array.isArray(policy.settings)) return false;
  const seen = new Set<string>();
  for (const rule of policy.settings) {
    if (!isRecord(rule)) return false;
    if (!isNonEmptyString(rule.setting) || seen.has(rule.setting)) return false;
    seen.add(rule.setting);
    for (const key of [
      "defaultSourceScopes",
      "registerSourceScopes",
      "decisionScopes",
      "decisionMakerPrincipalIds",
    ] as const) {
      const list = rule[key];
      if (!Array.isArray(list) || !list.every(isNonEmptyString)) return false;
    }
    const general = rule.generalDefaultSubjects;
    if (general !== undefined && (!Array.isArray(general) || !general.every(isNonEmptyString))) {
      return false;
    }
  }
  return true;
}

function settingRule(
  policy: ResolutionAuthorityPolicy,
  setting: string,
): ResolutionSettingPolicy | undefined {
  const matches = policy.settings.filter((entry) => entry.setting === setting);
  return matches.length === 1 ? matches[0] : undefined;
}

function effectivePolicy(
  policies: readonly ResolutionAuthorityPolicy[],
  asOfRecorded: number,
): { effective?: ResolutionAuthorityPolicy; valid: readonly ResolutionAuthorityPolicy[] } {
  const valid = policies.filter(policyIsValid);
  return { effective: effectiveAuthorityPolicy(valid, asOfRecorded), valid };
}

function parseStatement(content: string): DecisionStatementV1 | undefined {
  if (typeof content !== "string" || content.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  for (const key of Object.keys(parsed)) {
    if (!STATEMENT_KEYS.has(key)) return undefined;
  }
  const statement = parsed as unknown as DecisionStatementV1;
  if (decisionStatementIssues(statement).length > 0) return undefined;
  try {
    if (decisionContent(statement) !== content) return undefined;
  } catch {
    return undefined;
  }
  return statement;
}

/**
 * The decisive quote must contain one exact, bounded measurement matching the
 * statement's value (and unit when present). Consolidates on the repaired
 * `p52-spans.quoteEntailsValueUnit` predicate so resolver and retrieval share
 * one exact rule: `14 hours`, `40 hours`, `4.5 hours`, `4 days, 2 hours`,
 * `4 days; 2 hours` and `4 days` do not entail `4 hours`, and a value is never
 * split from its unit across separate quotes.
 */
function escapePhrase(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function quoteEntailsStatement(quote: string, statement: DecisionStatementV1): boolean {
  if (statement.value === undefined) {
    if (statement.unit === undefined) return true;
    return quoteEntailsValueUnit(quote, undefined, statement.unit);
  }
  if (!quoteEntailsValueUnit(quote, statement.value, statement.unit)) return false;
  if (statement.unit !== undefined) {
    // The consolidated p52-spans predicate allows bounded singular/plural
    // variants ("hour" / "hours"); decision statements keep the exact unit
    // token (the frozen rules contract rejects "4 hour" for unit "hours") while
    // the value "1" accepts the conventional singular ("1 session" / "1 day").
    const loweredQuote = quote.toLowerCase();
    const loweredUnit = statement.unit.trim().toLowerCase();
    const hasExactUnit = (unit: string): boolean =>
      new RegExp(
        `(?<![A-Za-z0-9_])${escapePhrase(unit)}(?![A-Za-z0-9_])`,
        "u",
      ).test(loweredQuote);
    if (!hasExactUnit(loweredUnit)) {
      const singular =
        statement.value === "1" && loweredUnit.endsWith("s")
          ? loweredUnit.slice(0, -1)
          : undefined;
      if (singular === undefined || !hasExactUnit(singular)) return false;
    }
  }
  return true;
}

/**
 * Normalize parent evidence by id. A duplicate id (for example the same id
 * shadowed across scopes) or a record key/id mismatch is ambiguous and fails
 * closed: the shadowed id is omitted so no candidate can use either copy.
 */
function normalizeEvidence(
  evidence: readonly DecisionEvidenceInput[] | Readonly<Record<string, DecisionEvidenceInput>>,
  forgotten: ReadonlySet<string>,
): Map<string, DecisionEvidenceInput> {
  const map = new Map<string, DecisionEvidenceInput>();
  const ambiguous = new Set<string>();
  const entries: Array<[string | undefined, DecisionEvidenceInput]> = Array.isArray(evidence)
    ? evidence.map(
        (entry) =>
          [isRecord(entry) && typeof entry.id === "string" ? entry.id : undefined, entry] as [
            string | undefined,
            DecisionEvidenceInput,
          ],
      )
    : Object.entries(evidence).map(([key, entry]) => [key, entry]);
  for (const [key, entry] of entries) {
    if (!isRecord(entry) || !isNonEmptyString(entry.id)) continue;
    if (key !== undefined && key !== entry.id) {
      ambiguous.add(entry.id);
      map.delete(entry.id);
      continue;
    }
    if (forgotten.has(entry.id)) {
      map.delete(entry.id);
      ambiguous.add(entry.id);
      continue;
    }
    if (ambiguous.has(entry.id)) continue;
    if (map.has(entry.id)) {
      map.delete(entry.id);
      ambiguous.add(entry.id);
      continue;
    }
    map.set(entry.id, entry);
  }
  return map;
}

function evidenceRecordedOk(evidence: DecisionEvidenceInput): boolean {
  return (
    isNonEmptyString(evidence.id) &&
    isNonEmptyString(evidence.scopeId) &&
    typeof evidence.content === "string" &&
    isSha256(evidence.contentHash) &&
    isFiniteMs(evidence.recordedAt) &&
    evidence.status === "active" &&
    sha256Hex(evidence.content) === evidence.contentHash
  );
}

function matchApproval(
  input: DecisionRulesInput,
  belief: DecisionBeliefInput,
  statement: DecisionStatementV1,
  settingPolicy: ResolutionSettingPolicy,
  validPolicies: readonly ResolutionAuthorityPolicy[],
  asOfRecorded: number,
): ApprovalOutcome {
  const seam = input.signedApprovals;
  if (!seam) return { status: "missing" };
  const verified = verifyApprovalEvidence({
    policy: seam.policy,
    setting: statement.setting,
    belief: {
      id: belief.id,
      scopeId: belief.scopeId,
      payloadHash: belief.payloadHash,
      authorPrincipalId: belief.authorPrincipalId,
      // When the core engine auto-contests an already-approved decision belief
      // because a later assertion shared its claimKey, the belief still carries
      // its signed `belief.approve` audit event; pass `"accepted"` only for
      // audit verification and require `outcome.status === "valid"` below so
      // unapproved contested proposals are still strictly rejected.
      standing: belief.standing === "contested" ? "accepted" : belief.standing,
      kind: belief.kind,
      role: statement.role,
      setting: statement.setting,
      metadata: belief.metadata,
    },
    auditEntries: seam.auditEntries,
    principals: seam.principals,
    asOfRecorded,
  });
  if (!verified.ok) {
    return verified.reason === "missing_approval"
      ? { status: "missing" }
      : { status: "invalid" };
  }
  if (!settingPolicy.decisionMakerPrincipalIds.includes(verified.approverPrincipalId)) {
    return { status: "invalid" };
  }
  if (verified.approvedAt < belief.recordedAt) return { status: "invalid" };
  const historical = effectiveAuthorityPolicy(validPolicies, verified.approvedAt);
  if (!historical) return { status: "historical_unavailable" };
  const historicalSetting = settingRule(historical, statement.setting);
  if (!historicalSetting) return { status: "historical_unavailable" };
  if (!historicalSetting.decisionMakerPrincipalIds.includes(verified.approverPrincipalId)) {
    return { status: "invalid" };
  }
  return {
    status: "valid",
    approval: {
      approvalAuditHash: verified.approvalAuditHash,
      approverPrincipalId: verified.approverPrincipalId,
      approverKind: verified.approverKind,
      approvedAt: verified.approvedAt,
    },
  };
}

interface BeliefInspection {
  statement?: DecisionStatementV1;
  trusted?: TrustedBelief;
  /** Valid signed exception candidate whose only missing piece is approval. */
  missingApprovalCandidate?: boolean;
  /** Exception candidate whose historical approval authority is unavailable. */
  historicalUnavailableCandidate?: boolean;
  /** Valid signed exception candidate with verified approval (quote may clip). */
  approvedException?: TrustedBelief;
}

function inspectBelief(
  input: DecisionRulesInput,
  belief: DecisionBeliefInput,
  evidence: Map<string, DecisionEvidenceInput>,
  settingPolicy: ResolutionSettingPolicy,
  validPolicies: readonly ResolutionAuthorityPolicy[],
  allowedScopes: ReadonlySet<string>,
  forgottenEvidence: ReadonlySet<string>,
): BeliefInspection {
  if (!isRecord(belief)) return {};
  if (!isNonEmptyString(belief.id) || !isNonEmptyString(belief.scopeId)) return {};
  if (!isNonEmptyString(belief.authorPrincipalId)) return {};
  if (belief.kind !== "fact" && belief.kind !== "procedure") return {};
  if (!isFiniteMs(belief.recordedAt) || !isFiniteMs(belief.validAt)) return {};
  if (belief.invalidAt !== undefined && !isFiniteMs(belief.invalidAt)) return {};
  if (!isNonEmptyString(belief.claimKey)) return {};
  if (!isSha256(belief.contentHash) || !isSha256(belief.payloadHash)) return {};
  if (typeof belief.content !== "string") return {};
  if (sha256Hex(belief.content) !== belief.contentHash) return {};

  const statement = parseStatement(belief.content);
  if (!statement) return {};
  if (statement.role !== "default" && statement.role !== "request" &&
      statement.role !== "grant" && statement.role !== "deny" &&
      statement.role !== "revoke") {
    return {};
  }
  const role = statement.role;
  if (belief.claimKey !== decisionClaimKey(statement)) return {};
  if (belief.validAt !== statement.validAt) return {};
  if (belief.invalidAt !== statement.invalidAt) return {};

  if (statement.setting !== input.request.setting) return {};
  if (role === "default") {
    if (statement.subject !== "*" && statement.subject !== input.request.subject) return {};
  } else if (statement.subject !== input.request.subject) {
    return {};
  }

  if (!Array.isArray(belief.parents) || belief.parents.length === 0) return {};
  if (!Array.isArray(belief.derivedFrom)) return {};
  const parentIds = belief.parents
    .map((parent) => (isRecord(parent) ? parent.evidenceId : undefined))
    .filter((id): id is string => typeof id === "string" && id.length > 0);
  if (parentIds.length !== belief.parents.length) return {};
  const expectedDerived = [...new Set(parentIds)].sort();
  const actualDerived = [...new Set(belief.derivedFrom)].sort();
  if (
    belief.derivedFrom.length !== actualDerived.length ||
    expectedDerived.length !== actualDerived.length ||
    expectedDerived.some((id, index) => id !== actualDerived[index])
  ) {
    return {};
  }

  if (!allowedScopes.has(belief.scopeId)) return {};
  const sourceRefs: SourceRef[] = [];
  for (const parent of belief.parents) {
    if (!isRecord(parent)) return {};
    if (!isNonEmptyString(parent.evidenceId) || !isNonEmptyString(parent.quote)) return {};
    if (!isSha256(parent.contentHash)) return {};
    if (parent.scopeId !== belief.scopeId) return {};
    if (forgottenEvidence.has(parent.evidenceId)) return {};
    const record = evidence.get(parent.evidenceId);
    if (!record || !evidenceRecordedOk(record)) return {};
    if (record.scopeId !== belief.scopeId) return {};
    if (record.contentHash !== parent.contentHash) return {};
    if (!record.content.includes(parent.quote)) return {};
    if (record.recordedAt > belief.recordedAt) return {};
    sourceRefs.push({
      scopeId: parent.scopeId,
      evidenceId: parent.evidenceId,
      contentHash: parent.contentHash,
      quote: parent.quote,
    });
  }
  const primaryParent = belief.parents[0]!;
  const primaryRecord = evidence.get(primaryParent.evidenceId);
  if (!primaryRecord || !quoteEntailsStatement(primaryParent.quote, statement)) return {};

  const expectedPayload = decisionBeliefPayloadHash({
    scopeId: belief.scopeId,
    kind: belief.kind,
    claimKey: belief.claimKey,
    content: belief.content,
    derivedFrom: belief.derivedFrom,
    validAt: belief.validAt,
    invalidAt: belief.invalidAt,
    builderModel: belief.builderModel,
    builderEndpoint: belief.builderEndpoint,
    integrity: belief.integrity as never,
  });
  if (belief.payloadHash !== expectedPayload) return {};

  const parentScopes = new Set(belief.parents.map((parent) => parent.scopeId));
  const scopesAllowed = (scopes: readonly string[]): boolean =>
    scopes.includes(belief.scopeId) && [...parentScopes].every((scope) => scopes.includes(scope));

  let approval: VerifiedApproval | undefined;
  let missingApproval = false;
  let historicalUnavailable = false;
  if (role === "default") {
    if (!scopesAllowed(settingPolicy.defaultSourceScopes)) return {};
    if (belief.standing !== "accepted") return {};
    if (belief.imported === true) return {};
  } else if (role === "request") {
    if (!scopesAllowed(settingPolicy.decisionScopes)) return {};
  } else {
    if (!scopesAllowed(settingPolicy.decisionScopes)) return {};
    if (belief.standing !== "accepted" && belief.standing !== "contested") return {};
    if (belief.imported === true) return {};
    const outcome = matchApproval(
      input,
      belief,
      statement,
      settingPolicy,
      validPolicies,
      input.asOfRecorded,
    );
    if (belief.standing === "contested" && outcome.status !== "valid") {
      // An unapproved or invalid contested belief never passes as a decision
      // and never masks an already-approved grant on the same claimKey.
      return {};
    }
    if (outcome.status === "missing") {
      missingApproval = true;
    } else if (outcome.status === "historical_unavailable") {
      historicalUnavailable = true;
    } else if (outcome.status === "invalid") {
      return {};
    } else {
      approval = outcome.approval;
    }
  }
  if (historicalUnavailable) {
    return { statement, historicalUnavailableCandidate: true };
  }

  const eventId = belief.id;
  const clockSubject =
    role === "default" && statement.subject === "*" ? input.request.subject : statement.subject;
  const event: ClockEvent = {
    id: eventId,
    role,
    subject: clockSubject,
    setting: statement.setting,
    ref: statement.reference,
    ...(statement.value !== undefined ? { value: statement.value } : {}),
    ...(statement.unit !== undefined ? { unit: statement.unit } : {}),
    ...(statement.target !== undefined ? { target: statement.target } : {}),
    validAt: statement.validAt,
    ...(statement.invalidAt !== undefined ? { invalidAt: statement.invalidAt } : {}),
    recordedAt: belief.recordedAt,
    ...(approval !== undefined
      ? { approvedAt: approval.approvedAt, approver: approval.approverPrincipalId }
      : {}),
  };

  const refs = sourceRefs.map((ref) => ({
    ...ref,
    beliefId: belief.id,
    ...(approval !== undefined ? { approvalAuditHash: approval.approvalAuditHash } : {}),
  }));
  const trusted: TrustedBelief = {
    belief,
    statement,
    role,
    approval,
    sourceRefs: refs,
    event,
  };
  return {
    statement,
    trusted,
    ...(missingApproval ? { missingApprovalCandidate: true } : {}),
    ...(approval !== undefined && (role === "grant" || role === "deny" || role === "revoke")
      ? { approvedException: trusted }
      : {}),
  };
}

/**
 * Sanitize replacement/revocation/denial targets before calling `p52-clocks`.
 * Duplicate grant references, targets with wrong role/subject/setting and
 * replacement cycles are excluded from target edges so no malformed relation
 * can knock out a live grant.
 */
function sanitizeEvents(trusted: readonly TrustedBelief[]): ClockEvent[] {
  const grants = trusted.filter((entry) => entry.role === "grant");
  const requests = trusted.filter((entry) => entry.role === "request");
  const grantByRef = new Map<string, TrustedBelief[]>();
  for (const grant of grants) {
    const list = grantByRef.get(grant.statement.reference) ?? [];
    list.push(grant);
    grantByRef.set(grant.statement.reference, list);
  }
  const requestByRef = new Map<string, TrustedBelief[]>();
  for (const request of requests) {
    const list = requestByRef.get(request.statement.reference) ?? [];
    list.push(request);
    requestByRef.set(request.statement.reference, list);
  }
  const duplicateGrantRefs = new Set<string>();
  for (const [ref, list] of grantByRef) {
    if (list.length > 1) duplicateGrantRefs.add(ref);
  }

  const validEdge = new Map<string, string>();
  for (const grant of grants) {
    const sourceRef = grant.statement.reference;
    const targetRef = grant.statement.target;
    if (targetRef === undefined || targetRef === sourceRef) continue;
    if (duplicateGrantRefs.has(sourceRef) || duplicateGrantRefs.has(targetRef)) continue;
    const targets = grantByRef.get(targetRef);
    if (!targets || targets.length !== 1) continue;
    const target = targets[0]!;
    if (target.statement.subject !== grant.statement.subject) continue;
    if (target.statement.setting !== grant.statement.setting) continue;
    validEdge.set(sourceRef, targetRef);
  }

  // A replacement edge in a cycle is malformed; drop every cycle edge.
  const cycleNodes = new Set<string>();
  for (const start of [...validEdge.keys()].sort()) {
    const path: string[] = [];
    const index = new Map<string, number>();
    let current: string | undefined = start;
    while (current !== undefined && validEdge.has(current)) {
      const seenAt = index.get(current);
      if (seenAt !== undefined) {
        for (const node of path.slice(seenAt)) cycleNodes.add(node);
        break;
      }
      index.set(current, path.length);
      path.push(current);
      current = validEdge.get(current);
    }
  }
  for (const node of cycleNodes) validEdge.delete(node);

  return trusted.map((entry) => {
    const event: ClockEvent = { ...entry.event };
    if (entry.role === "grant") {
      const target = entry.statement.target;
      if (
        target === undefined ||
        !validEdge.has(entry.statement.reference) ||
        validEdge.get(entry.statement.reference) !== target
      ) {
        delete event.target;
      }
    } else if (entry.role === "revoke") {
      const target = entry.statement.target;
      const targets = target !== undefined ? grantByRef.get(target) : undefined;
      const valid =
        target !== undefined &&
        targets !== undefined &&
        targets.length === 1 &&
        !duplicateGrantRefs.has(target) &&
        targets[0]!.statement.subject === entry.statement.subject &&
        targets[0]!.statement.setting === entry.statement.setting &&
        target !== entry.statement.reference;
      if (!valid) delete event.target;
    } else if (entry.role === "deny") {
      const target = entry.statement.target;
      const targets = target !== undefined ? requestByRef.get(target) : undefined;
      const valid =
        target !== undefined &&
        targets !== undefined &&
        targets.length === 1 &&
        targets[0]!.statement.subject === entry.statement.subject &&
        targets[0]!.statement.setting === entry.statement.setting &&
        target !== entry.statement.reference;
      if (!valid) delete event.target;
    } else {
      delete event.target;
    }
    return event;
  });
}

function isQ52Coverage(value: unknown): value is Q52CoverageInput {
  return (
    isRecord(value) &&
    isRecord(value.query) &&
    isRecord(value.proof) &&
    isRecord(value.lookup) &&
    typeof value.proof.sourceId === "string"
  );
}

function isCoverageWitness(value: unknown): value is DecisionCoverageWitness {
  if (!isRecord(value) || !isRecord(value.proof)) return false;
  const proof = value.proof;
  return proof.method === "register" || proof.method === "snapshot";
}

function evaluateCoverageWitness(
  witness: DecisionCoverageWitness,
  input: DecisionRulesInput,
  settingPolicy: ResolutionSettingPolicy,
  allowedScopes: ReadonlySet<string>,
): CoverageEvaluation {
  const proof = witness.proof;
  const contract = evaluateCoverageProof(proof, input.request, input.asOfValid);
  const failures: string[] = [...contract.failures];
  let policyAuthorized = false;
  if (proof.method === "register") {
    policyAuthorized = settingPolicy.registerSourceScopes.includes(proof.scopeId);
  } else {
    policyAuthorized =
      settingPolicy.defaultSourceScopes.includes(proof.scopeId) ||
      settingPolicy.registerSourceScopes.includes(proof.scopeId);
  }
  if (!policyAuthorized) failures.push("unauthorized_source");
  if (!allowedScopes.has(proof.scopeId)) failures.push("scope_restricted");

  const sourceId = proof.scopeId;
  const configured = proof.authorized;
  const feedState: RequiredCoverageSource["feedState"] = proof.partialSync
    ? "partial"
    : proof.missingFeeds
      ? "missing"
      : "current";
  const defaultSource: RequiredCoverageSource = {
    sourceId,
    scopeId: proof.scopeId,
    configured,
    included: true,
    feedState,
    revision: proof.revision,
    expectedRevision: proof.revision,
  };
  const defaultLookup: CoverageLookup = {
    subject: input.request.subject,
    setting: input.request.setting,
    asOfValid: input.asOfValid,
    asOfRecorded: input.asOfRecorded,
    revision: proof.revision,
    matchingEvents: proof.method === "register" ? proof.matchingEvents : 0,
    overflowSentinel: proof.overflowed,
    truncated: proof.truncated,
    cancelled: false,
    exhaustive: proof.method === "register" ? proof.exhaustive && proof.consistent : true,
    filteredRequiredSourceIds: proof.filteredRequiredRecords ? [sourceId] : [],
    unresolvedGaps: proof.unresolvedGaps ? ["unresolved_gap"] : [],
    changedSinceSnapshot: proof.changedSince,
  };
  const q52Proof = proof.method === "register"
    ? {
        method: "register" as const,
        sourceId,
        scopeId: proof.scopeId,
        configured,
        revision: proof.revision,
        expectedRevision: proof.revision,
      }
    : {
        method: "snapshot" as const,
        sourceId,
        scopeId: proof.scopeId,
        signed: proof.signed,
        authorized: proof.authorized,
        revision: proof.revision,
        expectedRevision: proof.revision,
        coveredFrom: proof.coveredFrom,
        coveredTo: proof.coveredTo,
      };
  const q52 = evaluateRegisterCoverage({
    query: {
      subject: input.request.subject,
      setting: input.request.setting,
      asOfValid: input.asOfValid,
      asOfRecorded: input.asOfRecorded,
      allowedScopes: [...(witness.allowedScopes ?? input.allowedScopes)],
    },
    proof: q52Proof,
    requiredSources: witness.requiredSources ?? [defaultSource],
    lookup: { ...defaultLookup, ...(witness.lookup ?? {}) },
  });
  if (!q52.complete) failures.push(q52.reason);
  const filteredQuote =
    proof.filteredRequiredRecords ||
    contract.failures.includes("filtered_required_record") ||
    (!q52.complete && q52.reason === "filtered_required_record");
  const complete = contract.complete && policyAuthorized && allowedScopes.has(proof.scopeId) && q52.complete;
  return {
    complete,
    ...(complete ? { coverage: { method: proof.method, revision: proof.revision } } : {}),
    failures,
    filteredQuote,
  };
}

function evaluateQ52Coverage(
  raw: Q52CoverageInput,
  settingPolicy: ResolutionSettingPolicy,
  allowedScopes: ReadonlySet<string>,
): CoverageEvaluation {
  const result = evaluateRegisterCoverage(raw);
  const proof = raw.proof;
  const failures: string[] = result.complete ? [] : [String(result.reason)];
  if (!isRecord(proof) || !isNonEmptyString(proof.scopeId)) {
    failures.push("invalid_input");
    return { complete: false, failures, filteredQuote: false };
  }
  const policyAuthorized =
    proof.method === "register"
      ? settingPolicy.registerSourceScopes.includes(proof.scopeId)
      : settingPolicy.defaultSourceScopes.includes(proof.scopeId) ||
        settingPolicy.registerSourceScopes.includes(proof.scopeId);
  if (!policyAuthorized) failures.push("unauthorized_source");
  if (!allowedScopes.has(proof.scopeId)) failures.push("scope_restricted");
  const complete = result.complete && policyAuthorized && allowedScopes.has(proof.scopeId);
  return {
    complete,
    ...(complete && result.proof
      ? { coverage: { method: result.proof.method, revision: result.proof.revision } }
      : {}),
    failures,
    filteredQuote: !result.complete && result.reason === "filtered_required_record",
  };
}

function evaluateAllCoverage(
  input: DecisionRulesInput,
  settingPolicy: ResolutionSettingPolicy,
  allowedScopes: ReadonlySet<string>,
): CoverageEvaluation {
  const coverage = input.coverage;
  if (coverage === undefined) {
    return { complete: false, failures: ["coverage_missing"], filteredQuote: false };
  }
  const list: DecisionCoverage[] = Array.isArray(coverage) ? coverage : [coverage as DecisionCoverage];
  const evaluations: Array<{ evaluation: CoverageEvaluation; method?: string; scopeId?: string }> = [];
  for (const entry of list) {
    if (isQ52Coverage(entry)) {
      const evaluation = evaluateQ52Coverage(entry, settingPolicy, allowedScopes);
      const rawProof = entry.proof as { method?: string; scopeId?: string };
      evaluations.push({ evaluation, method: rawProof.method, scopeId: rawProof.scopeId });
    } else if (isCoverageWitness(entry)) {
      const evaluation = evaluateCoverageWitness(entry, input, settingPolicy, allowedScopes);
      evaluations.push({
        evaluation,
        method: entry.proof.method,
        scopeId: entry.proof.scopeId,
      });
    } else {
      evaluations.push({
        evaluation: { complete: false, failures: ["invalid_input"], filteredQuote: false },
      });
    }
  }
  const completeEntries = evaluations.filter((entry) => entry.evaluation.complete);
  const general =
    settingPolicy.generalDefaultSubjects?.includes(input.request.subject) === true;
  let chosen: (typeof evaluations)[number] | undefined;
  if (completeEntries.length > 0) {
    if (general) {
      chosen = completeEntries.find(
        (entry) =>
          entry.method === "snapshot" &&
          entry.scopeId !== undefined &&
          settingPolicy.defaultSourceScopes.includes(entry.scopeId),
      );
    }
    chosen ??= completeEntries.find((entry) => entry.method === "register");
    chosen ??= completeEntries[0];
  }
  const failures = [...new Set(evaluations.flatMap((entry) => entry.evaluation.failures))];
  const filteredQuote = evaluations.some((entry) => entry.evaluation.filteredQuote);
  if (chosen?.evaluation.complete) {
    return {
      complete: true,
      coverage: chosen.evaluation.coverage,
      failures: [],
      filteredQuote,
    };
  }
  return { complete: false, failures, filteredQuote };
}

// ---------------------------------------------------------------------------
// Resolution assembly helpers
// ---------------------------------------------------------------------------

function uniqueRefs(refs: readonly SourceRef[]): SourceRef[] {
  const seen = new Set<string>();
  const result: SourceRef[] = [];
  for (const ref of refs) {
    const key = [
      ref.scopeId,
      ref.evidenceId,
      ref.contentHash,
      ref.quote,
      ref.beliefId ?? "",
      ref.approvalAuditHash ?? "",
    ].join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(ref);
  }
  return result.sort(
    (a, b) =>
      a.evidenceId.localeCompare(b.evidenceId) ||
      (a.beliefId ?? "").localeCompare(b.beliefId ?? "") ||
      a.scopeId.localeCompare(b.scopeId),
  );
}

function refsFor(entries: readonly TrustedBelief[]): SourceRef[] {
  return uniqueRefs(entries.flatMap((entry) => entry.sourceRefs));
}

function refVisible(ref: SourceRef, packed: ReadonlySet<string> | undefined): boolean {
  return packed === undefined || packed.has(ref.evidenceId);
}

function visibleRefsFor(
  entries: readonly TrustedBelief[],
  packed: ReadonlySet<string> | undefined,
): SourceRef[] {
  return uniqueRefs(
    entries.flatMap((entry) =>
      entry.approval !== undefined || entry.role === "default" || entry.role === "request"
        ? entry.sourceRefs.filter((ref) => refVisible(ref, packed))
        : entry.sourceRefs.filter((ref) => refVisible(ref, packed)),
    ),
  );
}

function buildResolution(
  input: DecisionRulesInput,
  fields: {
    state: Resolution["state"];
    reason: Resolution["reason"];
    policyRevision: string;
    asOfValid: number;
    asOfRecorded: number;
    coverage?: ResolutionCoverage;
    basis: SourceRef[];
    alternatives: SourceRef[];
    missing: ResolutionMissingField[];
    conclusion?: ResolutionConclusion;
  },
): Resolution {
  const resolution: Resolution = {
    schema: RESOLUTION_SCHEMA,
    state: fields.state,
    reason: fields.reason,
    asOfValid: fields.asOfValid,
    asOfRecorded: fields.asOfRecorded,
    policyRevision: fields.policyRevision,
    ...(fields.coverage !== undefined ? { coverage: fields.coverage } : {}),
    basis: fields.basis,
    alternatives: fields.alternatives,
    missing: [...fields.missing],
    ...(fields.conclusion !== undefined ? { conclusion: fields.conclusion } : {}),
    instruction: false,
  };
  return resolution;
}

function conclusionFor(statement: DecisionStatementV1): ResolutionConclusion {
  return {
    value: statement.value!,
    ...(statement.unit !== undefined ? { unit: statement.unit } : {}),
    validAt: statement.validAt,
    ...(statement.invalidAt !== undefined ? { invalidAt: statement.invalidAt } : {}),
  };
}

function trustedById(trusted: readonly TrustedBelief[]): Map<string, TrustedBelief> {
  const map = new Map<string, TrustedBelief>();
  for (const entry of trusted) {
    if (!map.has(entry.belief.id)) map.set(entry.belief.id, entry);
  }
  return map;
}

function activeContext(
  trusted: readonly TrustedBelief[],
  input: DecisionRulesInput,
): { defaults: TrustedBelief[]; requests: TrustedBelief[] } {
  const defaults: TrustedBelief[] = [];
  const requests: TrustedBelief[] = [];
  for (const entry of trusted) {
    if (!isEventActiveAt(entry.event, input.asOfValid)) continue;
    if (!isEventKnownAt(entry.event, input.asOfRecorded)) continue;
    if (entry.role === "default") defaults.push(entry);
    else if (entry.role === "request") requests.push(entry);
  }
  return { defaults, requests };
}

// ---------------------------------------------------------------------------
// Public pure resolver
// ---------------------------------------------------------------------------

/**
 * Resolve one decision request at the two pinned UTC clocks.
 *
 * Returns a `cortex/resolution@1` payload:
 *  - only `supported` carries a conclusion; `authorized_grant` requires a
 *    verified approval receipt on the grant basis ref;
 *  - incomplete register/snapshot coverage withholds any personalized outcome
 *    before fallback; only an authorized signed snapshot on a
 *    `generalDefaultSubjects` question may keep the applicable general rule;
 *  - malformed replacements, invalid/missing values, duplicated grant
 *    references and replacement cycles cannot remove a live grant;
 *  - equally authoritative incompatible grants stay `contested` (never score
 *    promoted); clipped/budgeted conflict downgrades to `partial`/`budget`;
 *  - request, denial, revocation, replacement, forgetting and dissent never
 *    infer a value from disappearance or recency.
 */
export function resolveDecisionRules(input: DecisionRulesInput): Resolution {
  const request = input.request;
  const asOfValid = safeClock(input.asOfValid);
  const asOfRecorded = safeClock(input.asOfRecorded);
  const clocksValid = isFiniteMs(input.asOfValid) && isFiniteMs(input.asOfRecorded);
  const validPolicies = input.policies.filter(policyIsValid);
  const { effective } = effectivePolicy(input.policies, asOfRecorded);
  const policyRevision = effective?.revision ?? "unavailable";

  if (!isNonEmptyString(request?.subject)) {
    return buildResolution(input, {
      state: "partial",
      reason: "ambiguous_subject",
      policyRevision,
      asOfValid,
      asOfRecorded,
      basis: [],
      alternatives: [],
      missing: orderMissing(["subject"]),
    });
  }
  if (!isNonEmptyString(request?.setting)) {
    return buildResolution(input, {
      state: "unknown",
      reason: "missing_support",
      policyRevision,
      asOfValid,
      asOfRecorded,
      basis: [],
      alternatives: [],
      missing: orderMissing(["decision"]),
    });
  }
  if (!clocksValid) {
    return buildResolution(input, {
      state: "unknown",
      reason: "missing_support",
      policyRevision,
      asOfValid,
      asOfRecorded,
      basis: [],
      alternatives: [],
      missing: orderMissing(["validity", "decision"]),
    });
  }

  const allowedScopes = new Set(
    Array.isArray(input.allowedScopes) ? input.allowedScopes.filter(isNonEmptyString) : [],
  );
  const forgottenEvidence = new Set(input.forgottenEvidenceIds ?? []);
  const forgottenBeliefs = new Set(input.forgottenBeliefIds ?? []);
  const evidence = normalizeEvidence(input.evidence, forgottenEvidence);
  const packed =
    input.visibility?.packedEvidenceIds !== undefined
      ? new Set(input.visibility.packedEvidenceIds)
      : undefined;

  const settingPolicy = effective ? settingRule(effective, request.setting) : undefined;
  const trusted: TrustedBelief[] = [];
  let missingApprovalCandidate = false;
  let historicalUnavailableCandidate = false;
  let approvedExceptionCandidate = false;
  const beliefIdCounts = new Map<string, number>();
  for (const belief of input.beliefs) {
    if (isRecord(belief) && typeof belief.id === "string") {
      beliefIdCounts.set(belief.id, (beliefIdCounts.get(belief.id) ?? 0) + 1);
    }
  }
  if (effective && settingPolicy) {
    for (const belief of input.beliefs) {
      if (!isRecord(belief) || forgottenBeliefs.has(belief.id)) continue;
      if ((beliefIdCounts.get(belief.id) ?? 0) > 1) continue;
      const inspection = inspectBelief(
        input,
        belief,
        evidence,
        settingPolicy,
        validPolicies,
        allowedScopes,
        forgottenEvidence,
      );
      if (inspection.missingApprovalCandidate) missingApprovalCandidate = true;
      if (inspection.historicalUnavailableCandidate) historicalUnavailableCandidate = true;
      if (inspection.approvedException) approvedExceptionCandidate = true;
      if (inspection.trusted) trusted.push(inspection.trusted);
    }
  }

  const active = activeContext(trusted, input);

  // Ambiguous subject: only visible general rule context, no value or coverage.
  if (input.ambiguousSubject === true) {
    const basis = visibleRefsFor(active.defaults, packed);
    return buildResolution(input, {
      state: "partial",
      reason: "ambiguous_subject",
      policyRevision,
      asOfValid,
      asOfRecorded,
      basis,
      alternatives: [],
      missing: orderMissing(["subject"]),
    });
  }

  // Policy/setting availability fails closed but keeps visible context absent
  // policy (sources cannot be authorized without an explicit policy).
  if (!effective || !settingPolicy) {
    const basis = effective && settingPolicy ? visibleRefsFor(active.defaults, packed) : [];
    const missing: string[] = [effective ? "authority" : "policy", "decision"];
    if (input.coverage !== undefined) missing.push("coverage");
    return buildResolution(input, {
      state: basis.length > 0 ? "partial" : "unknown",
      reason: missing.includes("coverage") ? "incomplete_coverage" : "missing_support",
      policyRevision,
      asOfValid,
      asOfRecorded,
      basis,
      alternatives: [],
      missing: orderMissing(missing),
    });
  }

  // No coverage and no visible candidate material: nothing known, not a claim
  // that an (unconfigured) register was checked.
  if (input.coverage === undefined && trusted.length === 0) {
    return buildResolution(input, {
      state: "unknown",
      reason: "missing_support",
      policyRevision,
      asOfValid,
      asOfRecorded,
      basis: [],
      alternatives: [],
      missing: orderMissing(["decision"]),
    });
  }

  const coverage = evaluateAllCoverage(input, settingPolicy, allowedScopes);

  // Register/snapshot coverage is checked before any fallback.
  if (!coverage.complete) {
    const defaultRefs = visibleRefsFor(active.defaults, packed);
    const requestRefs = visibleRefsFor(active.requests, packed);
    const basis = uniqueRefs([...defaultRefs, ...requestRefs]);
    const missing: string[] = ["coverage"];
    let reason: Resolution["reason"] = "incomplete_coverage";
    if (missingApprovalCandidate && !approvedExceptionCandidate) {
      missing.push("approval", "decision");
      reason = "missing_support";
    } else if (
      coverage.filteredQuote ||
      (approvedExceptionCandidate &&
        packed !== undefined &&
        trusted.some(
          (entry) =>
            (entry.role === "grant" || entry.role === "deny" || entry.role === "revoke") &&
            entry.approval !== undefined &&
            entry.sourceRefs.some((ref) => !refVisible(ref, packed)),
        ))
    ) {
      missing.push("quote");
    } else {
      missing.push("decision");
    }
    return buildResolution(input, {
      state: basis.length > 0 ? "partial" : "unknown",
      reason,
      policyRevision,
      asOfValid,
      asOfRecorded,
      basis,
      alternatives: [],
      missing: orderMissing(missing),
    });
  }

  // Temporal projection over sanitized trusted events.
  const sanitized = sanitizeEvents(trusted);
  const query = {
    subject: request.subject,
    setting: request.setting,
    asOfValid,
    asOfRecorded,
  };
  const decision = resolveDecisionAt(sanitized, query);
  const closedRequests = closedRequestRefsAt(sanitized, query);
  void closedRequests;
  const byId = trustedById(trusted);
  const coverageRecord = coverage.coverage;

  const defaultRefsFor = (entries: readonly TrustedBelief[] = active.defaults): SourceRef[] =>
    visibleRefsFor(
      entries.filter((entry) =>
        isEventActiveAt(entry.event, asOfValid) && isEventKnownAt(entry.event, asOfRecorded),
      ),
      packed,
    );

  // Historical approver authority could not be established: withhold even
  // when a default or another claim would otherwise resolve.
  if (historicalUnavailableCandidate) {
    const basis = defaultRefsFor();
    return buildResolution(input, {
      state: basis.length > 0 ? "partial" : "unknown",
      reason: "missing_support",
      policyRevision,
      asOfValid,
      asOfRecorded,
      ...(basis.length > 0 && coverageRecord !== undefined ? { coverage: coverageRecord } : {}),
      basis,
      alternatives: [],
      missing: orderMissing(["authority", "decision"]),
    });
  }

  if (decision.state === "unknown") {
    const defaultRefs = defaultRefsFor();
    const requestRefs = visibleRefsFor(active.requests, packed);
    const basis = uniqueRefs([...defaultRefs, ...requestRefs]);
    if (basis.length > 0) {
      const missing = new Set<string>(["decision"]);
      if (missingApprovalCandidate) missing.add("approval");
      return buildResolution(input, {
        state: "partial",
        reason: missingApprovalCandidate ? "missing_support" : "missing_support",
        policyRevision,
        asOfValid,
        asOfRecorded,
        ...(coverageRecord !== undefined ? { coverage: coverageRecord } : {}),
        basis,
        alternatives: [],
        missing: orderMissing(missing),
      });
    }
    const missing = new Set<string>(["decision"]);
    if (missingApprovalCandidate) missing.add("approval");
    return buildResolution(input, {
      state: "unknown",
      reason: "missing_support",
      policyRevision,
      asOfValid,
      asOfRecorded,
      basis: [],
      alternatives: [],
      missing: orderMissing(missing),
    });
  }

  if (decision.state === "contested") {
    const alternativesEntries = decision.alternatives
      .map((event) => byId.get(event.id))
      .filter((entry): entry is TrustedBelief => entry !== undefined);
    const packedAlternatives = alternativesEntries.filter((entry) =>
      entry.sourceRefs.every((ref) => refVisible(ref, packed)),
    );
    const maxAlternatives = input.visibility?.maxAlternatives;
    const capped =
      maxAlternatives !== undefined && isFiniteMs(maxAlternatives) && maxAlternatives >= 0
        ? packedAlternatives.slice(0, maxAlternatives)
        : packedAlternatives;
    const basis = defaultRefsFor();
    if (capped.length < 2) {
      return buildResolution(input, {
        state: "partial",
        reason: "budget",
        policyRevision,
        asOfValid,
        asOfRecorded,
        ...(coverageRecord !== undefined ? { coverage: coverageRecord } : {}),
        basis,
        alternatives: refsFor(capped),
        missing: orderMissing(["quote"]),
      });
    }
    return buildResolution(input, {
      state: "contested",
      reason: "conflict",
      policyRevision,
      asOfValid,
      asOfRecorded,
      ...(coverageRecord !== undefined ? { coverage: coverageRecord } : {}),
      basis,
      alternatives: refsFor(capped),
      missing: [],
    });
  }

  // Supported grant or default.
  const basisEntries = decision.basis
    .map((event) => byId.get(event.id))
    .filter((entry): entry is TrustedBelief => entry !== undefined);
  const winningEntry = basisEntries[0];
  const winningRefs = winningEntry ? winningEntry.sourceRefs : [];
  const winningVisible =
    winningRefs.length > 0 && winningRefs.every((ref) => refVisible(ref, packed));
  const defaultBasis = defaultRefsFor(
    decision.role === "default" ? basisEntries : active.defaults,
  );

  if (decision.role === "grant") {
    if (!winningEntry || !winningVisible) {
      return buildResolution(input, {
        state: "partial",
        reason: "budget",
        policyRevision,
        asOfValid,
        asOfRecorded,
        ...(coverageRecord !== undefined ? { coverage: coverageRecord } : {}),
        basis: defaultBasis,
        alternatives: [],
        missing: orderMissing(["quote"]),
      });
    }
    const grantRefs = visibleRefsFor(basisEntries, packed);
    return buildResolution(input, {
      state: "supported",
      reason: "authorized_grant",
      policyRevision,
      asOfValid,
      asOfRecorded,
      ...(coverageRecord !== undefined ? { coverage: coverageRecord } : {}),
      basis: uniqueRefs([...defaultBasis, ...grantRefs]),
      alternatives: [],
      missing: [],
      conclusion: conclusionFor(winningEntry.statement),
    });
  }

  // Default supported.
  if (!winningEntry || !winningVisible || defaultBasis.length === 0) {
    return buildResolution(input, {
      state: "partial",
      reason: "budget",
      policyRevision,
      asOfValid,
      asOfRecorded,
      ...(coverageRecord !== undefined ? { coverage: coverageRecord } : {}),
      basis: defaultBasis,
      alternatives: [],
      missing: orderMissing(["quote"]),
    });
  }
  return buildResolution(input, {
    state: "supported",
    reason: "applicable_default",
    policyRevision,
    asOfValid,
    asOfRecorded,
    ...(coverageRecord !== undefined ? { coverage: coverageRecord } : {}),
    basis: defaultBasis,
    alternatives: [],
    missing: [],
    conclusion: conclusionFor(winningEntry.statement),
  });
}
