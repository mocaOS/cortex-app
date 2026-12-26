/**
 * Wave 57 §4 — typed decision authoring over existing signed records.
 *
 * A maintainer (or an agent acting for one) can author a local authority
 * policy, a register/snapshot coverage config, a default rule, a request, an
 * exception grant, a denial or a revocation from a verbatim quote on live
 * parent evidence — without ever hand-building canonical decision JSON.
 *
 * Contracts kept here:
 *  - {@link authorPolicyInput} and {@link authorRegisterInput} validate and
 *    normalize typed inputs into the persisted `ResolutionAuthorityPolicy` /
 *    `ResolutionRegisterConfig` shapes;
 *  - {@link authorDecisionStatement} validates the decision coordinates,
 *    verifies the quote verbatim against the live parent evidence record,
 *    checks the quote states the exact value/unit when the role carries one,
 *    and computes the exact `claimKey` (`"${subject}#${setting}"`), the
 *    canonical signed `decisionContent(statement)` and its digest;
 *  - {@link authorDecisionBelief}, {@link revokeDecisionGrant} and
 *    {@link persistScopeResolutionConfig} route every write through the real
 *    `CortexEngine` / `WriteGateway` (never a second write door);
 *  - authoring is strictly separated from human/curator approval:
 *    {@link authorDecisionBelief} never sets accepted standing or approval
 *    metadata, and {@link approveDecisionBelief} requires a distinct
 *    human/curator principal bound to the exact signed `payloadHash`.
 */

import { sha256Hex } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import { quoteEntailsValueUnit } from "./p52-spans.ts";
import { signCoverageSnapshot } from "./p57-coverage.ts";
import {
  DECISION_ROLES,
  DECISION_STATEMENT_SCHEMA,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  RESOLUTION_DEFAULT_SUBJECT,
  decisionClaimKey,
  decisionContent,
  decisionContentHash,
  decisionQuoteOccursOnParent,
  decisionStatementIssues,
  type DecisionRole,
  type DecisionStatementV1,
  type ResolutionAuthorityPolicy,
  type ResolutionSettingPolicy,
} from "./resolution-contract.ts";
import {
  CortexError,
  type ApprovalResult,
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalKeypair,
  type ResolutionRegisterConfig,
  type ScopeRecord,
} from "./types.ts";

// ---------------------------------------------------------------------------
// Errors and small validation helpers
// ---------------------------------------------------------------------------

function authorError(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): CortexError {
  return new CortexError(code, message, details);
}

export type DecisionTimeInput = number | string;

/**
 * Parse a decision instant as UTC milliseconds. Accepts an integer epoch-ms
 * number, an integer epoch string or any `Date.parse`-able ISO timestamp.
 */
export function parseDecisionInstant(value: unknown, label = "time"): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) {
      throw authorError(
        "decision.invalid_time",
        `${label} must be a whole UTC millisecond instant`,
        { label },
      );
    }
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      throw authorError("decision.invalid_time", `${label} is required`, { label });
    }
    if (/^-?\d+$/u.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isSafeInteger(parsed)) return parsed;
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return parsed;
  }
  throw authorError(
    "decision.invalid_time",
    `${label} must be an epoch-millisecond number or ISO timestamp`,
    { label },
  );
}

function requireNonEmptyString(
  value: unknown,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw authorError(code, message, details);
  }
  return value.trim();
}

function normalizeStringList(
  raw: readonly string[] | undefined,
  label: string,
  code: string,
): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw authorError(code, `${label} must be an array of non-empty strings`, { label });
  }
  const out: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      throw authorError(code, `${label} entries must be non-empty strings`, { label });
    }
    const trimmed = entry.trim();
    if (!out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

function optionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isEvidenceLookup(value: unknown): value is Pick<CortexEngine, "getEvidence"> {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { getEvidence?: unknown }).getEvidence === "function"
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

/** Parse and validate a canonical signed decision-statement payload. */
export function parseDecisionStatement(content: string): DecisionStatementV1 | undefined {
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

export function isDecisionRole(value: unknown): value is DecisionRole {
  return typeof value === "string" && (DECISION_ROLES as readonly string[]).includes(value);
}

/** Roles whose effective knowledge requires a distinct human/curator approval. */
export function decisionRequiresApproval(role: DecisionRole): boolean {
  return role === "grant" || role === "deny" || role === "revoke";
}

// ---------------------------------------------------------------------------
// Policy authoring
// ---------------------------------------------------------------------------

export interface AuthorPolicySettingInput {
  setting: string;
  defaultSourceScopes?: readonly string[];
  registerSourceScopes?: readonly string[];
  decisionScopes?: readonly string[];
  /** Authorized human/curator decision makers for this setting. */
  decisionMakerPrincipalIds?: readonly string[];
  generalDefaultSubjects?: readonly string[];
  subjectAliases?: Readonly<Record<string, string>>;
}

export interface AuthorPolicyInput {
  revision: string;
  effectiveFrom: DecisionTimeInput;
  effectiveTo?: DecisionTimeInput;
  issuedAt?: DecisionTimeInput;
  settings: readonly AuthorPolicySettingInput[];
}

export type PolicyAuthoringInput = AuthorPolicyInput | ResolutionAuthorityPolicy;

/** Build a validated, normalized `cortex/resolution-authority-policy@1`. */
export function authorPolicyInput(input: PolicyAuthoringInput): ResolutionAuthorityPolicy {
  if (!isRecord(input)) {
    throw authorError("policy.invalid_input", "policy input must be an object");
  }
  const revision = requireNonEmptyString(
    input.revision,
    "policy.invalid_input",
    "policy revision is required",
    { field: "revision" },
  );
  if (!Array.isArray(input.settings) || input.settings.length === 0) {
    throw authorError(
      "policy.invalid_input",
      "policy requires at least one setting entry",
      { field: "settings" },
    );
  }
  const effectiveFrom = parseDecisionInstant(
    (input as AuthorPolicyInput).effectiveFrom,
    "effectiveFrom",
  );
  const effectiveTo =
    (input as AuthorPolicyInput).effectiveTo !== undefined
      ? parseDecisionInstant((input as AuthorPolicyInput).effectiveTo, "effectiveTo")
      : undefined;
  if (effectiveTo !== undefined && effectiveTo <= effectiveFrom) {
    throw authorError(
      "policy.invalid_input",
      "effectiveTo must be later than effectiveFrom",
      { effectiveFrom, effectiveTo },
    );
  }
  const issuedAt =
    (input as AuthorPolicyInput).issuedAt !== undefined
      ? parseDecisionInstant((input as AuthorPolicyInput).issuedAt, "issuedAt")
      : effectiveFrom;

  const seenSettings = new Set<string>();
  const settings: ResolutionSettingPolicy[] = [];
  for (const rawSetting of input.settings) {
    if (!isRecord(rawSetting)) {
      throw authorError("policy.invalid_input", "each policy setting entry must be an object");
    }
    const setting = requireNonEmptyString(
      rawSetting.setting,
      "policy.invalid_input",
      "each policy setting entry requires a setting key",
      { field: "settings[].setting" },
    );
    if (seenSettings.has(setting)) {
      throw authorError(
        "policy.invalid_input",
        `duplicate policy setting ${setting}`,
        { setting },
      );
    }
    seenSettings.add(setting);
    const defaultSourceScopes = normalizeStringList(
      rawSetting.defaultSourceScopes as readonly string[] | undefined,
      "defaultSourceScopes",
      "policy.invalid_input",
    );
    const registerSourceScopes = normalizeStringList(
      rawSetting.registerSourceScopes as readonly string[] | undefined,
      "registerSourceScopes",
      "policy.invalid_input",
    );
    const decisionScopes = normalizeStringList(
      rawSetting.decisionScopes as readonly string[] | undefined,
      "decisionScopes",
      "policy.invalid_input",
    );
    const decisionMakerPrincipalIds = normalizeStringList(
      rawSetting.decisionMakerPrincipalIds as readonly string[] | undefined,
      "decisionMakerPrincipalIds",
      "policy.invalid_input",
    );
    const general = normalizeStringList(
      rawSetting.generalDefaultSubjects as readonly string[] | undefined,
      "generalDefaultSubjects",
      "policy.invalid_input",
    );
    let subjectAliases: Record<string, string> | undefined;
    if (rawSetting.subjectAliases !== undefined) {
      if (!isRecord(rawSetting.subjectAliases)) {
        throw authorError(
          "policy.invalid_input",
          "subjectAliases must map alias strings to canonical subjects",
        );
      }
      const entries = Object.entries(rawSetting.subjectAliases);
      if (entries.length > 0) {
        subjectAliases = {};
        for (const [alias, canonical] of entries) {
          if (alias.trim().length === 0) {
            throw authorError("policy.invalid_input", "subject alias must be non-empty");
          }
          if (typeof canonical !== "string" || canonical.trim().length === 0) {
            throw authorError(
              "policy.invalid_input",
              `subjectAliases[${alias}] must be a non-empty canonical subject`,
              { alias },
            );
          }
          subjectAliases[alias.trim()] = canonical.trim();
        }
      }
    }
    settings.push({
      setting,
      defaultSourceScopes,
      registerSourceScopes,
      decisionScopes,
      decisionMakerPrincipalIds,
      ...(general.length > 0 ? { generalDefaultSubjects: general } : {}),
      ...(subjectAliases !== undefined ? { subjectAliases } : {}),
    });
  }

  return {
    schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
    revision,
    effectiveFrom,
    ...(effectiveTo !== undefined ? { effectiveTo } : {}),
    issuedAt,
    settings,
  };
}

// ---------------------------------------------------------------------------
// Register / snapshot coverage authoring
// ---------------------------------------------------------------------------

export interface AuthorRegisterRevisionInput {
  revision: string;
  from: DecisionTimeInput;
  to?: DecisionTimeInput;
}

export interface AuthorRegisterInput {
  sourceId?: string;
  /** Owning scope id stamped into a signed snapshot payload. */
  scopeId?: string;
  settings?: readonly string[];
  subjects?: readonly string[];
  method?: "register" | "snapshot";
  revision: string;
  revisions?: readonly AuthorRegisterRevisionInput[];
  revisionBySubject?: Readonly<Record<string, string>>;
  coveredFrom?: DecisionTimeInput;
  coveredTo?: DecisionTimeInput;
  coveredUntil?: DecisionTimeInput;
  signed?: boolean;
  /** Preserved cryptographic snapshot proof fields. */
  signature?: string;
  payloadHash?: string;
  signerPrincipalId?: string;
  signedBy?: string;
  signerKeyId?: string;
  recordHashes?: readonly string[];
  authorized?: boolean;
  configured?: boolean;
  feedState?: "current" | "partial" | "missing" | "interrupted";
  consistent?: boolean;
  exhaustive?: boolean;
  truncated?: boolean;
  overflowed?: boolean;
  partialSync?: boolean;
  stale?: boolean;
  missingFeeds?: boolean;
  unresolvedGaps?: boolean;
  scopeRestricted?: boolean;
  filteredRequiredRecords?: boolean;
  changedSince?: boolean;
}

export type RegisterAuthoringInput = AuthorRegisterInput | ResolutionRegisterConfig;

const FEED_STATES = ["current", "partial", "missing", "interrupted"] as const;

/** Build a validated, normalized register or signed-snapshot config. */
export function authorRegisterInput(
  input: RegisterAuthoringInput,
  signer?: PrincipalKeypair,
): ResolutionRegisterConfig {
  if (!isRecord(input)) {
    throw authorError("register.invalid_input", "register input must be an object");
  }
  const raw = input as AuthorRegisterInput;
  const revision = requireNonEmptyString(
    raw.revision,
    "register.invalid_input",
    "register revision is required",
    { field: "revision" },
  );
  const inferredMethod =
    raw.method ??
    (raw.coveredFrom !== undefined ||
    raw.coveredTo !== undefined ||
    raw.coveredUntil !== undefined
      ? "snapshot"
      : "register");
  if (inferredMethod !== "register" && inferredMethod !== "snapshot") {
    throw authorError(
      "register.invalid_input",
      "register method must be register or snapshot",
      { method: inferredMethod },
    );
  }
  const method: "register" | "snapshot" = inferredMethod;

  const sourceId =
    raw.sourceId !== undefined
      ? requireNonEmptyString(
          raw.sourceId,
          "register.invalid_input",
          "register sourceId must be a non-empty string when provided",
          { field: "sourceId" },
        )
      : undefined;
  const settings = normalizeStringList(raw.settings, "settings", "register.invalid_input");
  const subjects = normalizeStringList(raw.subjects, "subjects", "register.invalid_input");

  let revisions: ResolutionRegisterConfig["revisions"];
  if (raw.revisions !== undefined) {
    if (!Array.isArray(raw.revisions)) {
      throw authorError("register.invalid_input", "revisions must be an array");
    }
    if (raw.revisions.length > 0) {
      revisions = raw.revisions.map((entry, index) => {
        if (!isRecord(entry)) {
          throw authorError("register.invalid_input", `revisions[${index}] must be an object`);
        }
        const rev = requireNonEmptyString(
          entry.revision,
          "register.invalid_input",
          `revisions[${index}].revision is required`,
        );
        const from = parseDecisionInstant(entry.from, `revisions[${index}].from`);
        const to =
          entry.to !== undefined ? parseDecisionInstant(entry.to, `revisions[${index}].to`) : undefined;
        if (to !== undefined && to <= from) {
          throw authorError(
            "register.invalid_input",
            `revisions[${index}].to must be later than from`,
            { index },
          );
        }
        return { revision: rev, from, ...(to !== undefined ? { to } : {}) };
      });
    }
  }

  let revisionBySubject: Record<string, string> | undefined;
  if (raw.revisionBySubject !== undefined) {
    if (!isRecord(raw.revisionBySubject)) {
      throw authorError(
        "register.invalid_input",
        "revisionBySubject must map subject strings to revisions",
      );
    }
    const entries = Object.entries(raw.revisionBySubject);
    if (entries.length > 0) {
      revisionBySubject = {};
      for (const [subject, rev] of entries) {
        if (subject.trim().length === 0) {
          throw authorError("register.invalid_input", "revisionBySubject subject must be non-empty");
        }
        if (typeof rev !== "string" || rev.trim().length === 0) {
          throw authorError(
            "register.invalid_input",
            `revisionBySubject[${subject}] must be a non-empty revision`,
            { subject },
          );
        }
        revisionBySubject[subject.trim()] = rev.trim();
      }
    }
  }

  let coveredFrom: number | undefined;
  let coveredTo: number | undefined;
  let coveredUntil: number | undefined;
  if (raw.coveredFrom !== undefined) {
    coveredFrom = parseDecisionInstant(raw.coveredFrom, "coveredFrom");
  }
  if (raw.coveredTo !== undefined) {
    coveredTo = parseDecisionInstant(raw.coveredTo, "coveredTo");
  }
  if (raw.coveredUntil !== undefined) {
    coveredUntil = parseDecisionInstant(raw.coveredUntil, "coveredUntil");
    if (coveredTo === undefined) coveredTo = coveredUntil;
  }
  if (method === "snapshot") {
    if (coveredFrom === undefined || coveredTo === undefined) {
      throw authorError(
        "register.invalid_input",
        "a snapshot register requires coveredFrom and coveredTo",
        { method },
      );
    }
    if (coveredTo <= coveredFrom) {
      throw authorError(
        "register.invalid_input",
        "coveredTo must be later than coveredFrom",
        { coveredFrom, coveredTo },
      );
    }
  } else if (coveredFrom !== undefined || coveredTo !== undefined) {
    throw authorError(
      "register.invalid_input",
      "coveredFrom/coveredTo are only valid for a snapshot register",
      { method },
    );
  }

  if (
    raw.feedState !== undefined &&
    !(FEED_STATES as readonly string[]).includes(raw.feedState)
  ) {
    throw authorError(
      "register.invalid_input",
      `feedState must be one of ${FEED_STATES.join(", ")}`,
      { feedState: raw.feedState },
    );
  }

  let recordHashes: string[] | undefined;
  if (raw.recordHashes !== undefined) {
    if (!Array.isArray(raw.recordHashes)) {
      throw authorError("register.invalid_input", "recordHashes must be an array");
    }
    recordHashes = raw.recordHashes.map((entry, index) =>
      requireNonEmptyString(
        entry,
        "register.invalid_input",
        `recordHashes[${index}] must be a non-empty string`,
      ),
    );
  }
  const proofTextField = (
    field: "signature" | "payloadHash" | "signerPrincipalId" | "signedBy" | "signerKeyId",
  ): string | undefined => {
    const value = raw[field];
    if (value === undefined) return undefined;
    return requireNonEmptyString(
      value,
      "register.invalid_input",
      `${field} must be a non-empty string when provided`,
      { field },
    );
  };
  const scopeIdRaw = optionalTrimmed((raw as unknown as Record<string, unknown>)["scopeId"]);
  let signature = proofTextField("signature");
  let payloadHash = proofTextField("payloadHash");
  let signerPrincipalId = proofTextField("signerPrincipalId");
  const signedBy = proofTextField("signedBy");
  let signerKeyId = proofTextField("signerKeyId");
  let exhaustiveOut = raw.exhaustive;
  let signedSubject: string | undefined;
  let signedSetting: string | undefined;
  let signedRegisterId: string | undefined;
  let signedScopeId: string | undefined;

  if (method === "snapshot" && signer !== undefined && raw.signed !== false) {
    const signedSnapshot = signCoverageSnapshot(
      {
        scopeId: optionalTrimmed(scopeIdRaw) ?? optionalTrimmed(sourceId) ?? "scope:unscoped",
        subject: subjects[0] ?? "*",
        setting: settings[0] ?? "*",
        registerId: sourceId ?? `register:${revision}`,
        revision,
        coveredFrom: coveredFrom as number,
        coveredUntil: coveredTo as number,
        recordHashes: [...(recordHashes ?? [])],
        exhaustive: raw.exhaustive ?? true,
      },
      signer,
    );
    signature = signedSnapshot.signature;
    payloadHash = signedSnapshot.payloadHash;
    signerPrincipalId = signedSnapshot.signerPrincipalId;
    signerKeyId = signedSnapshot.signerKeyId;
    recordHashes = [...signedSnapshot.recordHashes];
    exhaustiveOut = signedSnapshot.exhaustive;
    signedSubject = signedSnapshot.subject;
    signedSetting = signedSnapshot.setting;
    signedRegisterId = signedSnapshot.registerId;
    signedScopeId = signedSnapshot.scopeId;
  }

  const configScopeId = signedScopeId ?? optionalTrimmed(scopeIdRaw);
  const config: ResolutionRegisterConfig = {
    ...(sourceId !== undefined ? { sourceId } : {}),
    ...(configScopeId !== undefined ? { scopeId: configScopeId } : {}),
    ...(settings.length > 0 ? { settings } : {}),
    ...(subjects.length > 0 ? { subjects } : {}),
    method,
    revision,
    ...(revisions !== undefined ? { revisions } : {}),
    ...(revisionBySubject !== undefined ? { revisionBySubject } : {}),
    ...(method === "snapshot"
      ? {
          coveredFrom: coveredFrom as number,
          coveredTo: coveredTo as number,
          ...(coveredUntil !== undefined ? { coveredUntil } : {}),
          signed: signedScopeId !== undefined ? true : raw.signed === true,
        }
      : raw.signed !== undefined
        ? { signed: raw.signed }
        : {}),
    ...(signature !== undefined ? { signature } : {}),
    ...(payloadHash !== undefined ? { payloadHash } : {}),
    ...(signerPrincipalId !== undefined ? { signerPrincipalId } : {}),
    ...(signedBy !== undefined ? { signedBy } : {}),
    ...(signerKeyId !== undefined ? { signerKeyId } : {}),
    ...(recordHashes !== undefined ? { recordHashes } : {}),
    ...(signedSubject !== undefined ? { subject: signedSubject } : {}),
    ...(signedSetting !== undefined ? { setting: signedSetting } : {}),
    ...(signedRegisterId !== undefined ? { registerId: signedRegisterId } : {}),
    authorized: raw.authorized ?? true,
    configured: raw.configured ?? true,
    ...(raw.feedState !== undefined ? { feedState: raw.feedState } : {}),
    ...(raw.consistent !== undefined ? { consistent: raw.consistent } : {}),
    ...(exhaustiveOut !== undefined ? { exhaustive: exhaustiveOut } : {}),
    ...(raw.truncated !== undefined ? { truncated: raw.truncated } : {}),
    ...(raw.overflowed !== undefined ? { overflowed: raw.overflowed } : {}),
    ...(raw.partialSync !== undefined ? { partialSync: raw.partialSync } : {}),
    ...(raw.stale !== undefined ? { stale: raw.stale } : {}),
    ...(raw.missingFeeds !== undefined ? { missingFeeds: raw.missingFeeds } : {}),
    ...(raw.unresolvedGaps !== undefined ? { unresolvedGaps: raw.unresolvedGaps } : {}),
    ...(raw.scopeRestricted !== undefined ? { scopeRestricted: raw.scopeRestricted } : {}),
    ...(raw.filteredRequiredRecords !== undefined
      ? { filteredRequiredRecords: raw.filteredRequiredRecords }
      : {}),
    ...(raw.changedSince !== undefined ? { changedSince: raw.changedSince } : {}),
  };
  return config;
}

// ---------------------------------------------------------------------------
// Decision-statement authoring
// ---------------------------------------------------------------------------

export interface AuthorDecisionStatementInput {
  /** Owning scope; when supplied, the parent evidence must live in it. */
  scopeId?: string;
  /** Optional stable reference; generated deterministically when omitted. */
  reference?: string;
  role: DecisionRole;
  /** Required except for `default`, where omitted means the `*` wildcard. */
  subject?: string;
  setting: string;
  value?: string;
  unit?: string;
  validFrom: DecisionTimeInput;
  validUntil?: DecisionTimeInput;
  targetReference?: string;
  evidenceId?: string;
  /** Alias for `evidenceId`. */
  evidence?: string;
  quote: string;
}

export interface AuthoredDecisionStatement {
  statement: DecisionStatementV1;
  role: DecisionRole;
  reference: string;
  subject: string;
  setting: string;
  claimKey: string;
  content: string;
  /** Alias of `content`, the canonical signed `decisionContent(statement)`. */
  decisionContent: string;
  contentHash: string;
  decisionContentHash: string;
  validAt: number;
  invalidAt?: number;
  evidence: EvidenceRecord;
  quote: string;
  parent: {
    scopeId: string;
    evidenceId: string;
    contentHash: string;
    quote: string;
  };
}

function generatedReference(statement: Pick<DecisionStatementV1, "role" | "subject" | "setting" | "validAt" | "value" | "unit">): string {
  const base = `${statement.role}:${statement.subject}:${statement.setting}:${statement.validAt}`;
  if (statement.value === undefined) return base;
  return `${base}:${statement.value}${statement.unit !== undefined ? `:${statement.unit}` : ""}`;
}

export function authorDecisionStatement(
  engine: Pick<CortexEngine, "getEvidence">,
  input: AuthorDecisionStatementInput,
): AuthoredDecisionStatement;
export function authorDecisionStatement(
  input: AuthorDecisionStatementInput & { engine: Pick<CortexEngine, "getEvidence"> },
): AuthoredDecisionStatement;
export function authorDecisionStatement(
  input: AuthorDecisionStatementInput,
  engine: Pick<CortexEngine, "getEvidence">,
): AuthoredDecisionStatement;
export function authorDecisionStatement(
  first: unknown,
  second?: unknown,
): AuthoredDecisionStatement {
  let engine: Pick<CortexEngine, "getEvidence">;
  let rawInput: AuthorDecisionStatementInput;
  if (second !== undefined) {
    if (isEvidenceLookup(first)) {
      engine = first;
      rawInput = second as AuthorDecisionStatementInput;
    } else if (isEvidenceLookup(second)) {
      engine = second;
      rawInput = first as AuthorDecisionStatementInput;
    } else {
      throw authorError(
        "decision.invalid_input",
        "authorDecisionStatement requires an evidence lookup and a statement input",
      );
    }
  } else {
    const combined = first as
      | (AuthorDecisionStatementInput & { engine?: Pick<CortexEngine, "getEvidence"> })
      | undefined;
    if (!combined || !isEvidenceLookup(combined.engine)) {
      throw authorError(
        "decision.invalid_input",
        "authorDecisionStatement requires an engine with getEvidence evidence lookup",
      );
    }
    engine = combined.engine;
    rawInput = combined;
  }
  if (!isRecord(rawInput)) {
    throw authorError("decision.invalid_input", "decision statement input must be an object");
  }

  const role = rawInput.role;
  if (!isDecisionRole(role)) {
    throw authorError(
      "decision.invalid_role",
      `decision role must be one of ${DECISION_ROLES.join(", ")}`,
      { role },
    );
  }

  const setting = requireNonEmptyString(
    rawInput.setting,
    "decision.invalid_setting",
    "decision setting is required",
    { field: "setting" },
  );
  const rawSubject = optionalTrimmed(rawInput.subject);
  let subject: string;
  if (rawSubject === undefined) {
    if (role !== "default") {
      throw authorError(
        "decision.invalid_subject",
        `${role} requires a subject`,
        { field: "subject" },
      );
    }
    subject = RESOLUTION_DEFAULT_SUBJECT;
  } else {
    subject = rawSubject;
  }
  if (subject === RESOLUTION_DEFAULT_SUBJECT && role !== "default") {
    throw authorError(
      "decision.invalid_subject",
      'the wildcard subject "*" is only valid for a default rule',
      { role, subject },
    );
  }

  const value = optionalTrimmed(rawInput.value);
  if (rawInput.value !== undefined && value === undefined) {
    throw authorError("decision.invalid_value", "decision value must be a non-empty string", {
      field: "value",
    });
  }
  const unit = optionalTrimmed(rawInput.unit);
  if (rawInput.unit !== undefined && unit === undefined) {
    throw authorError("decision.invalid_unit", "decision unit must be a non-empty string", {
      field: "unit",
    });
  }
  if (unit !== undefined && value === undefined) {
    throw authorError("decision.invalid_unit", "a decision unit requires a value", { unit });
  }
  if ((role === "default" || role === "grant") && value === undefined) {
    throw authorError(
      "decision.invalid_value",
      `${role} requires a value`,
      { role },
    );
  }

  const validAt = parseDecisionInstant(rawInput.validFrom, "validFrom");
  const invalidAt =
    rawInput.validUntil !== undefined
      ? parseDecisionInstant(rawInput.validUntil, "validUntil")
      : undefined;
  if (invalidAt !== undefined && invalidAt <= validAt) {
    throw authorError(
      "decision.invalid_interval",
      "validUntil must be later than validFrom",
      { validAt, invalidAt },
    );
  }

  const targetRaw = optionalTrimmed(rawInput.targetReference);
  if (role === "deny" || role === "revoke") {
    if (targetRaw === undefined) {
      throw authorError(
        "decision.invalid_target",
        `${role} requires a targetReference`,
        { role },
      );
    }
  } else if (role === "default" || role === "request") {
    if (targetRaw !== undefined) {
      throw authorError(
        "decision.invalid_target",
        `${role} cannot carry a targetReference`,
        { role, target: targetRaw },
      );
    }
  }
  const targetReference = targetRaw;

  const rawReference = optionalTrimmed(rawInput.reference);
  if (rawInput.reference !== undefined && rawReference === undefined) {
    throw authorError("decision.invalid_reference", "decision reference must be a non-empty string", {
      field: "reference",
    });
  }
  const referenceSeed = {
    role,
    subject,
    setting,
    validAt,
    ...(value !== undefined ? { value } : {}),
    ...(unit !== undefined ? { unit } : {}),
  };
  const reference = rawReference ?? generatedReference(referenceSeed);
  if (targetReference !== undefined && targetReference === reference) {
    throw authorError(
      "decision.invalid_target",
      "a decision targetReference cannot equal its own reference",
      { reference, targetReference },
    );
  }

  const evidenceId =
    optionalTrimmed(rawInput.evidenceId) ?? optionalTrimmed(rawInput.evidence);
  if (evidenceId === undefined) {
    throw authorError(
      "decision.invalid_input",
      "decision statement requires an evidenceId pointing at live parent evidence",
      { field: "evidenceId" },
    );
  }
  const quote = requireNonEmptyString(
    rawInput.quote,
    "decision.quote_missing",
    "a non-empty verbatim evidence quote is required",
    { field: "quote" },
  );

  const evidence = engine.getEvidence(evidenceId);
  if (!evidence) {
    throw authorError(
      "decision.evidence_not_found",
      `parent evidence ${evidenceId} does not exist`,
      { evidenceId },
    );
  }
  const scopeId = optionalTrimmed(rawInput.scopeId);
  if (scopeId !== undefined && evidence.scopeId !== scopeId) {
    throw authorError(
      "decision.evidence_scope_mismatch",
      `parent evidence ${evidenceId} belongs to scope ${evidence.scopeId}, not ${scopeId}`,
      { evidenceId, scopeId: evidence.scopeId, expectedScopeId: scopeId },
    );
  }
  if (evidence.status !== "active") {
    throw authorError(
      "decision.evidence_not_live",
      `parent evidence ${evidenceId} is ${evidence.status}, not live active evidence`,
      { evidenceId, status: evidence.status },
    );
  }
  if (typeof evidence.content !== "string" || evidence.content.length === 0) {
    throw authorError(
      "decision.evidence_not_live",
      `parent evidence ${evidenceId} has no readable live content`,
      { evidenceId },
    );
  }
  if (sha256Hex(evidence.content) !== evidence.contentHash) {
    throw authorError(
      "decision.evidence_hash_mismatch",
      `parent evidence ${evidenceId} content does not match its recorded contentHash`,
      { evidenceId },
    );
  }
  if (!decisionQuoteOccursOnParent(evidence.content, quote)) {
    throw authorError(
      "decision.quote_mismatch",
      `quote does not occur verbatim in evidence ${evidenceId}`,
      { evidenceId, quote },
    );
  }
  if (value !== undefined && !quoteEntailsValueUnit(quote, value, unit)) {
    throw authorError(
      "decision.quote_not_decisive",
      `quote does not state the decision ${unit !== undefined ? `value ${value} ${unit}` : `value ${value}`}`,
      { value, ...(unit !== undefined ? { unit } : {}), quote },
    );
  }

  const statement: DecisionStatementV1 = {
    schema: DECISION_STATEMENT_SCHEMA,
    reference,
    role,
    subject,
    setting,
    ...(value !== undefined ? { value } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(targetReference !== undefined ? { target: targetReference } : {}),
    validAt,
    ...(invalidAt !== undefined ? { invalidAt } : {}),
  };
  const issues = decisionStatementIssues(statement);
  if (issues.length > 0) {
    throw authorError(
      "decision.invalid_statement",
      `decision statement is invalid: ${issues.join(", ")}`,
      { issues },
    );
  }
  const content = decisionContent(statement);
  const claimKey = decisionClaimKey(statement);
  const contentHash = decisionContentHash(statement);
  const parent = {
    scopeId: evidence.scopeId,
    evidenceId: evidence.id,
    contentHash: evidence.contentHash,
    quote,
  };
  return {
    statement,
    role,
    reference,
    subject,
    setting,
    claimKey,
    content,
    decisionContent: content,
    contentHash,
    decisionContentHash: contentHash,
    validAt,
    ...(invalidAt !== undefined ? { invalidAt } : {}),
    evidence,
    quote,
    parent,
  };
}

// ---------------------------------------------------------------------------
// Governed decision-belief authoring
// ---------------------------------------------------------------------------

export interface AuthorDecisionBeliefInput extends AuthorDecisionStatementInput {
  scopeId: string;
  kind?: "fact" | "procedure";
  beliefId?: string;
  metadata?: Record<string, unknown>;
  builderModel?: string;
  builderEndpoint?: string;
}

export interface AuthoredDecisionBelief {
  belief: BeliefRecord;
  beliefId: string;
  statement: DecisionStatementV1;
  role: DecisionRole;
  reference: string;
  subject: string;
  setting: string;
  claimKey: string;
  content: string;
  decisionContent: string;
  contentHash: string;
  decisionContentHash: string;
  payloadHash: string;
  validAt: number;
  invalidAt?: number;
  evidence: EvidenceRecord;
  quote: string;
  parent: AuthoredDecisionStatement["parent"];
  requiresApproval: boolean;
  approvalPending: boolean;
}

export interface ApproveDecisionBeliefInput {
  beliefId: string;
  /** Exact signed payload hash the approval is bound to. */
  payloadHash: string;
  approver: PrincipalKeypair;
}

export interface ApprovedDecisionBelief {
  belief: BeliefRecord;
  beliefId: string;
  payloadHash: string;
  approval: ApprovalResult;
  approvedBy: string;
  approvalAuditHash: string;
  statement: DecisionStatementV1;
}

function beliefHasApprovalAudit(engine: CortexEngine, scopeId: string, beliefId: string): boolean {
  return engine
    .listAuditEntries(scopeId)
    .some((entry) => entry.entryType === "belief.approve" && entry.targetId === beliefId);
}

/**
 * Author a decision belief through `CortexEngine.assertBelief` using the
 * canonical statement content and exact claim key. Authoring is separate from
 * approval: no accepted standing or approval metadata is manufactured here,
 * even when the author principal is human or curator.
 */
export async function authorDecisionBelief(
  engine: CortexEngine,
  input: AuthorDecisionBeliefInput,
  author: PrincipalKeypair,
): Promise<AuthoredDecisionBelief>;
export async function authorDecisionBelief(
  input: AuthorDecisionBeliefInput & { engine: CortexEngine; author: PrincipalKeypair },
): Promise<AuthoredDecisionBelief>;
export async function authorDecisionBelief(
  first: unknown,
  second?: unknown,
  third?: unknown,
): Promise<AuthoredDecisionBelief> {
  let engine: CortexEngine;
  let input: AuthorDecisionBeliefInput;
  let author: PrincipalKeypair;
  if (second !== undefined || third !== undefined) {
    engine = first as CortexEngine;
    input = second as AuthorDecisionBeliefInput;
    author = third as PrincipalKeypair;
  } else {
    const combined = first as AuthorDecisionBeliefInput & {
      engine?: CortexEngine;
      author?: PrincipalKeypair;
    };
    if (!combined || !combined.engine || !combined.author) {
      throw authorError(
        "decision.invalid_input",
        "authorDecisionBelief requires an engine, an input and an author principal",
      );
    }
    engine = combined.engine;
    input = combined;
    author = combined.author;
  }
  if (!isRecord(input)) {
    throw authorError("decision.invalid_input", "decision belief input must be an object");
  }
  const scopeId = requireNonEmptyString(
    input.scopeId,
    "decision.invalid_input",
    "authoring a decision belief requires scopeId",
    { field: "scopeId" },
  );
  const kind = input.kind ?? (input.role === "default" ? "procedure" : "fact");
  if (kind !== "fact" && kind !== "procedure") {
    throw authorError(
      "decision.invalid_kind",
      "decision belief kind must be fact or procedure",
      { kind },
    );
  }
  const authored = authorDecisionStatement(engine, { ...input, scopeId });
  if (authored.evidence.scopeId !== scopeId) {
    throw authorError(
      "decision.evidence_scope_mismatch",
      `parent evidence ${authored.evidence.id} belongs to scope ${authored.evidence.scopeId}, not ${scopeId}`,
      { evidenceId: authored.evidence.id, scopeId: authored.evidence.scopeId },
    );
  }

  const metadata: Record<string, unknown> = {
    ...(input.metadata ?? {}),
    role: authored.role,
    subject: authored.subject,
    setting: authored.setting,
    reference: authored.reference,
  };
  const belief = await engine.assertBelief(
    {
      scopeId,
      kind,
      claimKey: authored.claimKey,
      content: authored.content,
      derivedFrom: [authored.evidence.id],
      quotes: [authored.quote],
      validAt: authored.validAt,
      ...(authored.invalidAt !== undefined ? { invalidAt: authored.invalidAt } : {}),
      ...(input.beliefId !== undefined ? { beliefId: input.beliefId } : {}),
      ...(input.builderModel !== undefined ? { builderModel: input.builderModel } : {}),
      ...(input.builderEndpoint !== undefined ? { builderEndpoint: input.builderEndpoint } : {}),
      metadata,
    },
    author,
  );
  const requiresApproval = decisionRequiresApproval(authored.role);
  const approvalPending =
    requiresApproval && !beliefHasApprovalAudit(engine, scopeId, belief.id);
  return {
    belief,
    beliefId: belief.id,
    statement: authored.statement,
    role: authored.role,
    reference: authored.reference,
    subject: authored.subject,
    setting: authored.setting,
    claimKey: authored.claimKey,
    content: authored.content,
    decisionContent: authored.content,
    contentHash: authored.contentHash,
    decisionContentHash: authored.contentHash,
    payloadHash: belief.payloadHash,
    validAt: authored.validAt,
    ...(authored.invalidAt !== undefined ? { invalidAt: authored.invalidAt } : {}),
    evidence: authored.evidence,
    quote: authored.quote,
    parent: authored.parent,
    requiresApproval,
    approvalPending,
  };
}

/**
 * Approve one authored decision belief by a distinct human or curator bound to
 * its exact signed `payloadHash`. Delegates the signed audit write to
 * `CortexEngine.approveBelief`; the author can never self-approve.
 */
export function approveDecisionBelief(
  engine: CortexEngine,
  input: ApproveDecisionBeliefInput,
): ApprovedDecisionBelief;
export function approveDecisionBelief(
  engine: CortexEngine,
  beliefId: string,
  payloadHash: string,
  approver: PrincipalKeypair,
): ApprovedDecisionBelief;
export function approveDecisionBelief(
  engine: CortexEngine,
  inputOrBeliefId: ApproveDecisionBeliefInput | string,
  maybePayloadHash?: string,
  maybeApprover?: PrincipalKeypair,
): ApprovedDecisionBelief {
  const input: ApproveDecisionBeliefInput =
    typeof inputOrBeliefId === "string"
      ? {
          beliefId: inputOrBeliefId,
          payloadHash: maybePayloadHash as string,
          approver: maybeApprover as PrincipalKeypair,
        }
      : inputOrBeliefId;
  if (!input || !isRecord(input)) {
    throw authorError("approval.invalid_input", "approval input must be an object");
  }
  const beliefId = requireNonEmptyString(
    input.beliefId,
    "approval.invalid_input",
    "approval requires a beliefId",
    { field: "beliefId" },
  );
  const belief = engine.getBelief(beliefId);
  if (!belief) {
    throw new CortexError("belief.not_found", `belief ${beliefId} does not exist`);
  }
  const approver = input.approver;
  if (
    !approver ||
    typeof approver !== "object" ||
    typeof approver.principalId !== "string" ||
    approver.principalId.length === 0
  ) {
    throw authorError("approval.invalid_input", "approval requires an approver principal", {
      field: "approver",
    });
  }
  if (approver.principalId === belief.authorPrincipalId) {
    throw new CortexError(
      "approval.self",
      "the author cannot approve their own decision; a distinct human or curator principal must approve",
    );
  }
  if (approver.kind !== "human" && approver.kind !== "curator") {
    throw new CortexError(
      "approval.not_curator",
      "only a human or curator principal may approve a decision",
      { principalId: approver.principalId, kind: approver.kind },
    );
  }
  if (typeof input.payloadHash !== "string" || input.payloadHash !== belief.payloadHash) {
    throw new CortexError(
      "approval.hash_mismatch",
      `approval is not bound to belief ${beliefId}'s exact payloadHash`,
      { beliefId, expected: belief.payloadHash, received: input.payloadHash ?? null },
    );
  }
  const statement = parseDecisionStatement(belief.content);
  if (!statement) {
    throw authorError(
      "decision.invalid_statement",
      `belief ${beliefId} is not a canonical decision statement`,
      { beliefId },
    );
  }
  const approval = engine.approveBelief(beliefId, input.payloadHash, approver);
  return {
    belief: approval.belief,
    beliefId,
    payloadHash: input.payloadHash,
    approval,
    approvedBy: approval.approvedBy,
    approvalAuditHash: approval.auditHash,
    statement,
  };
}

// ---------------------------------------------------------------------------
// Governed revocation authoring
// ---------------------------------------------------------------------------

export interface RevokeDecisionGrantInput {
  scopeId: string;
  /** Existing grant belief id; alternatively resolve by `targetReference`. */
  grantBeliefId?: string;
  /** Alias for `grantBeliefId`. */
  targetGrantId?: string;
  /** Reference of the grant being revoked. */
  targetReference?: string;
  /** Alias for `targetReference`. */
  grantReference?: string;
  subject?: string;
  setting?: string;
  evidenceId?: string;
  evidence?: string;
  quote: string;
  validFrom: DecisionTimeInput;
  validUntil?: DecisionTimeInput;
  reference?: string;
  beliefId?: string;
  metadata?: Record<string, unknown>;
  kind?: "fact" | "procedure";
}

export interface RevokeDecisionGrantResult extends AuthoredDecisionBelief {
  targetGrant: BeliefRecord;
  targetStatement: DecisionStatementV1;
  targetReference: string;
}

interface ResolvedGrant {
  belief: BeliefRecord;
  statement: DecisionStatementV1;
}

/**
 * Author a revocation statement targeting an existing grant in the same
 * scope/subject/setting, resolving the grant by belief id or exact reference.
 */
export async function revokeDecisionGrant(
  engine: CortexEngine,
  input: RevokeDecisionGrantInput,
  author: PrincipalKeypair,
): Promise<RevokeDecisionGrantResult> {
  if (!isRecord(input)) {
    throw authorError("decision.invalid_input", "revocation input must be an object");
  }
  const scopeId = requireNonEmptyString(
    input.scopeId,
    "decision.invalid_input",
    "revoking a grant requires scopeId",
    { field: "scopeId" },
  );
  const grantId = optionalTrimmed(input.grantBeliefId ?? input.targetGrantId);
  const targetRef = optionalTrimmed(input.targetReference ?? input.grantReference);
  if (grantId === undefined && targetRef === undefined) {
    throw authorError(
      "decision.revoke_target_missing",
      "revoking a grant requires targetReference (or grantBeliefId)",
      { field: "targetReference" },
    );
  }

  const parsedBeliefs: ResolvedGrant[] = [];
  for (const belief of engine.listBeliefs(scopeId, false)) {
    if (belief.standing === "retracted" || belief.standing === "superseded") continue;
    const statement = parseDecisionStatement(belief.content);
    if (!statement || statement.role !== "grant") continue;
    parsedBeliefs.push({ belief, statement });
  }
  let candidates: ResolvedGrant[];
  if (grantId !== undefined) {
    candidates = parsedBeliefs.filter((entry) => entry.belief.id === grantId);
  } else {
    candidates = parsedBeliefs.filter(
      (entry) => entry.statement.reference === targetRef,
    );
    if (candidates.length === 0) {
      // Allow `--target <beliefId>` as a convenience too.
      candidates = parsedBeliefs.filter((entry) => entry.belief.id === targetRef);
    }
  }
  if (candidates.length === 0) {
    throw authorError(
      "decision.grant_not_found",
      `no live grant matching ${grantId ?? targetRef} exists in scope ${scopeId}`,
      { scopeId, target: grantId ?? targetRef },
    );
  }
  if (candidates.length > 1) {
    throw authorError(
      "decision.grant_ambiguous",
      `more than one live grant matches ${grantId ?? targetRef} in scope ${scopeId}`,
      { scopeId, target: grantId ?? targetRef },
    );
  }
  const target = candidates[0] as ResolvedGrant;
  const subjectInput = optionalTrimmed(input.subject);
  const settingInput = optionalTrimmed(input.setting);
  if (subjectInput !== undefined && subjectInput !== target.statement.subject) {
    throw authorError(
      "decision.revoke_target_mismatch",
      `revocation subject ${subjectInput} does not match grant subject ${target.statement.subject}`,
      { subject: subjectInput, targetSubject: target.statement.subject },
    );
  }
  if (settingInput !== undefined && settingInput !== target.statement.setting) {
    throw authorError(
      "decision.revoke_target_mismatch",
      `revocation setting ${settingInput} does not match grant setting ${target.statement.setting}`,
      { setting: settingInput, targetSetting: target.statement.setting },
    );
  }

  const authored = await authorDecisionBelief(
    engine,
    {
      scopeId,
      role: "revoke",
      subject: target.statement.subject,
      setting: target.statement.setting,
      targetReference: target.statement.reference,
      evidenceId: input.evidenceId ?? input.evidence,
      quote: input.quote,
      validFrom: input.validFrom,
      ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
      ...(input.reference !== undefined ? { reference: input.reference } : {}),
      ...(input.beliefId !== undefined ? { beliefId: input.beliefId } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
    },
    author,
  );
  return {
    ...authored,
    targetGrant: target.belief,
    targetStatement: target.statement,
    targetReference: target.statement.reference,
  };
}

// ---------------------------------------------------------------------------
// Governed scope policy/register persistence
// ---------------------------------------------------------------------------

export interface PersistScopeResolutionConfigInput {
  scopeId: string;
  signer: PrincipalKeypair;
  policy?: PolicyAuthoringInput;
  register?: RegisterAuthoringInput;
}

export interface PersistedScopeResolutionConfig {
  scope: ScopeRecord;
  scopeId: string;
  policy?: ResolutionAuthorityPolicy;
  register?: ResolutionRegisterConfig;
  persisted: {
    policy: boolean;
    register: boolean;
  };
}

export function persistScopeResolutionConfig(
  engine: CortexEngine,
  input: PersistScopeResolutionConfigInput,
): PersistedScopeResolutionConfig;
export function persistScopeResolutionConfig(
  engine: CortexEngine,
  scopeId: string,
  input: Omit<PersistScopeResolutionConfigInput, "scopeId"> & { signer: PrincipalKeypair },
): PersistedScopeResolutionConfig;
export function persistScopeResolutionConfig(
  engine: CortexEngine,
  inputOrScopeId: PersistScopeResolutionConfigInput | string,
  maybeInput?: Omit<PersistScopeResolutionConfigInput, "scopeId">,
): PersistedScopeResolutionConfig {
  const input: PersistScopeResolutionConfigInput =
    typeof inputOrScopeId === "string"
      ? { ...(maybeInput as Omit<PersistScopeResolutionConfigInput, "scopeId">), scopeId: inputOrScopeId }
      : inputOrScopeId;
  if (!isRecord(input)) {
    throw authorError("resolution_config.invalid_input", "resolution config input must be an object");
  }
  const scopeId = requireNonEmptyString(
    input.scopeId,
    "resolution_config.invalid_input",
    "persisting resolution configuration requires scopeId",
    { field: "scopeId" },
  );
  if (!input.policy && !input.register) {
    throw authorError(
      "resolution_config.nothing_to_persist",
      "provide a policy, a register or both to persist",
    );
  }
  if (!input.signer || typeof input.signer !== "object") {
    throw authorError(
      "resolution_config.signer_required",
      "persisting resolution configuration requires a registered signer principal",
      { field: "signer" },
    );
  }
  // Validate/build every input before the first write so a bad register cannot
  // leave a half-persisted policy behind.
  const policy =
    input.policy !== undefined ? authorPolicyInput(input.policy) : undefined;
  const registerSource =
    input.register !== undefined && isRecord(input.register)
      ? {
          ...(input.register as Record<string, unknown>),
          ...(optionalTrimmed((input.register as Record<string, unknown>)["scopeId"]) === undefined
            ? { scopeId }
            : {}),
        }
      : input.register;
  const register =
    input.register !== undefined
      ? authorRegisterInput(registerSource as RegisterAuthoringInput, input.signer)
      : undefined;
  let current = engine.getScope(scopeId);
  if (!current) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  }
  if (policy !== undefined) {
    current = engine.registerResolutionPolicy(scopeId, policy, input.signer);
  }
  if (register !== undefined) {
    current = engine.configureResolutionRegister(scopeId, register, input.signer);
  }
  return {
    scope: current,
    scopeId,
    ...(policy !== undefined ? { policy } : {}),
    ...(register !== undefined ? { register } : {}),
    persisted: {
      policy: policy !== undefined,
      register: register !== undefined,
    },
  };
}
