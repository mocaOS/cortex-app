/**
 * Wave 53 §5 — standalone disposable workshop showcase handler.
 *
 * Owns the CLI showcase flow over the seeded workshop engine:
 *   - isolated, marked owned directory with safe cleanup (seed module);
 *   - credential-free first use with three real Ed25519 principals and a
 *     zero-provider default;
 *   - setup facts (real database location, active scope, projects, handbook);
 *   - signed-content resolution through an injectable resolver seam (the
 *     default reads verified signed evidence and approval audits, never
 *     register metadata alone);
 *   - record -> inspect quote -> request -> reviewer approval -> switch project
 *     -> preview / cancel / submit correction -> first read with repair paused
 *     -> independent support survives -> audit chain verification;
 *   - register-unavailable refusal with no personalized fallback;
 *   - optional external model choice with explicit consent, measured data sent,
 *     storage, cost, undo and withdrawal on a scripted provider seam.
 *
 * No shared CLI registration is edited here; `a19` wires
 * `runWorkshopShowcaseCommand` into the existing `showcase` command.
 */

import {
  canonicalize,
  createKnowledgePage,
  currentImpactRevisionForEngine,
  DECISION_STATEMENT_SCHEMA,
  decisionClaimKey,
  decisionContent,
  impactErrorDescriptor,
  listKnowledgePages,
  RESOLUTION_AUTHORITY_POLICY_SCHEMA,
  sha256Hex,
  verifySignature,
  type BeliefRecord,
  type EvidenceRecord,
  type PrincipalKeypair,
  type Resolution,
} from "@mocaos/cortex-core";
import { existsSync, readFileSync } from "node:fs";
import { resolve as resolvePath } from "node:path";

import {
  createWorkshopTranslator,
  resolveLocale,
  workshopMessage,
  type Locale,
  type ResolutionForDisplay,
  type WorkshopMessageKey,
  type WorkshopTranslator,
} from "./locales/index.ts";
import {
  createDisposableWorkshop,
  createWorkshopClock,
  setWorkshopRegisterAvailable,
  WORKSHOP_DEFAULT_ALLOWANCE,
  WORKSHOP_GRANT_ALLOWANCE,
  WORKSHOP_HANDBOOK_REVISION,
  WORKSHOP_PROJECT_IDS,
  WORKSHOP_REGISTER_REVISIONS,
  WORKSHOP_REQUEST_ALLOWANCE,
  WORKSHOP_SCENARIO_ID,
  WORKSHOP_SETTING,
  WORKSHOP_STORE_OWNER,
  WORKSHOP_STORE_SCHEMA,
  WORKSHOP_SCOPES,
  WORKSHOP_SUBJECT,
  WORKSHOP_TIMELINE,
  type WorkshopActors,
  type WorkshopClock,
  type WorkshopDemo,
  type WorkshopProjectId,
  type WorkshopSeedResult,
} from "./workshop-seed.ts";

// ---------------------------------------------------------------------------
// Frozen coordinates and local structural contracts
// ---------------------------------------------------------------------------

export const WORKSHOP_SHOWCASE_SCHEMA = "cortex/workshop-showcase@1" as const;
export const WORKSHOP_SHOWCASE_SCENARIO_ID = "workshop-2026-01-05" as const;
export const WORKSHOP_RESOLUTION_SCHEMA = "cortex/resolution@1" as const;
export const WORKSHOP_IMPACT_PREVIEW_SCHEMA = "cortex/impact-preview@1" as const;
export const WORKSHOP_SHOWCASE_UNIT = "hours" as const;
export const WORKSHOP_SHOWCASE_TITLE = "Main Hall workshop allowance" as const;
export const WORKSHOP_CORRECTION_QUOTE =
  "The Main Hall workshop allowance for the Trailhead project is corrected to 3 hours from Friday 15:00 UTC." as const;
export const WORKSHOP_PROJECTOR_QUOTE =
  "A project may borrow the projector for up to 24 hours." as const;
export const WORKSHOP_CORRECTION_EVIDENCE_ID = "ev:correction-trailhead" as const;
export const WORKSHOP_CORRECTION_BELIEF_ID = "bl:correction-trailhead" as const;
export const WORKSHOP_PROJECTOR_EVIDENCE_ID = "ev:projector-loan-v1" as const;
export const WORKSHOP_PROJECTOR_BELIEF_ID = "bl:projector-loan-v1" as const;
/** Friday 15:00 UTC in the seeded workshop week (before the Sunday windowEnd). */
export const WORKSHOP_SHOWCASE_CORRECTION_AT = Date.UTC(2026, 11, 25, 15, 0, 0);
export const WORKSHOP_SHOWCASE_INDEPENDENT_ID = "section:projector-loan" as const;

export const WORKSHOP_MUTATION_KINDS = [
  "correction",
  "expiry",
  "archiving",
  "revocation",
  "forget",
] as const;
export type WorkshopMutationKind = (typeof WORKSHOP_MUTATION_KINDS)[number];

export const WORKSHOP_WALKTHROUGH_ORDER = [
  "setup.database-location",
  "setup.active-scope",
  "record.handbook",
  "inspect.quote",
  "record.request",
  "authorize.reviewer",
  "approve.grant",
  "resolve.trailhead",
  "switch.project",
  "resolve.kiln",
  "preview.correction",
  "submit.correction",
  "verify.first-read",
  "verify.independent",
  "verify.audit",
] as const;
export type WorkshopWalkthroughStepId = (typeof WORKSHOP_WALKTHROUGH_ORDER)[number];

export const WORKSHOP_CORRECTION_AUDIT_ORDER = [
  "evidence.record",
  "belief.retract",
  "belief.assert",
  "belief.approve",
] as const;

export type WorkshopProjectKey = "trailhead" | "kiln";

export interface WorkshopProjectDescriptor {
  key: WorkshopProjectKey;
  id: string;
  nameKey: "cli.project.trailhead" | "cli.project.kiln";
  seedProjectId: WorkshopProjectId;
  scopeId: string;
  registerRevision: string;
}

export const WORKSHOP_SHOWCASE_PROJECTS: Readonly<Record<WorkshopProjectKey, WorkshopProjectDescriptor>> =
  Object.freeze({
    trailhead: {
      key: "trailhead",
      id: "project:trailhead",
      nameKey: "cli.project.trailhead",
      seedProjectId: WORKSHOP_PROJECT_IDS.projectA,
      scopeId: WORKSHOP_SCOPES.projectA,
      registerRevision: "workshop-register:trailhead@1",
    },
    kiln: {
      key: "kiln",
      id: "project:kiln",
      nameKey: "cli.project.kiln",
      seedProjectId: WORKSHOP_PROJECT_IDS.projectB,
      scopeId: WORKSHOP_SCOPES.projectB,
      registerRevision: "workshop-register:kiln@1",
    },
  });

export const WORKSHOP_DEFAULT_PROVIDER_CALLS = 0;

export interface WorkshopFixtureProjectIdentity {
  key: WorkshopProjectKey;
  scopeId: string;
  seedProjectId: WorkshopProjectId;
  requestEvidenceId: string;
  requestBeliefId: string;
  grantEvidenceId?: string;
  grantBeliefId?: string;
  allowedGrantEvidenceIds: readonly string[];
  allowedGrantBeliefIds: readonly string[];
  registerEvidenceId: string;
  registerRevision: string;
}

/**
 * Identity of one disposable owned workshop fixture. The default resolver and
 * previews are restricted to these exact evidence/belief ids in this exact
 * marked directory and database; arbitrary data never reaches demo judgment.
 */
export interface WorkshopFixtureIdentity {
  schema: "cortex/workshop-showcase-fixture@1";
  scenarioId: typeof WORKSHOP_SHOWCASE_SCENARIO_ID;
  seedScenarioId: string;
  dataDir: string;
  dbPath: string;
  markerPath: string;
  policyScopeId: string;
  authorityPolicyEvidenceId: string;
  handbookEvidenceId: string;
  handbookBeliefId: string;
  projectorEvidenceId: string;
  projectorBeliefId: string;
  actorPrincipalIds: { author: string; reviewer: string; reader: string };
  projects: Record<WorkshopProjectKey, WorkshopFixtureProjectIdentity>;
}

function createWorkshopFixtureIdentity(
  demo: WorkshopDemo,
  seed: WorkshopSeedResult,
  projector: { evidenceId: string; beliefId: string },
): WorkshopFixtureIdentity {
  const trailhead = seed.projects.projectA;
  const kiln = seed.projects.projectB;
  const trailheadGrantEvidenceId = trailhead.grant?.evidenceId;
  const trailheadGrantBeliefId = trailhead.grant?.beliefId;
  return {
    schema: "cortex/workshop-showcase-fixture@1",
    scenarioId: WORKSHOP_SHOWCASE_SCENARIO_ID,
    seedScenarioId: seed.scenarioId,
    dataDir: demo.paths.dataDir,
    dbPath: demo.paths.dbPath,
    markerPath: demo.paths.markerPath,
    policyScopeId: WORKSHOP_SCOPES.policy,
    authorityPolicyEvidenceId: seed.authorityPolicy.evidenceId,
    handbookEvidenceId: seed.handbook.evidenceId,
    handbookBeliefId: seed.handbook.beliefId,
    projectorEvidenceId: projector.evidenceId,
    projectorBeliefId: projector.beliefId,
    actorPrincipalIds: {
      author: seed.actors.author.principalId,
      reviewer: seed.actors.reviewer.principalId,
      reader: seed.actors.reader.principalId,
    },
    projects: {
      trailhead: {
        key: "trailhead",
        scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
        seedProjectId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.seedProjectId,
        requestEvidenceId: trailhead.request.evidenceId,
        requestBeliefId: trailhead.request.beliefId,
        ...(trailheadGrantEvidenceId ? { grantEvidenceId: trailheadGrantEvidenceId } : {}),
        ...(trailheadGrantBeliefId ? { grantBeliefId: trailheadGrantBeliefId } : {}),
        allowedGrantEvidenceIds: [
          ...(trailheadGrantEvidenceId ? [trailheadGrantEvidenceId] : []),
          WORKSHOP_CORRECTION_EVIDENCE_ID,
        ],
        allowedGrantBeliefIds: [
          ...(trailheadGrantBeliefId ? [trailheadGrantBeliefId] : []),
          WORKSHOP_CORRECTION_BELIEF_ID,
        ],
        registerEvidenceId: trailhead.register.evidenceId,
        registerRevision: trailhead.register.revision,
      },
      kiln: {
        key: "kiln",
        scopeId: WORKSHOP_SHOWCASE_PROJECTS.kiln.scopeId,
        seedProjectId: WORKSHOP_SHOWCASE_PROJECTS.kiln.seedProjectId,
        requestEvidenceId: kiln.request.evidenceId,
        requestBeliefId: kiln.request.beliefId,
        allowedGrantEvidenceIds: [],
        allowedGrantBeliefIds: [],
        registerEvidenceId: kiln.register.evidenceId,
        registerRevision: kiln.register.revision,
      },
    },
  };
}

function workshopFixtureMatchesEngine(
  engine: WorkshopDemo["engine"],
  fixture: WorkshopFixtureIdentity | undefined,
): boolean {
  if (!fixture || fixture.schema !== "cortex/workshop-showcase-fixture@1") return false;
  if (
    fixture.scenarioId !== WORKSHOP_SHOWCASE_SCENARIO_ID ||
    fixture.seedScenarioId !== WORKSHOP_SCENARIO_ID ||
    fixture.policyScopeId !== WORKSHOP_SCOPES.policy
  ) {
    return false;
  }
  try {
    if (!existsSync(fixture.markerPath)) return false;
    const marker = JSON.parse(readFileSync(fixture.markerPath, "utf8")) as Record<string, unknown>;
    if (
      marker["schema"] !== WORKSHOP_STORE_SCHEMA ||
      marker["owner"] !== WORKSHOP_STORE_OWNER ||
      marker["scenarioId"] !== WORKSHOP_SCENARIO_ID ||
      typeof marker["dataDir"] !== "string" ||
      resolvePath(marker["dataDir"]) !== resolvePath(fixture.dataDir)
    ) {
      return false;
    }
    const database = engine.db.prepare("PRAGMA database_list").get() as
      | { file?: string }
      | undefined;
    if (!database?.file || resolvePath(database.file) !== resolvePath(fixture.dbPath)) {
      return false;
    }
    if (
      !engine.getEvidence(fixture.authorityPolicyEvidenceId) ||
      !engine.getEvidence(fixture.handbookEvidenceId) ||
      !engine.getBelief(fixture.handbookBeliefId) ||
      !engine.getEvidence(fixture.projectorEvidenceId) ||
      !engine.getBelief(fixture.projectorBeliefId)
    ) {
      return false;
    }
    for (const project of Object.values(fixture.projects)) {
      if (
        project.scopeId !== WORKSHOP_SHOWCASE_PROJECTS[project.key].scopeId ||
        project.seedProjectId !== WORKSHOP_SHOWCASE_PROJECTS[project.key].seedProjectId ||
        !engine.getEvidence(project.requestEvidenceId) ||
        !engine.getBelief(project.requestBeliefId) ||
        !engine.getEvidence(project.registerEvidenceId)
      ) {
        return false;
      }
      if (
        project.grantEvidenceId &&
        (!engine.getEvidence(project.grantEvidenceId) ||
          !engine.getBelief(project.grantBeliefId ?? ""))
      ) {
        return false;
      }
    }
    for (const principalId of [
      fixture.actorPrincipalIds.author,
      fixture.actorPrincipalIds.reviewer,
      fixture.actorPrincipalIds.reader,
    ]) {
      if (!engine.getPrincipal(principalId)) return false;
    }
    for (const scopeId of Object.values(WORKSHOP_SCOPES)) {
      if (!engine.getScope(scopeId)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface WorkshopResolutionRequest {
  subject: string;
  setting: string;
}

export interface WorkshopResolutionLocator {
  kind: "page" | "section" | "lines" | "table_cell" | "xml_path" | "image" | "document";
  sourceUri?: string;
  section?: string;
  [key: string]: unknown;
}

export interface WorkshopSourceRef {
  scopeId: string;
  evidenceId: string;
  contentHash: string;
  quote: string;
  locator?: WorkshopResolutionLocator;
  beliefId?: string;
  approvalAuditHash?: string;
}

export type WorkshopResolutionState = "supported" | "partial" | "contested" | "unknown";
export type WorkshopResolutionReason =
  | "authorized_grant"
  | "applicable_default"
  | "missing_support"
  | "ambiguous_subject"
  | "incomplete_coverage"
  | "conflict"
  | "budget";

export interface WorkshopResolution {
  schema: typeof WORKSHOP_RESOLUTION_SCHEMA;
  state: WorkshopResolutionState;
  reason: WorkshopResolutionReason;
  asOfValid: number;
  asOfRecorded: number;
  policyRevision: string;
  coverage?: { method: "register" | "snapshot"; revision: string };
  basis: WorkshopSourceRef[];
  alternatives: WorkshopSourceRef[];
  missing: string[];
  conclusion?: { value: string; unit?: string; validAt?: number; invalidAt?: number };
  instruction: false;
}

export const WORKSHOP_RESOLUTION_MISSING_ALLOWLIST = [
  "subject",
  "setting",
  "value",
  "unit",
  "validAt",
  "invalidAt",
  "basis",
  "alternatives",
  "coverage",
  "policy",
  "approval",
  "register",
  "revision",
  "quote",
] as const;

export interface WorkshopReturnedExcerpt {
  scopeId: string;
  evidenceId: string;
  content: string;
}

export interface WorkshopResolverInput {
  engine: WorkshopDemo["engine"];
  scopeId: string;
  projectKey: WorkshopProjectKey;
  projectId: string;
  seedProjectId: WorkshopProjectId;
  request: WorkshopResolutionRequest;
  asOfValid: number;
  asOfRecorded: number;
  locale: Locale;
}

export type WorkshopResolver = (
  input: WorkshopResolverInput,
) => WorkshopResolution | Promise<WorkshopResolution>;

// ---------------------------------------------------------------------------
// Typed errors (shared W53 codes, localized display copy)
// ---------------------------------------------------------------------------

export type WorkshopShowcaseErrorCode =
  | "impact.preview_stale"
  | "impact.preview_forbidden"
  | "impact.preview_scope_mismatch"
  | "impact.preview_cancelled"
  | "impact.preview_already_submitted"
  | "impact.invalid_request"
  | "impact.register_unavailable"
  | "impact.mutation_unsupported"
  | "impact.consent_required"
  | "resolution.invalid"
  | "resolution.unsupported_extension"
  | "approval.self"
  | "approval.hash_mismatch"
  | "approval.late"
  | "workshop.locale_key_missing"
  | "workshop.missing_param"
  | "workshop.invalid_argument"
  | "workshop.store_not_owned";

const WORKSHOP_ERROR_META: Record<
  WorkshopShowcaseErrorCode,
  { httpStatus: number; messageKey: WorkshopMessageKey }
> = {
  "impact.preview_stale": { httpStatus: 409, messageKey: "error.impact_preview_stale" },
  "impact.preview_forbidden": { httpStatus: 403, messageKey: "error.impact_preview_forbidden" },
  "impact.preview_scope_mismatch": {
    httpStatus: 403,
    messageKey: "error.impact_preview_scope_mismatch",
  },
  "impact.preview_cancelled": { httpStatus: 409, messageKey: "error.impact_preview_cancelled" },
  "impact.preview_already_submitted": {
    httpStatus: 409,
    messageKey: "error.impact_preview_already_submitted",
  },
  "impact.invalid_request": { httpStatus: 400, messageKey: "error.impact_invalid_request" },
  "impact.register_unavailable": {
    httpStatus: 503,
    messageKey: "error.impact_register_unavailable",
  },
  "impact.mutation_unsupported": {
    httpStatus: 400,
    messageKey: "error.impact_mutation_unsupported",
  },
  "impact.consent_required": { httpStatus: 400, messageKey: "error.impact_consent_required" },
  "resolution.invalid": { httpStatus: 400, messageKey: "error.resolution_invalid" },
  "resolution.unsupported_extension": {
    httpStatus: 400,
    messageKey: "error.resolution_unsupported",
  },
  "approval.self": { httpStatus: 403, messageKey: "error.approval_self" },
  "approval.hash_mismatch": { httpStatus: 403, messageKey: "error.approval_hash" },
  "approval.late": { httpStatus: 403, messageKey: "error.impact_preview_forbidden" },
  "workshop.locale_key_missing": { httpStatus: 400, messageKey: "error.resolution_invalid" },
  "workshop.missing_param": { httpStatus: 400, messageKey: "error.impact_invalid_request" },
  "workshop.invalid_argument": { httpStatus: 400, messageKey: "error.impact_invalid_request" },
  "workshop.store_not_owned": { httpStatus: 400, messageKey: "error.impact_invalid_request" },
};

export class WorkshopShowcaseError extends Error {
  readonly code: WorkshopShowcaseErrorCode;
  readonly httpStatus: number;
  readonly messageKey: WorkshopMessageKey;
  readonly details?: Record<string, unknown>;

  constructor(
    code: WorkshopShowcaseErrorCode,
    message?: string,
    details?: Record<string, unknown>,
  ) {
    super(message ? `${code}: ${message}` : code);
    this.name = "WorkshopShowcaseError";
    this.code = code;
    this.httpStatus = WORKSHOP_ERROR_META[code]?.httpStatus ?? 422;
    this.messageKey = WORKSHOP_ERROR_META[code]?.messageKey ?? "error.impact_invalid_request";
    this.details = details;
  }
}

export function httpStatusForWorkshopShowcaseError(code: string): number {
  return (
    WORKSHOP_ERROR_META[code as WorkshopShowcaseErrorCode]?.httpStatus ?? 422
  );
}

export function describeWorkshopShowcaseError(
  code: WorkshopShowcaseErrorCode,
  localeInput: Locale | string | null | undefined = "en",
): { code: string; httpStatus: number; messageKey: string; message: string } {
  const meta = WORKSHOP_ERROR_META[code] ?? WORKSHOP_ERROR_META["impact.invalid_request"];
  return {
    code,
    httpStatus: meta.httpStatus,
    messageKey: meta.messageKey,
    message: workshopMessage(localeInput, meta.messageKey),
  };
}

// ---------------------------------------------------------------------------
// Pure validation helpers (no test-only imports)
// ---------------------------------------------------------------------------

const SHA256_HEX = /^[0-9a-f]{64}$/u;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isUtcMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function workshopDigest(value: unknown): string {
  return sha256Hex(canonicalize(value));
}

function quoteContentHash(quote: string): string {
  return sha256Hex(JSON.stringify(quote));
}

function validateSourceRef(value: unknown, path: string): string[] {
  const issues: string[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [`${path}: expected object`];
  }
  const ref = value as Record<string, unknown>;
  for (const field of ["scopeId", "evidenceId", "contentHash", "quote"]) {
    if (!isNonEmptyString(ref[field])) issues.push(`${path}.${field}: required string`);
  }
  if (isNonEmptyString(ref["contentHash"]) && !SHA256_HEX.test(ref["contentHash"])) {
    issues.push(`${path}.contentHash: expected 64 lowercase hex chars`);
  }
  for (const optional of ["beliefId", "approvalAuditHash"]) {
    if (ref[optional] !== undefined && !isNonEmptyString(ref[optional])) {
      issues.push(`${path}.${optional}: expected nonempty string`);
    }
  }
  if (ref["locator"] !== undefined) {
    const locator = ref["locator"];
    if (
      typeof locator !== "object" ||
      locator === null ||
      Array.isArray(locator) ||
      !isNonEmptyString((locator as Record<string, unknown>)["kind"])
    ) {
      issues.push(`${path}.locator: expected object with kind`);
    }
  }
  return issues;
}

/** State-specific constraints from spec §4.3. Returns safe issue strings. */
export function validateWorkshopResolution(value: unknown): string[] {
  const issues: string[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["resolution: expected object"];
  }
  const r = value as Record<string, unknown>;
  if (r["schema"] !== WORKSHOP_RESOLUTION_SCHEMA) {
    issues.push(`resolution.schema: expected ${WORKSHOP_RESOLUTION_SCHEMA}`);
  }
  if (!["supported", "partial", "contested", "unknown"].includes(String(r["state"]))) {
    issues.push("resolution.state: invalid enum");
  }
  if (
    ![
      "authorized_grant",
      "applicable_default",
      "missing_support",
      "ambiguous_subject",
      "incomplete_coverage",
      "conflict",
      "budget",
    ].includes(String(r["reason"]))
  ) {
    issues.push("resolution.reason: invalid enum");
  }
  for (const field of ["asOfValid", "asOfRecorded"]) {
    if (!isUtcMs(r[field])) issues.push(`resolution.${field}: expected UTC ms integer`);
  }
  if (!isNonEmptyString(r["policyRevision"])) {
    issues.push("resolution.policyRevision: required nonempty string");
  }
  if (r["instruction"] !== false) issues.push("resolution.instruction: must be false");
  if (!Array.isArray(r["basis"])) issues.push("resolution.basis: expected array");
  if (!Array.isArray(r["alternatives"])) issues.push("resolution.alternatives: expected array");
  if (!Array.isArray(r["missing"])) issues.push("resolution.missing: expected array");

  const basis = Array.isArray(r["basis"]) ? r["basis"] : [];
  const alternatives = Array.isArray(r["alternatives"]) ? r["alternatives"] : [];
  basis.forEach((ref, index) => issues.push(...validateSourceRef(ref, `basis[${index}]`)));
  alternatives.forEach((ref, index) =>
    issues.push(...validateSourceRef(ref, `alternatives[${index}]`)),
  );

  const missing = Array.isArray(r["missing"]) ? r["missing"] : [];
  const allow = new Set<string>(WORKSHOP_RESOLUTION_MISSING_ALLOWLIST);
  for (const field of missing) {
    if (typeof field !== "string" || !allow.has(field)) {
      issues.push(`resolution.missing: ${String(field)} not in finite allowlist`);
    }
  }

  if (r["coverage"] !== undefined) {
    const coverage = r["coverage"];
    if (typeof coverage !== "object" || coverage === null || Array.isArray(coverage)) {
      issues.push("resolution.coverage: expected object");
    } else {
      const c = coverage as Record<string, unknown>;
      if (c["method"] !== "register" && c["method"] !== "snapshot") {
        issues.push("resolution.coverage.method: expected register or snapshot");
      }
      if (!isNonEmptyString(c["revision"])) {
        issues.push("resolution.coverage.revision: required nonempty string");
      }
    }
  }

  const state = r["state"] as WorkshopResolutionState | undefined;
  const reason = r["reason"] as WorkshopResolutionReason | undefined;
  const conclusion = r["conclusion"];
  const hasConclusion = conclusion !== undefined;
  if (hasConclusion) {
    if (typeof conclusion !== "object" || conclusion === null || Array.isArray(conclusion)) {
      issues.push("resolution.conclusion: expected object");
    } else {
      const c = conclusion as Record<string, unknown>;
      if (!isNonEmptyString(c["value"])) {
        issues.push("resolution.conclusion.value: required nonempty string");
      }
      if (c["unit"] !== undefined && !isNonEmptyString(c["unit"])) {
        issues.push("resolution.conclusion.unit: expected nonempty string");
      }
      for (const field of ["validAt", "invalidAt"]) {
        if (c[field] !== undefined && !isUtcMs(c[field])) {
          issues.push(`resolution.conclusion.${field}: expected UTC ms integer`);
        }
      }
      if (
        isUtcMs(c["validAt"]) &&
        isUtcMs(c["invalidAt"]) &&
        (c["invalidAt"] as number) <= (c["validAt"] as number)
      ) {
        issues.push("resolution.conclusion: validAt must be < invalidAt (half-open)");
      }
    }
  }

  if (state === "supported") {
    if (!["authorized_grant", "applicable_default"].includes(reason ?? "")) {
      issues.push("supported.reason: expected authorized_grant or applicable_default");
    }
    if (!hasConclusion) issues.push("supported.conclusion: required");
    if (basis.length === 0) issues.push("supported.basis: must be nonempty");
    if (r["coverage"] === undefined) {
      issues.push("supported.coverage: verified coverage revision required");
    }
  } else if (state === "partial") {
    if (
      !["missing_support", "ambiguous_subject", "incomplete_coverage", "budget"].includes(
        reason ?? "",
      )
    ) {
      issues.push("partial.reason: invalid for partial");
    }
    if (hasConclusion) issues.push("partial.conclusion: only supported may supply a value");
    if (missing.length === 0) issues.push("partial.missing: must name the missing fact");
  } else if (state === "contested") {
    if (reason !== "conflict") issues.push("contested.reason: must be conflict");
    if (hasConclusion) issues.push("contested.conclusion: only supported may supply a value");
    if (alternatives.length < 2) {
      issues.push("contested.alternatives: both visible positions require sources");
    }
  } else if (state === "unknown") {
    if (
      !["missing_support", "incomplete_coverage", "ambiguous_subject", "budget"].includes(
        reason ?? "",
      )
    ) {
      issues.push("unknown.reason: expected a safe abstention reason");
    }
    if (hasConclusion) issues.push("unknown.conclusion: only supported may supply a value");
    if (basis.length > 0) issues.push("unknown.basis: must have no answer-bearing material");
    if (alternatives.length > 0) issues.push("unknown.alternatives: must be empty");
  }
  if (state !== "supported" && hasConclusion) {
    issues.push("resolution.conclusion: only supported may supply a resolved value");
  }
  if (
    state === "supported" &&
    reason === "authorized_grant" &&
    !basis.some((ref) => (ref as WorkshopSourceRef).approvalAuditHash)
  ) {
    issues.push("supported.basis: authorized_grant requires approval attribution");
  }
  return issues;
}

/** Every basis/alternative exact quote must occur in a returned excerpt. */
export function validateWorkshopReturnedExcerpts(
  resolution: WorkshopResolution,
  excerpts: readonly WorkshopReturnedExcerpt[],
): string[] {
  const issues: string[] = [];
  for (const ref of [...resolution.basis, ...resolution.alternatives]) {
    const found = excerpts.some(
      (excerpt) =>
        excerpt.scopeId === ref.scopeId &&
        excerpt.evidenceId === ref.evidenceId &&
        excerpt.content.includes(ref.quote),
    );
    if (!found) issues.push(`quote_missing:${ref.scopeId}:${ref.evidenceId}`);
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Impact preview contract + stale-submit session
// ---------------------------------------------------------------------------

export interface WorkshopImpactArtifact {
  id: string;
  kind:
    | "derivation"
    | "page_section"
    | "compiled_skill"
    | "handoff"
    | "sync_copy"
    | "evidence"
    | "belief";
  scopeId: string;
  version: string;
  digest: string;
  reliesOn: string[];
  independentlySupported?: boolean;
  description?: string;
}

export interface WorkshopImpactSyncEffect {
  replicaId: string;
  status: "acknowledged" | "unknown_offline";
  receiptId?: string;
  tombstoneId?: string;
  seq?: number;
  appliedAt?: number;
  lastVerifiedRevision?: string;
  lastSeenAt?: number;
}

export interface WorkshopImpactEffects {
  localVerified: {
    changedIds: string[];
    deletedLocal: boolean;
    certificate?: string;
  };
  acknowledgedCopies: WorkshopImpactSyncEffect[];
  unknownOfflineCopies: WorkshopImpactSyncEffect[];
  remoteErasureClaimed: false;
  localCertificateScope: "local_store_only";
}

export interface WorkshopImpactConfirmation {
  labelKey: WorkshopMessageKey;
  confirmKey: WorkshopMessageKey;
  descriptionKey: WorkshopMessageKey;
  requiresApproval: boolean;
}

export interface WorkshopImpactApproval {
  scopeId: string;
  approverId: string;
  approverKind: "human" | "curator";
  payloadHash: string;
  auditHash: string;
  approvedAt: number;
}

export interface WorkshopImpactPreview {
  schema: typeof WORKSHOP_IMPACT_PREVIEW_SCHEMA;
  previewId: string;
  scopeId: string;
  actorId: string;
  producerId: string;
  mutationKind: WorkshopMutationKind;
  mutationId: string;
  subject: string;
  setting: string;
  revision: string;
  digest: string;
  targetVersion: string;
  asOfValid: number;
  asOfRecorded: number;
  readOnly: true;
  authorization: {
    actorId: string;
    scopeId: string;
    role: "author" | "reviewer" | "reader";
    authorized: boolean;
  };
  approval?: WorkshopImpactApproval;
  affected: {
    derivations: WorkshopImpactArtifact[];
    pageFreshness: WorkshopImpactArtifact[];
    skillChecks: WorkshopImpactArtifact[];
    handoffs: WorkshopImpactArtifact[];
    syncCopies: WorkshopImpactArtifact[];
  };
  preserved: WorkshopImpactArtifact[];
  effects: WorkshopImpactEffects;
  warnings: string[];
  confirmation: WorkshopImpactConfirmation;
  instruction: false;
}

export interface WorkshopImpactCurrentState {
  scopeId: string;
  revision: string;
  digest: string;
  assignmentRevision?: string;
  authorization: {
    actorId: string;
    scopeId: string;
    authorized: boolean;
    approvalPayloadHash?: string;
    approvalAuditHash?: string;
  };
  targetVersion?: string;
  targetVersions?: Record<string, string>;
}

export interface WorkshopImpactSubmitInput {
  previewId: string;
  scopeId: string;
  actorId: string;
  mutationKind: WorkshopMutationKind;
  expectedRevision: string;
  expectedDigest: string;
}

export type WorkshopImpactSubmitCheck =
  | { ok: true; previewId: string }
  | {
      ok: false;
      code: WorkshopShowcaseErrorCode;
      httpStatus: number;
      messageKey: WorkshopMessageKey;
      statusKey: WorkshopMessageKey;
      details: Record<string, string>;
    };

function rejectSubmit(
  code: WorkshopShowcaseErrorCode,
  statusKey: WorkshopMessageKey,
  details: Record<string, string>,
): WorkshopImpactSubmitCheck {
  const meta = WORKSHOP_ERROR_META[code];
  return {
    ok: false,
    code,
    httpStatus: meta.httpStatus,
    messageKey: meta.messageKey,
    statusKey,
    details,
  };
}

const MUTATION_IDS: Record<WorkshopMutationKind, string> = {
  correction: "mutation:correction-trailhead",
  expiry: "mutation:expiry-trailhead",
  archiving: "mutation:archive-request-trailhead",
  revocation: "mutation:revoke-trailhead",
  forget: "mutation:forget-grant-trailhead",
};

const MUTATION_REQUIRES_APPROVAL: Record<WorkshopMutationKind, boolean> = {
  correction: true,
  expiry: false,
  archiving: false,
  revocation: true,
  forget: true,
};

export const WORKSHOP_MUTATION_KEYS: Record<
  WorkshopMutationKind,
  { labelKey: WorkshopMessageKey; confirmKey: WorkshopMessageKey; descriptionKey: WorkshopMessageKey }
> = {
  correction: {
    labelKey: "mutation.correction.label",
    confirmKey: "mutation.correction.confirm",
    descriptionKey: "mutation.correction.description",
  },
  expiry: {
    labelKey: "mutation.expiry.label",
    confirmKey: "mutation.expiry.confirm",
    descriptionKey: "mutation.expiry.description",
  },
  archiving: {
    labelKey: "mutation.archiving.label",
    confirmKey: "mutation.archiving.confirm",
    descriptionKey: "mutation.archiving.description",
  },
  revocation: {
    labelKey: "mutation.revocation.label",
    confirmKey: "mutation.revocation.confirm",
    descriptionKey: "mutation.revocation.description",
  },
  forget: {
    labelKey: "mutation.forget.label",
    confirmKey: "mutation.forget.confirm",
    descriptionKey: "mutation.forget.description",
  },
};

function validateImpactArtifact(value: unknown, path: string): string[] {
  const issues: string[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [`${path}: expected object`];
  }
  const a = value as Record<string, unknown>;
  for (const field of ["id", "scopeId", "version", "kind"]) {
    if (!isNonEmptyString(a[field])) issues.push(`${path}.${field}: required string`);
  }
  if (!isNonEmptyString(a["digest"]) || !SHA256_HEX.test(a["digest"] as string)) {
    issues.push(`${path}.digest: expected 64 lowercase hex chars`);
  }
  if (!Array.isArray(a["reliesOn"])) issues.push(`${path}.reliesOn: expected array`);
  return issues;
}

/** Validate the read-only preview and its state-specific invariants. */
export function validateWorkshopImpactPreview(value: unknown): string[] {
  const issues: string[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["preview: expected object"];
  }
  const p = value as Record<string, unknown>;
  if (p["schema"] !== WORKSHOP_IMPACT_PREVIEW_SCHEMA) {
    issues.push(`preview.schema: expected ${WORKSHOP_IMPACT_PREVIEW_SCHEMA}`);
  }
  for (const field of [
    "previewId",
    "scopeId",
    "actorId",
    "producerId",
    "mutationId",
    "subject",
    "setting",
    "revision",
    "targetVersion",
  ]) {
    if (!isNonEmptyString(p[field])) issues.push(`preview.${field}: required nonempty string`);
  }
  const kind = p["mutationKind"] as WorkshopMutationKind | undefined;
  if (!kind || !WORKSHOP_MUTATION_KINDS.includes(kind)) {
    issues.push("preview.mutationKind: invalid enum");
  }
  if (!isNonEmptyString(p["digest"]) || !SHA256_HEX.test(p["digest"] as string)) {
    issues.push("preview.digest: expected 64 lowercase hex chars");
  }
  for (const field of ["asOfValid", "asOfRecorded"]) {
    if (!isUtcMs(p[field])) issues.push(`preview.${field}: expected UTC ms integer`);
  }
  if (p["readOnly"] !== true) issues.push("preview.readOnly: must be true");
  if (p["instruction"] !== false) issues.push("preview.instruction: must be false");

  const authorization = p["authorization"];
  if (typeof authorization !== "object" || authorization === null || Array.isArray(authorization)) {
    issues.push("preview.authorization: expected object");
  } else {
    const a = authorization as Record<string, unknown>;
    if (a["actorId"] !== p["actorId"]) issues.push("preview.authorization.actorId: mismatch");
    if (a["scopeId"] !== p["scopeId"]) issues.push("preview.authorization.scopeId: mismatch");
    if (typeof a["authorized"] !== "boolean") {
      issues.push("preview.authorization.authorized: expected boolean");
    }
    if (!["author", "reviewer", "reader"].includes(String(a["role"]))) {
      issues.push("preview.authorization.role: invalid");
    }
  }

  if (kind) {
    if (p["mutationId"] !== MUTATION_IDS[kind]) {
      issues.push("preview.mutationId: mutation mismatch");
    }
    const requiresApproval = MUTATION_REQUIRES_APPROVAL[kind];
    const approval = p["approval"];
    if (requiresApproval) {
      if (typeof approval !== "object" || approval === null || Array.isArray(approval)) {
        issues.push("preview.approval: required for mutation kind");
      } else {
        const a = approval as Record<string, unknown>;
        if (a["approverId"] === p["producerId"]) {
          issues.push("preview.approval: producer cannot self-approve");
        }
        if (a["approverKind"] !== "human" && a["approverKind"] !== "curator") {
          issues.push("preview.approval.approverKind: expected human or curator");
        }
        if (!isNonEmptyString(a["payloadHash"]) || !SHA256_HEX.test(a["payloadHash"] as string)) {
          issues.push("preview.approval.payloadHash: expected 64 lowercase hex");
        }
        if (!isNonEmptyString(a["auditHash"]) || !SHA256_HEX.test(a["auditHash"] as string)) {
          issues.push("preview.approval.auditHash: expected 64 lowercase hex");
        }
        if (!isUtcMs(a["approvedAt"])) {
          issues.push("preview.approval.approvedAt: expected UTC ms integer");
        } else if (
          isUtcMs(p["asOfRecorded"]) &&
          (a["approvedAt"] as number) > (p["asOfRecorded"] as number)
        ) {
          issues.push("preview.approval: approval recorded after preview clock");
        }
      }
    } else if (approval !== undefined) {
      issues.push("preview.approval: unexpected for mutation kind");
    }
  }

  const affected = p["affected"];
  if (typeof affected !== "object" || affected === null || Array.isArray(affected)) {
    issues.push("preview.affected: expected object");
  } else {
    const a = affected as Record<string, unknown>;
    for (const bucket of ["derivations", "pageFreshness", "skillChecks", "handoffs", "syncCopies"]) {
      const list = a[bucket];
      if (!Array.isArray(list)) {
        issues.push(`preview.affected.${bucket}: expected array`);
        continue;
      }
      list.forEach((entry, index) =>
        issues.push(...validateImpactArtifact(entry, `affected.${bucket}[${index}]`)),
      );
    }
  }

  const preserved = p["preserved"];
  if (!Array.isArray(preserved)) {
    issues.push("preview.preserved: expected array");
  } else {
    preserved.forEach((entry, index) => {
      issues.push(...validateImpactArtifact(entry, `preserved[${index}]`));
      if ((entry as Record<string, unknown>)["independentlySupported"] !== true) {
        issues.push(`preserved[${index}].independentlySupported: must be true`);
      }
    });
  }

  const effects = p["effects"];
  if (typeof effects !== "object" || effects === null || Array.isArray(effects)) {
    issues.push("preview.effects: expected object");
  } else {
    const e = effects as Record<string, unknown>;
    const local = e["localVerified"];
    if (typeof local !== "object" || local === null || Array.isArray(local)) {
      issues.push("preview.effects.localVerified: expected object");
    } else {
      const l = local as Record<string, unknown>;
      if (!Array.isArray(l["changedIds"]) || l["changedIds"].length === 0) {
        issues.push("preview.effects.localVerified.changedIds: must be nonempty");
      }
      if (typeof l["deletedLocal"] !== "boolean") {
        issues.push("preview.effects.localVerified.deletedLocal: expected boolean");
      }
    }
    const acknowledged = Array.isArray(e["acknowledgedCopies"]) ? e["acknowledgedCopies"] : null;
    const unknown = Array.isArray(e["unknownOfflineCopies"]) ? e["unknownOfflineCopies"] : null;
    if (!acknowledged) issues.push("preview.effects.acknowledgedCopies: expected array");
    if (!unknown) issues.push("preview.effects.unknownOfflineCopies: expected array");
    const seenAcknowledged = new Set<string>();
    for (const [label, list, expectedStatus] of [
      ["acknowledgedCopies", acknowledged ?? [], "acknowledged"],
      ["unknownOfflineCopies", unknown ?? [], "unknown_offline"],
    ] as const) {
      for (const [index, copy] of list.entries()) {
        if (typeof copy !== "object" || copy === null || Array.isArray(copy)) {
          issues.push(`preview.effects.${label}[${index}]: expected object`);
          continue;
        }
        const c = copy as Record<string, unknown>;
        if (!isNonEmptyString(c["replicaId"])) {
          issues.push(`preview.effects.${label}[${index}].replicaId: required`);
        }
        if (c["status"] !== expectedStatus) {
          issues.push(`preview.effects.${label}[${index}].status: expected ${expectedStatus}`);
        }
        if (expectedStatus === "acknowledged" && !isNonEmptyString(c["receiptId"])) {
          issues.push(`preview.effects.${label}[${index}].receiptId: required`);
        }
        if (expectedStatus === "acknowledged" && isNonEmptyString(c["replicaId"])) {
          seenAcknowledged.add(c["replicaId"] as string);
        }
      }
    }
    for (const copy of unknown ?? []) {
      const replicaId = (copy as Record<string, unknown>)["replicaId"];
      if (typeof replicaId === "string" && seenAcknowledged.has(replicaId)) {
        issues.push(`preview.effects: replica ${replicaId} appears in both copy lists`);
      }
    }
    if (e["remoteErasureClaimed"] !== false) {
      issues.push("preview.effects.remoteErasureClaimed: must be false");
    }
    if (e["localCertificateScope"] !== "local_store_only") {
      issues.push("preview.effects.localCertificateScope: must be local_store_only");
    }
  }

  if (!Array.isArray(p["warnings"])) issues.push("preview.warnings: expected array");
  const confirmation = p["confirmation"];
  if (typeof confirmation !== "object" || confirmation === null || Array.isArray(confirmation)) {
    issues.push("preview.confirmation: expected object");
  } else if (kind) {
    const c = confirmation as Record<string, unknown>;
    const expectedKeys = WORKSHOP_MUTATION_KEYS[kind];
    if (c["labelKey"] !== expectedKeys.labelKey) {
      issues.push("preview.confirmation.labelKey: mutation-specific label required");
    }
    if (c["confirmKey"] !== expectedKeys.confirmKey) {
      issues.push("preview.confirmation.confirmKey: mutation-specific confirm required");
    }
    if (c["descriptionKey"] !== expectedKeys.descriptionKey) {
      issues.push("preview.confirmation.descriptionKey: mismatch");
    }
    if (c["requiresApproval"] !== MUTATION_REQUIRES_APPROVAL[kind]) {
      issues.push("preview.confirmation.requiresApproval: mismatch");
    }
  }
  return issues;
}

/** Pure submit guard: recheck scope, authorization, approval, revision, digest and version. */
export function checkWorkshopImpactSubmit(
  preview: WorkshopImpactPreview,
  current: WorkshopImpactCurrentState,
  submit: WorkshopImpactSubmitInput,
): WorkshopImpactSubmitCheck {
  const previewIssues = validateWorkshopImpactPreview(preview);
  if (previewIssues.length > 0) {
    return rejectSubmit("impact.invalid_request", "status.stale", {
      reason: "invalid_preview",
      issues: previewIssues.join("|"),
    });
  }
  if (submit.previewId !== preview.previewId) {
    return rejectSubmit("impact.invalid_request", "status.stale", {
      reason: "preview_id_mismatch",
    });
  }
  if (
    submit.scopeId !== preview.scopeId ||
    current.scopeId !== preview.scopeId ||
    current.authorization.scopeId !== preview.scopeId
  ) {
    return rejectSubmit("impact.preview_scope_mismatch", "status.scopeMismatch", {
      reason: "scope_changed",
    });
  }
  if (
    submit.actorId !== preview.actorId ||
    current.authorization.actorId !== preview.actorId ||
    !current.authorization.authorized ||
    !preview.authorization.authorized
  ) {
    return rejectSubmit("impact.preview_forbidden", "status.forbidden", {
      reason: "authorization_changed",
    });
  }
  if (submit.mutationKind !== preview.mutationKind) {
    return rejectSubmit("impact.invalid_request", "status.stale", {
      reason: "mutation_mismatch",
    });
  }
  if (preview.confirmation.requiresApproval) {
    const expected = preview.approval;
    if (
      !expected ||
      current.authorization.approvalPayloadHash !== expected.payloadHash ||
      current.authorization.approvalAuditHash !== expected.auditHash
    ) {
      return rejectSubmit("impact.preview_forbidden", "status.forbidden", {
        reason: "approval_changed",
      });
    }
  }
  if (
    submit.expectedRevision !== preview.revision ||
    current.revision !== preview.revision ||
    (current.assignmentRevision !== undefined &&
      current.assignmentRevision !== preview.revision)
  ) {
    return rejectSubmit("impact.preview_stale", "status.stale", { reason: "revision_changed" });
  }
  if (submit.expectedDigest !== preview.digest || current.digest !== preview.digest) {
    return rejectSubmit("impact.preview_stale", "status.stale", { reason: "digest_changed" });
  }
  if (
    (current.targetVersion !== undefined && current.targetVersion !== preview.targetVersion) ||
    Object.entries(current.targetVersions ?? {}).some(
      ([target, version]) =>
        target === preview.mutationId &&
        version !== preview.targetVersion &&
        !preview.affected.syncCopies.every((artifact) => artifact.version !== version),
    )
  ) {
    return rejectSubmit("impact.preview_stale", "status.stale", {
      reason: "affected_version_changed",
    });
  }
  return { ok: true, previewId: preview.previewId };
}

export type WorkshopImpactSessionStatus = "previewed" | "submitted" | "cancelled";

export interface WorkshopImpactPreviewSession {
  preview: WorkshopImpactPreview;
  status: WorkshopImpactSessionStatus;
  lastRejection?: {
    code: WorkshopShowcaseErrorCode;
    statusKey: WorkshopMessageKey;
    details: Record<string, string>;
  };
  commitResult?: unknown;
}

export function createWorkshopImpactPreviewSession(
  preview: WorkshopImpactPreview,
): WorkshopImpactPreviewSession {
  const issues = validateWorkshopImpactPreview(preview);
  if (issues.length > 0) {
    throw new WorkshopShowcaseError("impact.invalid_request", "invalid preview", { issues });
  }
  return { preview, status: "previewed" };
}

export function cancelWorkshopImpactPreview(
  session: WorkshopImpactPreviewSession,
  actorId: string,
  scopeId: string = session.preview.scopeId,
): {
  session: WorkshopImpactPreviewSession;
  ok: boolean;
  wrote: false;
  statusKey: WorkshopMessageKey;
  code?: WorkshopShowcaseErrorCode;
} {
  if (session.preview.actorId !== actorId || session.preview.scopeId !== scopeId) {
    return {
      session,
      ok: false,
      wrote: false,
      statusKey: "status.forbidden",
      code: "impact.preview_forbidden",
    };
  }
  if (session.status === "submitted") {
    return {
      session,
      ok: false,
      wrote: false,
      statusKey: "status.alreadySubmitted",
      code: "impact.preview_already_submitted",
    };
  }
  return {
    session: { ...session, status: "cancelled", lastRejection: undefined },
    ok: true,
    wrote: false,
    statusKey: "status.cancelled",
  };
}

export function submitWorkshopImpactPreview(
  session: WorkshopImpactPreviewSession,
  current: WorkshopImpactCurrentState,
  submit: WorkshopImpactSubmitInput,
  commit?: (
    preview: WorkshopImpactPreview,
    current: WorkshopImpactCurrentState,
    submit: WorkshopImpactSubmitInput,
  ) => unknown,
): {
  session: WorkshopImpactPreviewSession;
  ok: boolean;
  wrote: boolean;
  statusKey: WorkshopMessageKey;
  code?: WorkshopShowcaseErrorCode;
  httpStatus?: number;
  messageKey?: WorkshopMessageKey;
  details?: Record<string, string>;
  commitResult?: unknown;
} {
  if (session.status === "cancelled") {
    return {
      session,
      ok: false,
      wrote: false,
      code: "impact.preview_cancelled",
      httpStatus: 409,
      messageKey: "error.impact_preview_cancelled",
      statusKey: "status.cancelled",
      details: { reason: "cancelled" },
    };
  }
  if (session.status === "submitted") {
    return {
      session,
      ok: false,
      wrote: false,
      code: "impact.preview_already_submitted",
      httpStatus: 409,
      messageKey: "error.impact_preview_already_submitted",
      statusKey: "status.alreadySubmitted",
      details: { reason: "already_submitted" },
    };
  }
  const checked = checkWorkshopImpactSubmit(session.preview, current, submit);
  if (!checked.ok) {
    return {
      session: {
        ...session,
        lastRejection: {
          code: checked.code,
          statusKey: checked.statusKey,
          details: checked.details,
        },
      },
      ok: false,
      wrote: false,
      code: checked.code,
      httpStatus: checked.httpStatus,
      messageKey: checked.messageKey,
      statusKey: checked.statusKey,
      details: checked.details,
    };
  }
  const commitResult = commit ? commit(session.preview, current, submit) : undefined;
  return {
    session: {
      ...session,
      status: "submitted",
      lastRejection: undefined,
      ...(commit ? { commitResult } : {}),
    },
    ok: true,
    wrote: true,
    statusKey: "status.submitted",
    ...(commit ? { commitResult } : {}),
  };
}

// ---------------------------------------------------------------------------
// First read with background repair paused (pure seam)
// ---------------------------------------------------------------------------

export interface WorkshopFirstReadSnippet {
  id: string;
  category: "derivation" | "page_section" | "compiled_skill" | "handoff";
  scopeId: string;
  text: string;
  sourceIds: string[];
  supportedByRevision: string;
  independentlySupported?: boolean;
  cached?: boolean;
}

export interface WorkshopFirstReadInput {
  scopeId: string;
  currentRevision: string;
  correctedSourceIds: string[];
  resolution: WorkshopResolution;
  snippets: readonly WorkshopFirstReadSnippet[];
  repairPaused: boolean;
  warmCache?: boolean;
}

export interface WorkshopWithheldSnippet {
  id: string;
  reason: "stale_pending_repair" | "scope_mismatch";
}

export interface WorkshopFirstReadResult {
  scopeId: string;
  resolutionValid: boolean;
  resolution: WorkshopResolution | null;
  visibleSnippets: WorkshopFirstReadSnippet[];
  withheldSnippets: WorkshopWithheldSnippet[];
  preservedIndependentIds: string[];
  pendingRepair: string[];
  repairPaused: boolean;
  warmCache: boolean;
  wrote: false;
  statusKey: "review.firstRead" | "error.resolution_invalid";
}

/**
 * Pure first-read projection after a local correction. Unsupported derived
 * guidance is withheld even from warm caches while repair is paused; sections
 * supported by an independent basis remain visible. No writes occur on read.
 */
export function buildWorkshopFirstRead(input: WorkshopFirstReadInput): WorkshopFirstReadResult {
  const resolutionIssues = validateWorkshopResolution(input.resolution);
  const resolutionValid = resolutionIssues.length === 0;
  const visibleSnippets: WorkshopFirstReadSnippet[] = [];
  const withheldSnippets: WorkshopWithheldSnippet[] = [];
  const preservedIndependentIds: string[] = [];
  const pendingRepair: string[] = [];

  for (const snippet of input.snippets) {
    if (snippet.scopeId !== input.scopeId) {
      withheldSnippets.push({ id: snippet.id, reason: "scope_mismatch" });
      continue;
    }
    if (snippet.independentlySupported === true) {
      visibleSnippets.push(snippet);
      preservedIndependentIds.push(snippet.id);
      continue;
    }
    const stale =
      snippet.supportedByRevision !== input.currentRevision ||
      snippet.sourceIds.some((id) => input.correctedSourceIds.includes(id));
    if (stale) {
      withheldSnippets.push({ id: snippet.id, reason: "stale_pending_repair" });
      pendingRepair.push(snippet.id);
      continue;
    }
    visibleSnippets.push(snippet);
  }

  return {
    scopeId: input.scopeId,
    resolutionValid,
    resolution: resolutionValid ? input.resolution : null,
    visibleSnippets,
    withheldSnippets,
    preservedIndependentIds,
    pendingRepair,
    repairPaused: input.repairPaused,
    warmCache: input.warmCache === true,
    wrote: false,
    statusKey: resolutionValid ? "review.firstRead" : "error.resolution_invalid",
  };
}

// ---------------------------------------------------------------------------
// Signed-content verification and default resolver
// ---------------------------------------------------------------------------

function evidenceSigningBody(record: EvidenceRecord): Record<string, unknown> {
  return {
    id: record.id,
    scopeId: record.scopeId,
    contentHash: record.contentHash,
    sourceUri: record.sourceUri ?? null,
    sourceClass: record.sourceClass,
    recordedBy: record.recordedBy,
    assertedBy: record.assertedBy,
    retrievedAt: record.retrievedAt,
    validAt: record.validAt ?? null,
    recordedAt: record.recordedAt,
    integrity: record.integrity,
    embedderId: record.embedderId,
    dim: record.dim,
    cryptoShred: record.cryptoShred,
    ...(record.media ? { media: record.media } : {}),
  };
}

/** Verify the immutable plaintext hash and Ed25519 signature of one evidence row. */
export function verifySignedWorkshopEvidence(
  engine: WorkshopDemo["engine"],
  record: EvidenceRecord,
): boolean {
  if (record.content === null || typeof record.content !== "string") return false;
  if (sha256Hex(record.content) !== record.contentHash) return false;
  const principal =
    engine.getPrincipal(record.recordedBy) ?? engine.getPrincipal(record.assertedBy);
  if (!principal) return false;
  return verifySignature(
    canonicalize(evidenceSigningBody(record)),
    record.signature,
    principal.publicKeyPem,
  );
}

interface DecisionStatement {
  schema?: string;
  revision?: string;
  role: "default" | "request" | "grant" | "deny" | "revoke" | "context";
  subject: string;
  setting: string;
  ref: string;
  value?: string;
  unit?: string;
  target?: string;
  validAt?: number;
  invalidAt?: number;
}

interface WorkshopApprovalRef {
  auditHash: string;
  approverId: string;
  approverKind: "human" | "curator";
  approvedAt: number;
}

interface SignedDecisionDoc {
  role: DecisionStatement["role"];
  statement: DecisionStatement;
  belief: BeliefRecord;
  evidence: EvidenceRecord;
  quote: string;
  content: string;
  scopeId: string;
  active: boolean;
  approval?: WorkshopApprovalRef;
  lateApproval: boolean;
  unauthorizedApproval: boolean;
}

interface ParsedPolicy {
  reviewerId: string;
  scopes: string[];
  subject: string;
  setting: string;
  revision: string;
  evidence: EvidenceRecord;
}

interface ParsedRegister {
  available: boolean;
  reason: "missing" | "archived" | "invalid" | "incomplete" | "ok";
  evidence?: EvidenceRecord;
  revision: string;
  complete: boolean;
  coveredValidFrom?: number;
  coveredValidUntil?: number;
  entries: Array<{ ref: string; role: string; evidenceId?: string; beliefId?: string }>;
}

const DECISION_ROLES: readonly DecisionStatement["role"][] = [
  "default",
  "request",
  "grant",
  "deny",
  "revoke",
  "context",
];

function parseDecisionJson(raw: string | null | undefined): DecisionStatement | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const row = parsed as Record<string, unknown>;
    const schema = row["schema"];
    if (schema !== "cortex/decision@1" && schema !== "cortex/decision-statement@1") {
      return undefined;
    }
    const role = row["role"];
    if (typeof role !== "string" || !DECISION_ROLES.includes(role as DecisionStatement["role"])) {
      return undefined;
    }
    const refValue = schema === "cortex/decision-statement@1" ? row["reference"] : row["ref"];
    const normalized: Record<string, unknown> = { ...row, ref: refValue };
    for (const field of ["subject", "setting", "ref"]) {
      if (!isNonEmptyString(normalized[field])) return undefined;
    }
    if (row["validAt"] !== undefined && !isUtcMs(row["validAt"])) return undefined;
    if (row["invalidAt"] !== undefined && !isUtcMs(row["invalidAt"])) return undefined;
    if (row["value"] !== undefined && !isNonEmptyString(row["value"])) return undefined;
    if (row["unit"] !== undefined && !isNonEmptyString(row["unit"])) return undefined;
    return {
      ...(typeof row["schema"] === "string" ? { schema: row["schema"] } : {}),
      ...(typeof row["revision"] === "string" && row["revision"].trim()
        ? { revision: row["revision"] }
        : typeof refValue === "string" && refValue.trim()
          ? { revision: refValue }
          : {}),
      role: role as DecisionStatement["role"],
      subject: row["subject"] as string,
      setting: row["setting"] as string,
      ref: refValue as string,
      ...(typeof row["value"] === "string" ? { value: row["value"] } : {}),
      ...(typeof row["unit"] === "string" ? { unit: row["unit"] } : {}),
      ...(typeof row["target"] === "string" ? { target: row["target"] } : {}),
      ...(isUtcMs(row["validAt"]) ? { validAt: row["validAt"] as number } : {}),
      ...(isUtcMs(row["invalidAt"]) ? { invalidAt: row["invalidAt"] as number } : {}),
    };
  } catch {
    return undefined;
  }
}

function parentEvidenceId(
  engine: WorkshopDemo["engine"],
  scopeId: string,
  beliefId: string,
): string | undefined {
  const rows = engine.db
    .prepare(
      "SELECT parent_id, parent_type FROM derivations WHERE child_id = ? AND scope_id = ? ORDER BY rowid",
    )
    .all(beliefId, scopeId) as Array<{ parent_id: string; parent_type: string }>;
  return rows.find((row) => row.parent_type === "evidence")?.parent_id;
}

function extractQuoteFromEvidence(record: EvidenceRecord | undefined): string | undefined {
  if (!record) return undefined;
  const content = record.content;
  const metadataQuote =
    typeof record.metadata?.["quote"] === "string" ? (record.metadata["quote"] as string) : undefined;
  if (metadataQuote && content !== null && content.includes(metadataQuote)) return metadataQuote;
  if (typeof content === "string" && content.trim().length > 0) return content;
  if (metadataQuote && metadataQuote.trim().length > 0) return metadataQuote;
  return undefined;
}

function approvalForBelief(
  engine: WorkshopDemo["engine"],
  scopeId: string,
  belief: BeliefRecord,
  policy: ParsedPolicy | null,
  audits: ReturnType<WorkshopDemo["engine"]["writeGateway"]["auditEntries"]>,
  asOfRecorded: number,
): {
  approval?: WorkshopApprovalRef;
  lateApproval: boolean;
  unauthorizedApproval: boolean;
} {
  const matching = audits.filter(
    (entry) =>
      entry.entryType === "belief.approve" &&
      entry.targetId === belief.id &&
      entry.payloadHash === belief.payloadHash &&
      entry.scopeId === scopeId,
  );
  const entry = matching[matching.length - 1];
  if (!entry) return { lateApproval: false, unauthorizedApproval: false };
  const approver = engine.getPrincipal(entry.signedBy);
  const approverKind = approver?.kind;
  const authorized =
    policy !== null &&
    entry.signedBy === policy.reviewerId &&
    entry.signedBy !== belief.authorPrincipalId &&
    (approverKind === "human" || approverKind === "curator");
  if (!authorized) {
    return { lateApproval: false, unauthorizedApproval: true };
  }
  const approval: WorkshopApprovalRef = {
    auditHash: entry.entryHash,
    approverId: entry.signedBy,
    approverKind: approverKind as "human" | "curator",
    approvedAt: entry.createdAt,
  };
  return {
    approval,
    lateApproval: entry.createdAt > asOfRecorded,
    unauthorizedApproval: false,
  };
}

function collectSignedDecisionDocs(
  engine: WorkshopDemo["engine"],
  scopeId: string,
  policy: ParsedPolicy | null,
  asOfRecorded: number,
): SignedDecisionDoc[] {
  const audits = engine.writeGateway.auditEntries(scopeId);
  const docs: SignedDecisionDoc[] = [];
  for (const belief of engine.listBeliefs(scopeId, true)) {
    const statement = parseDecisionJson(belief.content);
    if (!statement) continue;
    const evidenceId = parentEvidenceId(engine, scopeId, belief.id);
    if (!evidenceId) continue;
    const evidence = engine.getEvidence(evidenceId);
    if (!evidence || evidence.scopeId !== scopeId) continue;
    const quote = extractQuoteFromEvidence(evidence);
    if (!quote) continue;
    const content = evidence.content ?? "";
    if (content.length > 0 && !content.includes(quote)) continue;
    const signedEvidence = verifySignedWorkshopEvidence(engine, evidence);
    const beliefLive =
      belief.standing !== "retracted" &&
      belief.standing !== "superseded" &&
      belief.expiredAt === undefined;
    const approvalInfo = approvalForBelief(
      engine,
      scopeId,
      belief,
      policy,
      audits,
      asOfRecorded,
    );
    docs.push({
      role: statement.role,
      statement,
      belief,
      evidence,
      quote,
      content,
      scopeId,
      active: beliefLive && evidence.status === "active" && signedEvidence,
      ...(approvalInfo.approval ? { approval: approvalInfo.approval } : {}),
      lateApproval: approvalInfo.lateApproval,
      unauthorizedApproval: approvalInfo.unauthorizedApproval,
    });
  }
  return docs;
}

function parsePolicy(
  engine: WorkshopDemo["engine"],
  policyScopeId: string,
): ParsedPolicy | null {
  const candidates = engine
    .listEvidence(policyScopeId)
    .filter(
      (record) =>
        record.sourceClass === "policy" ||
        record.metadata?.["schema"] === "cortex/workshop-authority@1",
    )
    .sort((left, right) => left.seq - right.seq);
  const record = candidates[candidates.length - 1];
  if (!record || record.status !== "active" || !verifySignedWorkshopEvidence(engine, record)) {
    return null;
  }
  const text = record.content ?? "";
  const reviewerMatch = /Authorized reviewer:\s*([^\s.]+)/u.exec(text);
  const scopesMatch = /Authorized project scopes:\s*([^.]+)/u.exec(text);
  const subjectMatch = /Subject:\s*([^\s.]+)/u.exec(text);
  const settingMatch = /Setting:\s*([^\s.]+)/u.exec(text);
  const revisionMatch = /Workshop authority policy\s+([^\s.]+)/u.exec(text);
  const metadataReviewers = Array.isArray(record.metadata?.["authorizedReviewers"])
    ? (record.metadata?.["authorizedReviewers"] as unknown[]).filter(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      )
    : [];
  const metadataScopes = Array.isArray(record.metadata?.["authorizedScopes"])
    ? (record.metadata?.["authorizedScopes"] as unknown[]).filter(
        (value): value is string => typeof value === "string" && value.trim().length > 0,
      )
    : [];
  const reviewerId = reviewerMatch?.[1] ?? metadataReviewers[0];
  if (!reviewerId) return null;
  const scopes = scopesMatch
    ? scopesMatch[1]!
        .split(",")
        .map((value) => value.trim())
        .filter((value) => value.length > 0)
    : metadataScopes;
  return {
    reviewerId,
    scopes,
    subject: subjectMatch?.[1] ?? WORKSHOP_SUBJECT,
    setting: settingMatch?.[1] ?? WORKSHOP_SETTING,
    revision: revisionMatch?.[1] ?? "workshop-authority@1",
    evidence: record,
  };
}

function parseRegister(
  engine: WorkshopDemo["engine"],
  scopeId: string,
): ParsedRegister {
  const candidates = engine
    .listEvidence(scopeId, false, true)
    .filter(
      (record) =>
        record.sourceClass === "register" ||
        record.metadata?.["schema"] === "cortex/workshop-register@1",
    )
    .sort((left, right) => left.seq - right.seq);
  const record = candidates[candidates.length - 1];
  if (!record) {
    return {
      available: false,
      reason: "missing",
      revision: "unavailable",
      complete: false,
      entries: [],
    };
  }
  if (record.status !== "active") {
    return {
      available: false,
      reason: "archived",
      evidence: record,
      revision: "unavailable",
      complete: false,
      entries: [],
    };
  }
  if (!verifySignedWorkshopEvidence(engine, record)) {
    return {
      available: false,
      reason: "invalid",
      evidence: record,
      revision: "unavailable",
      complete: false,
      entries: [],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.content ?? "");
  } catch {
    return {
      available: false,
      reason: "invalid",
      evidence: record,
      revision: "unavailable",
      complete: false,
      entries: [],
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      available: false,
      reason: "invalid",
      evidence: record,
      revision: "unavailable",
      complete: false,
      entries: [],
    };
  }
  const row = parsed as Record<string, unknown>;
  if (row["schema"] !== "cortex/workshop-register@1") {
    return {
      available: false,
      reason: "invalid",
      evidence: record,
      revision: "unavailable",
      complete: false,
      entries: [],
    };
  }
  const revision = isNonEmptyString(row["revision"]) ? row["revision"] : "unavailable";
  const complete = row["complete"] === true;
  const coveredValidFrom = isUtcMs(row["coveredValidFrom"])
    ? (row["coveredValidFrom"] as number)
    : undefined;
  const coveredValidUntil = isUtcMs(row["coveredValidUntil"])
    ? (row["coveredValidUntil"] as number)
    : undefined;
  const entries: ParsedRegister["entries"] = [];
  if (Array.isArray(row["entries"])) {
    for (const entry of row["entries"]) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
      const item = entry as Record<string, unknown>;
      if (!isNonEmptyString(item["ref"]) || !isNonEmptyString(item["role"])) continue;
      entries.push({
        ref: item["ref"],
        role: item["role"],
        ...(isNonEmptyString(item["evidenceId"]) ? { evidenceId: item["evidenceId"] } : {}),
        ...(isNonEmptyString(item["beliefId"]) ? { beliefId: item["beliefId"] } : {}),
      });
    }
  }
  return {
    available: complete && coveredValidFrom !== undefined && coveredValidUntil !== undefined,
    reason: complete ? "ok" : "incomplete",
    evidence: record,
    revision,
    complete,
    ...(coveredValidFrom !== undefined ? { coveredValidFrom } : {}),
    ...(coveredValidUntil !== undefined ? { coveredValidUntil } : {}),
    entries,
  };
}

function statementMatchesRequest(statement: DecisionStatement, request: WorkshopResolutionRequest): boolean {
  const subjectMatches =
    statement.subject === request.subject ||
    (request.subject === "workshop:main-hall" && statement.subject === WORKSHOP_SUBJECT);
  const settingMatches =
    statement.setting === request.setting ||
    (request.setting === "reservation-duration" && statement.setting === WORKSHOP_SETTING);
  return subjectMatches && settingMatches;
}

export interface WorkshopSignedResolutionInput {
  fixture: WorkshopFixtureIdentity;
  scopeId: string;
  projectKey: WorkshopProjectKey;
  seedProjectId: WorkshopProjectId;
  request: WorkshopResolutionRequest;
  asOfValid: number;
  asOfRecorded: number;
  policyRevision?: string;
}

function sourceRefForDoc(doc: SignedDecisionDoc, includeApproval: boolean): WorkshopSourceRef {
  return {
    scopeId: doc.scopeId,
    evidenceId: doc.evidence.id,
    contentHash: quoteContentHash(doc.quote),
    quote: doc.quote,
    locator: {
      kind: "section",
      section: doc.statement.ref,
      sourceUri:
        doc.evidence.sourceUri ??
        `workshop://${doc.scopeId}/${doc.evidence.id}`,
    },
    beliefId: doc.belief.id,
    ...(includeApproval && doc.approval
      ? { approvalAuditHash: doc.approval.auditHash }
      : {}),
  };
}

function registerCoversWindow(register: ParsedRegister, asOfValid: number): boolean {
  if (!register.available) return false;
  if (register.coveredValidFrom === undefined || register.coveredValidUntil === undefined) {
    return false;
  }
  return asOfValid >= register.coveredValidFrom && asOfValid <= register.coveredValidUntil;
}

/**
 * Default resolver: answers only from verified signed decision content and an
 * authorized approval audit in the current scope. Register metadata alone can
 * never produce a supported conclusion; incomplete/archived registers refuse a
 * personalized value and keep visible general context.
 */
export function resolveWorkshopFromSignedContent(
  engine: WorkshopDemo["engine"],
  input: WorkshopSignedResolutionInput,
): WorkshopResolution {
  const policyScopeId = WORKSHOP_SCOPES.policy;
  const fallbackPolicyRevision = input.policyRevision ?? "handbook@1";
  const unknownResolution = (missing: string[]): WorkshopResolution => ({
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "unknown",
    reason: "missing_support",
    asOfValid: input.asOfValid,
    asOfRecorded: input.asOfRecorded,
    policyRevision: fallbackPolicyRevision,
    basis: [],
    alternatives: [],
    missing,
    instruction: false,
  });

  const fixture = input.fixture;
  const fixtureProject = fixture?.projects[input.projectKey];
  const fixtureMatches =
    workshopFixtureMatchesEngine(engine, fixture) &&
    fixtureProject !== undefined &&
    input.scopeId === fixtureProject.scopeId &&
    input.seedProjectId === fixtureProject.seedProjectId &&
    input.request.subject === WORKSHOP_SUBJECT &&
    input.request.setting === WORKSHOP_SETTING;
  if (!fixtureMatches || !fixture || !fixtureProject) {
    return unknownResolution(["basis", "coverage"]);
  }
  if (!engine.verifyAuditChain().ok) {
    return unknownResolution(["basis", "coverage"]);
  }
  const policy = parsePolicy(engine, policyScopeId);
  if (!policy || policy.evidence.id !== fixture.authorityPolicyEvidenceId) {
    return unknownResolution(["policy", "basis", "coverage"]);
  }

  const policyDocs = collectSignedDecisionDocs(engine, policyScopeId, policy, input.asOfRecorded);
  const defaultCandidates = policyDocs
    .filter(
      (doc) =>
        doc.role === "default" &&
        doc.evidence.id === fixture.handbookEvidenceId &&
        doc.belief.id === fixture.handbookBeliefId &&
        statementMatchesRequest(doc.statement, input.request) &&
        doc.active &&
        doc.belief.standing === "accepted" &&
        doc.approval !== undefined &&
        !doc.lateApproval &&
        !doc.unauthorizedApproval,
    )
    .sort((left, right) => left.belief.seq - right.belief.seq);
  const defaultDoc = defaultCandidates[defaultCandidates.length - 1];
  if (!defaultDoc || !defaultDoc.quote || !defaultDoc.statement.value) {
    return unknownResolution(["basis", "coverage"]);
  }
  const policyRevision = defaultDoc.statement.revision ?? fallbackPolicyRevision;
  const defaultRef = sourceRefForDoc(defaultDoc, false);

  const projectDocs = collectSignedDecisionDocs(engine, input.scopeId, policy, input.asOfRecorded);
  const requestCandidates = projectDocs
    .filter(
      (doc) =>
        doc.role === "request" &&
        doc.evidence.id === fixtureProject.requestEvidenceId &&
        doc.belief.id === fixtureProject.requestBeliefId &&
        statementMatchesRequest(doc.statement, input.request) &&
        doc.active,
    )
    .sort((left, right) => left.belief.seq - right.belief.seq);
  const requestDoc = requestCandidates[requestCandidates.length - 1];
  const requestRef = requestDoc ? sourceRefForDoc(requestDoc, false) : undefined;

  const register = parseRegister(engine, input.scopeId);
  const registerMatches = register.evidence?.id === fixtureProject.registerEvidenceId;
  const coverage =
    register.available && registerMatches
      ? { method: "register" as const, revision: register.revision }
      : undefined;
  if (!register.available || !registerMatches || !registerCoversWindow(register, input.asOfValid)) {
    return {
      schema: WORKSHOP_RESOLUTION_SCHEMA,
      state: "partial",
      reason: "incomplete_coverage",
      asOfValid: input.asOfValid,
      asOfRecorded: input.asOfRecorded,
      policyRevision,
      basis: [defaultRef, ...(requestRef ? [requestRef] : [])],
      alternatives: [],
      missing: ["coverage", "value"],
      instruction: false,
    };
  }

  const grantEntries = register.entries.filter((entry) => entry.role === "grant");
  const grantRefs = new Set(grantEntries.map((entry) => entry.ref));
  const registeredGrantDocs = projectDocs
    .filter(
      (doc) =>
        doc.role === "grant" &&
        fixtureProject.allowedGrantEvidenceIds.includes(doc.evidence.id) &&
        fixtureProject.allowedGrantBeliefIds.includes(doc.belief.id) &&
        statementMatchesRequest(doc.statement, input.request) &&
        grantRefs.has(doc.statement.ref),
    )
    .sort((left, right) => left.belief.seq - right.belief.seq);

  if (grantEntries.length > 0) {
    const acceptedEffective = registeredGrantDocs.filter(
      (doc) =>
        doc.active &&
        doc.belief.standing === "accepted" &&
        doc.approval !== undefined &&
        !doc.lateApproval &&
        !doc.unauthorizedApproval,
    );
    const covering = acceptedEffective.filter((doc) => {
      const validAt = doc.statement.validAt;
      if (validAt === undefined) return false;
      const invalidAt = doc.statement.invalidAt;
      return validAt <= input.asOfValid && (invalidAt === undefined || input.asOfValid < invalidAt);
    });
    if (covering.length > 0) {
      const distinctValues = new Map<string, SignedDecisionDoc>();
      for (const doc of covering) {
        const key = `${doc.statement.value ?? ""}\u0000${doc.statement.unit ?? ""}`;
        const existing = distinctValues.get(key);
        if (!existing || doc.belief.seq > existing.belief.seq) distinctValues.set(key, doc);
      }
      if (distinctValues.size >= 2) {
        const alternatives = [...distinctValues.values()]
          .sort((left, right) => left.belief.seq - right.belief.seq)
          .map((doc) => sourceRefForDoc(doc, true));
        return {
          schema: WORKSHOP_RESOLUTION_SCHEMA,
          state: "contested",
          reason: "conflict",
          asOfValid: input.asOfValid,
          asOfRecorded: input.asOfRecorded,
          policyRevision,
          coverage,
          basis: [defaultRef],
          alternatives,
          missing: [],
          instruction: false,
        };
      }
      const winner = [...distinctValues.values()].sort(
        (left, right) => right.statement.validAt! - left.statement.validAt! || right.belief.seq - left.belief.seq,
      )[0]!;
      return {
        schema: WORKSHOP_RESOLUTION_SCHEMA,
        state: "supported",
        reason: "authorized_grant",
        asOfValid: input.asOfValid,
        asOfRecorded: input.asOfRecorded,
        policyRevision,
        coverage,
        basis: [defaultRef, ...(requestRef ? [requestRef] : []), sourceRefForDoc(winner, true)],
        alternatives: [],
        missing: [],
        conclusion: {
          value: winner.statement.value!,
          ...(winner.statement.unit ? { unit: winner.statement.unit } : {}),
          ...(winner.statement.validAt !== undefined ? { validAt: winner.statement.validAt } : {}),
          ...(winner.statement.invalidAt !== undefined ? { invalidAt: winner.statement.invalidAt } : {}),
        },
        instruction: false,
      };
    }

    const anyLateApproval = registeredGrantDocs.some(
      (doc) => doc.active && doc.lateApproval && doc.approval !== undefined,
    );
    const anyEffectiveButOutsideWindow = acceptedEffective.length > 0;
    if (!anyLateApproval && !anyEffectiveButOutsideWindow) {
      return {
        schema: WORKSHOP_RESOLUTION_SCHEMA,
        state: "partial",
        reason: "missing_support",
        asOfValid: input.asOfValid,
        asOfRecorded: input.asOfRecorded,
        policyRevision,
        basis: [defaultRef, ...(requestRef ? [requestRef] : [])],
        alternatives: [],
        missing: ["approval", "value"],
        instruction: false,
      };
    }
  }

  return {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "supported",
    reason: "applicable_default",
    asOfValid: input.asOfValid,
    asOfRecorded: input.asOfRecorded,
    policyRevision,
    coverage,
    basis: [defaultRef],
    alternatives: [],
    missing: [],
    conclusion: {
      value: defaultDoc.statement.value,
      ...(defaultDoc.statement.unit ? { unit: defaultDoc.statement.unit } : {}),
      ...(defaultDoc.statement.validAt !== undefined ? { validAt: defaultDoc.statement.validAt } : {}),
    },
    instruction: false,
  };
}

// ---------------------------------------------------------------------------
// Signed seed helpers, preview construction and localized display
// ---------------------------------------------------------------------------

interface ShowcaseRefs {
  engine: WorkshopDemo["engine"];
  seed: WorkshopSeedResult;
  clock: WorkshopClock;
  fixture?: WorkshopFixtureIdentity;
}

function approverKindFor(actor: PrincipalKeypair): "human" | "curator" {
  return actor.kind === "curator" ? "curator" : "human";
}

async function ensureProjectorSupport(refs: ShowcaseRefs): Promise<{
  evidenceId: string;
  beliefId: string;
  quote: string;
  value: string;
  unit: string;
  verified: boolean;
}> {
  const { engine, seed, clock } = refs;
  const previous = clock.now();
  clock.set(WORKSHOP_TIMELINE.handbookRecordedAt);
  try {
    let evidence = engine.getEvidence(WORKSHOP_PROJECTOR_EVIDENCE_ID);
    if (!evidence) {
      evidence = await engine.recordEvidence(
        {
          evidenceId: WORKSHOP_PROJECTOR_EVIDENCE_ID,
          scopeId: WORKSHOP_SCOPES.policy,
          content:
            `Workshop handbook revision ${seed.handbook.revision}. ${WORKSHOP_PROJECTOR_QUOTE}`,
          sourceUri: "workshop://handbook/handbook@1#projector-loan",
          sourceClass: "handbook",
          assertedBy: seed.actors.author.principalId,
          validAt: WORKSHOP_TIMELINE.handbookEffectiveAt,
          recordedAt: WORKSHOP_TIMELINE.handbookRecordedAt,
          metadata: {
            schema: "cortex/decision@1",
            revision: seed.handbook.revision,
            role: "default",
            subject: "equipment:projector",
            setting: "loan-window",
            ref: "handbook:v1#projector-loan",
            value: "24",
            unit: WORKSHOP_SHOWCASE_UNIT,
            quote: WORKSHOP_PROJECTOR_QUOTE,
          },
        },
        seed.actors.author,
      );
    }
    const statement = {
      schema: "cortex/decision@1" as const,
      revision: seed.handbook.revision,
      role: "default" as const,
      subject: "equipment:projector",
      setting: "loan-window",
      ref: "handbook:v1#projector-loan",
      value: "24",
      unit: WORKSHOP_SHOWCASE_UNIT,
      validAt: WORKSHOP_TIMELINE.handbookEffectiveAt,
    };
    let belief = engine.getBelief(WORKSHOP_PROJECTOR_BELIEF_ID);
    if (!belief) {
      belief = await engine.assertBelief(
        {
          beliefId: WORKSHOP_PROJECTOR_BELIEF_ID,
          scopeId: WORKSHOP_SCOPES.policy,
          kind: "fact",
          claimKey: "workshop.projector.loan-window.default",
          content: canonicalize(statement),
          derivedFrom: [evidence.id],
          quotes: [WORKSHOP_PROJECTOR_QUOTE],
          validAt: statement.validAt,
          metadata: {
            ...statement,
            quote: WORKSHOP_PROJECTOR_QUOTE,
            version: seed.handbook.revision,
          },
        },
        seed.actors.author,
      );
    }
    const existingApproval = engine.writeGateway
      .auditEntries(WORKSHOP_SCOPES.policy)
      .find(
        (entry) =>
          entry.entryType === "belief.approve" &&
          entry.targetId === belief!.id &&
          entry.signedBy === seed.actors.reviewer.principalId &&
          entry.payloadHash === belief!.payloadHash,
      );
    if (!existingApproval || belief.standing !== "accepted") {
      engine.approveBelief(belief.id, belief.payloadHash, seed.actors.reviewer);
      belief = engine.getBelief(WORKSHOP_PROJECTOR_BELIEF_ID) ?? belief;
    }
    return {
      evidenceId: evidence.id,
      beliefId: belief.id,
      quote: WORKSHOP_PROJECTOR_QUOTE,
      value: "24",
      unit: WORKSHOP_SHOWCASE_UNIT,
      verified: verifySignedWorkshopEvidence(engine, evidence),
    };
  } finally {
    clock.set(previous);
  }
}

interface ShowcaseDocsSnapshot {
  policy: ParsedPolicy | null;
  defaultDoc?: SignedDecisionDoc;
  projectorDoc?: SignedDecisionDoc;
  trailhead: {
    scopeId: string;
    docs: SignedDecisionDoc[];
    register: ParsedRegister;
    request?: SignedDecisionDoc;
    grant?: SignedDecisionDoc;
  };
  kiln: {
    scopeId: string;
    docs: SignedDecisionDoc[];
    register: ParsedRegister;
    request?: SignedDecisionDoc;
  };
}

function latestActiveDoc(
  docs: SignedDecisionDoc[],
  predicate: (doc: SignedDecisionDoc) => boolean,
): SignedDecisionDoc | undefined {
  return docs
    .filter((doc) => doc.active && predicate(doc))
    .sort((left, right) => left.belief.seq - right.belief.seq)
    .at(-1);
}

function snapshotShowcaseDocs(
  engine: WorkshopDemo["engine"],
  asOfRecorded: number,
  fixture?: WorkshopFixtureIdentity,
): ShowcaseDocsSnapshot {
  let policy = parsePolicy(engine, WORKSHOP_SCOPES.policy);
  if (fixture && policy && policy.evidence.id !== fixture.authorityPolicyEvidenceId) {
    policy = null;
  }
  let policyDocs = collectSignedDecisionDocs(
    engine,
    WORKSHOP_SCOPES.policy,
    policy,
    asOfRecorded,
  );
  if (fixture) {
    const allowedPolicyEvidence = new Set([
      fixture.handbookEvidenceId,
      fixture.projectorEvidenceId,
    ]);
    policyDocs = policyDocs.filter((doc) => allowedPolicyEvidence.has(doc.evidence.id));
  }
  const defaultDoc = latestActiveDoc(
    policyDocs,
    (doc) =>
      doc.role === "default" &&
      (!fixture || doc.evidence.id === fixture.handbookEvidenceId) &&
      (!fixture || doc.belief.id === fixture.handbookBeliefId) &&
      doc.statement.subject === WORKSHOP_SUBJECT &&
      doc.statement.setting === WORKSHOP_SETTING &&
      doc.belief.standing === "accepted",
  );
  const projectorDoc = latestActiveDoc(
    policyDocs,
    (doc) =>
      doc.role === "default" &&
      (!fixture || doc.evidence.id === fixture.projectorEvidenceId) &&
      (!fixture || doc.belief.id === fixture.projectorBeliefId) &&
      doc.statement.subject === "equipment:projector" &&
      doc.statement.setting === "loan-window" &&
      doc.belief.standing === "accepted",
  );
  const buildProject = (key: WorkshopProjectKey) => {
    const scopeId = WORKSHOP_SHOWCASE_PROJECTS[key].scopeId;
    let docs = collectSignedDecisionDocs(engine, scopeId, policy, asOfRecorded);
    const fixtureProject = fixture?.projects[key];
    if (fixtureProject) {
      const allowed = new Set([
        fixtureProject.requestEvidenceId,
        ...fixtureProject.allowedGrantEvidenceIds,
      ]);
      docs = docs.filter((doc) => allowed.has(doc.evidence.id));
    }
    let register = parseRegister(engine, scopeId);
    if (fixtureProject && register.evidence?.id !== fixtureProject.registerEvidenceId) {
      register = {
        available: false,
        reason: "invalid",
        ...(register.evidence ? { evidence: register.evidence } : {}),
        revision: "unavailable",
        complete: false,
        entries: [],
      };
    }
    const matches = (doc: SignedDecisionDoc) =>
      doc.statement.subject === WORKSHOP_SUBJECT && doc.statement.setting === WORKSHOP_SETTING;
    const request = latestActiveDoc(
      docs,
      (doc) =>
        doc.role === "request" &&
        (!fixtureProject || doc.evidence.id === fixtureProject.requestEvidenceId) &&
        matches(doc),
    );
    const grant = latestActiveDoc(
      docs,
      (doc) =>
        doc.role === "grant" &&
        (!fixtureProject ||
          (fixtureProject.allowedGrantEvidenceIds.includes(doc.evidence.id) &&
            fixtureProject.allowedGrantBeliefIds.includes(doc.belief.id))) &&
        matches(doc) &&
        doc.belief.standing === "accepted",
    );
    return { scopeId, docs, register, ...(request ? { request } : {}), ...(grant ? { grant } : {}) };
  };
  const trailhead = buildProject("trailhead");
  const kilnProject = buildProject("kiln");
  return {
    policy,
    ...(defaultDoc ? { defaultDoc } : {}),
    ...(projectorDoc ? { projectorDoc } : {}),
    trailhead,
    kiln: {
      scopeId: kilnProject.scopeId,
      docs: kilnProject.docs,
      register: kilnProject.register,
      ...(kilnProject.request ? { request: kilnProject.request } : {}),
    },
  };
}

function artifact(
  id: string,
  kind: WorkshopImpactArtifact["kind"],
  scopeId: string,
  version: string,
  reliesOn: string[],
  extra: Partial<WorkshopImpactArtifact> = {},
): WorkshopImpactArtifact {
  return {
    id,
    kind,
    scopeId,
    version,
    digest: workshopDigest({ id, kind, scopeId, version, reliesOn }),
    reliesOn,
    ...extra,
  };
}

function preservedProjectorArtifact(snapshot: ShowcaseDocsSnapshot): WorkshopImpactArtifact[] {
  const evidenceId = snapshot.projectorDoc?.evidence.id ?? WORKSHOP_PROJECTOR_EVIDENCE_ID;
  const beliefId = snapshot.projectorDoc?.belief.id ?? WORKSHOP_PROJECTOR_BELIEF_ID;
  return [
    artifact(
      WORKSHOP_SHOWCASE_INDEPENDENT_ID,
      "page_section",
      WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
      "handbook:v1#projector-loan",
      [evidenceId, beliefId],
      {
        independentlySupported: true,
        description: "Independent projector loan section",
      },
    ),
  ];
}

function correctionApprovalBinding(
  seed: WorkshopSeedResult,
  asOf: number,
): {
  approval: WorkshopImpactApproval;
  payloadHash: string;
  auditHash: string;
} {
  const payloadHash = workshopDigest({
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    value: "3",
    unit: WORKSHOP_SHOWCASE_UNIT,
    target: "grant-project-a",
  });
  const auditHash = workshopDigest({
    audit: "belief.approve",
    target: "grant-project-a",
    payloadHash,
  });
  return {
    payloadHash,
    auditHash,
    approval: {
      scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
      approverId: seed.actors.reviewer.principalId,
      approverKind: approverKindFor(seed.actors.reviewer),
      payloadHash,
      auditHash,
      approvedAt: asOf,
    },
  };
}

interface CorrectionStateBundle {
  snapshot: ShowcaseDocsSnapshot;
  register: ParsedRegister;
  target?: SignedDecisionDoc;
  current: WorkshopImpactCurrentState;
}

// ---------------------------------------------------------------------------
// Real W52 resolution bridge + reviewed page/summary artifacts on the seed
// ---------------------------------------------------------------------------

const W52_BRIDGE_DEFAULT = "bl:w52-default";
const W52_BRIDGE_REQUEST_A = "bl:w52-request-a";
const W52_BRIDGE_REQUEST_B = "bl:w52-request-b";
const W52_BRIDGE_GRANT_A = "bl:w52-grant-a";
const W52_BRIDGE_SUMMARY = "bl:summary:trailhead-4h";
const W52_BRIDGE_PAGE_SLUG = "trailhead-operations";

async function ensureShowcaseW52Bridge(
  engine: WorkshopDemo["engine"],
  seed: WorkshopSeedResult,
  clock: WorkshopClock,
  projector: { evidenceId: string; beliefId: string },
): Promise<void> {
  const author = seed.actors.author;
  const reviewer = seed.actors.reviewer;
  const timeline = WORKSHOP_TIMELINE;

  const policy = {
    schema: RESOLUTION_AUTHORITY_POLICY_SCHEMA,
    revision: "workshop-authority@1",
    effectiveFrom: 0,
    issuedAt: timeline.handbookRecordedAt,
    settings: [
      {
        setting: WORKSHOP_SETTING,
        defaultSourceScopes: [WORKSHOP_SCOPES.policy],
        registerSourceScopes: [WORKSHOP_SCOPES.projectA, WORKSHOP_SCOPES.projectB],
        decisionScopes: [WORKSHOP_SCOPES.projectA, WORKSHOP_SCOPES.projectB],
        decisionMakerPrincipalIds: [reviewer.principalId],
        generalDefaultSubjects: [WORKSHOP_SUBJECT],
      },
    ],
  } as const;
  const policyScope = engine.getScope(WORKSHOP_SCOPES.policy);
  const existingPolicy = policyScope?.resolutionPolicies?.[0];
  if (!existingPolicy || existingPolicy.revision !== policy.revision) {
    engine.updateScope(
      WORKSHOP_SCOPES.policy,
      { resolutionPolicies: [policy as never] },
      author,
    );
  }
  // Persist the real scope-owned register configuration so authoritative
  // resolution reads need no caller-supplied `options.registers` override.
  for (const [scopeId, revision] of [
    [WORKSHOP_SCOPES.projectA, WORKSHOP_REGISTER_REVISIONS.projectA],
    [WORKSHOP_SCOPES.projectB, WORKSHOP_REGISTER_REVISIONS.projectB],
  ] as const) {
    const config = {
      sourceId: `register-${scopeId}`,
      settings: [WORKSHOP_SETTING],
      subjects: [WORKSHOP_SUBJECT],
      method: "register" as const,
      revision,
      authorized: true,
      configured: true,
    };
    const scope = engine.getScope(scopeId);
    const existing = scope?.resolutionRegisters?.[0];
    if (
      !existing ||
      existing.sourceId !== config.sourceId ||
      existing.revision !== config.revision ||
      !(existing.settings ?? []).includes(WORKSHOP_SETTING)
    ) {
      engine.updateScope(scopeId, { resolutionRegisters: [config] }, author);
    }
  }

  const previousClock = clock.now();
  const restoreClock = () => clock.set(previousClock);
  async function ensureShadowBelief(input: {
    beliefId: string;
    scopeId: string;
    role: "default" | "request" | "grant";
    reference: string;
    value: string;
    unit: string;
    quote: string;
    evidenceId: string;
    validAt: number;
    invalidAt?: number;
    recordedAt: number;
    approvalAt?: number;
    entities?: Array<{ name: string; kind?: string }>;
    relations?: Array<{
      from: string | { name: string; kind?: string };
      to: string | { name: string; kind?: string };
      predicate: string;
    }>;
    extraMetadata?: Record<string, unknown>;
  }): Promise<BeliefRecord> {
    const statement = {
      schema: DECISION_STATEMENT_SCHEMA,
      reference: input.reference,
      role: input.role,
      subject: WORKSHOP_SUBJECT,
      setting: WORKSHOP_SETTING,
      value: input.value,
      unit: input.unit,
      validAt: input.validAt,
      ...(input.invalidAt !== undefined ? { invalidAt: input.invalidAt } : {}),
    };
    clock.set(input.recordedAt);
    let belief = engine.getBelief(input.beliefId);
    if (!belief) {
      belief = await engine.assertBelief(
        {
          beliefId: input.beliefId,
          scopeId: input.scopeId,
          kind: "fact",
          claimKey: decisionClaimKey(statement),
          content: decisionContent(statement),
          derivedFrom: [input.evidenceId],
          quotes: [input.quote],
          validAt: input.validAt,
          ...(input.invalidAt !== undefined ? { invalidAt: input.invalidAt } : {}),
          ...(input.entities ? { entities: input.entities } : {}),
          ...(input.relations ? { relations: input.relations as never } : {}),
          metadata: {
            role: input.role,
            subject: WORKSHOP_SUBJECT,
            setting: WORKSHOP_SETTING,
            reference: input.reference,
            ...(input.extraMetadata ?? {}),
          },
        },
        author,
      );
    }
    if (input.approvalAt !== undefined) {
      const hasApproval = engine
        .writeGateway.auditEntries(input.scopeId)
        .some(
          (entry) =>
            entry.entryType === "belief.approve" &&
            entry.targetId === belief!.id &&
            entry.payloadHash === belief!.payloadHash &&
            entry.signedBy === reviewer.principalId,
        );
      if (!hasApproval || belief.standing === "proposed") {
        clock.set(input.approvalAt);
        engine.approveBelief(belief.id, belief.payloadHash, reviewer);
      }
    }
    return engine.getBelief(input.beliefId) ?? belief;
  }

  try {
    await ensureShadowBelief({
      beliefId: W52_BRIDGE_DEFAULT,
      scopeId: WORKSHOP_SCOPES.policy,
      role: "default",
      reference: WORKSHOP_HANDBOOK_REVISION,
      value: WORKSHOP_DEFAULT_ALLOWANCE.value,
      unit: WORKSHOP_DEFAULT_ALLOWANCE.unit,
      quote: seed.handbook.quote,
      evidenceId: seed.handbook.evidenceId,
      validAt: timeline.handbookEffectiveAt,
      recordedAt: timeline.handbookRecordedAt,
      approvalAt: timeline.handbookRecordedAt,
    });
    await ensureShadowBelief({
      beliefId: W52_BRIDGE_REQUEST_A,
      scopeId: WORKSHOP_SCOPES.projectA,
      role: "request",
      reference: "request-project-a-1",
      value: WORKSHOP_REQUEST_ALLOWANCE.value,
      unit: WORKSHOP_REQUEST_ALLOWANCE.unit,
      quote: seed.projects.projectA.request.quote,
      evidenceId: seed.projects.projectA.request.evidenceId,
      validAt: timeline.projectWeekStart,
      recordedAt: timeline.requestRecordedAt,
    });
    const grantA = seed.projects.projectA.grant;
    if (grantA) {
      await ensureShadowBelief({
        beliefId: W52_BRIDGE_GRANT_A,
        scopeId: WORKSHOP_SCOPES.projectA,
        role: "grant",
        reference: "grant-project-a-1",
        value: WORKSHOP_GRANT_ALLOWANCE.value,
        unit: WORKSHOP_GRANT_ALLOWANCE.unit,
        quote: grantA.quote,
        evidenceId: grantA.evidenceId,
        validAt: timeline.grantValidFrom,
        invalidAt: timeline.grantValidUntil,
        recordedAt: timeline.grantRecordedAt,
        approvalAt: timeline.approvalRecordedAt,
        entities: [
          { name: WORKSHOP_SUBJECT, kind: "setting" },
          { name: "project:trailhead", kind: "project" },
        ],
        relations: [
          {
            from: { name: WORKSHOP_SUBJECT, kind: "setting" },
            to: { name: "project:trailhead", kind: "project" },
            predicate: WORKSHOP_SETTING,
          },
        ],
        extraMetadata: { target: "grant-project-a-1", replacementValue: "3" },
      });
    }
    await ensureShadowBelief({
      beliefId: W52_BRIDGE_REQUEST_B,
      scopeId: WORKSHOP_SCOPES.projectB,
      role: "request",
      reference: "request-project-b-1",
      value: WORKSHOP_REQUEST_ALLOWANCE.value,
      unit: WORKSHOP_REQUEST_ALLOWANCE.unit,
      quote: seed.projects.projectB.request.quote,
      evidenceId: seed.projects.projectB.request.evidenceId,
      validAt: timeline.projectWeekStart,
      recordedAt: timeline.requestRecordedAt,
    });

    // Summary + knowledge page sections so real a16 preview/first-read report
    // derivations, page freshness and the independently supported projector.
    const grantEvidenceId = grantA?.evidenceId ?? "missing-grant-evidence";
    const grantBeliefId = grantA?.beliefId ?? "missing-grant-belief";
    clock.set(timeline.demoReadAt);
    if (!engine.getBelief(W52_BRIDGE_SUMMARY)) {
      await engine.assertBelief(
        {
          beliefId: W52_BRIDGE_SUMMARY,
          scopeId: WORKSHOP_SCOPES.projectA,
          kind: "summary",
          claimKey: "derived:trailhead-summary",
          content: "Trailhead may reserve the workshop for 4 hours through Friday.",
          derivedFrom: [grantEvidenceId, W52_BRIDGE_GRANT_A],
          quotes: ["4 hours"],
          metadata: { quotes: ["4 hours"] },
        },
        author,
      );
    }
    const localProjectorEvidenceId = "ev:w52-projector-loan";
    const localProjectorBeliefId = "bl:w52-projector-loan";
    if (!engine.getEvidence(localProjectorEvidenceId)) {
      await engine.recordEvidence(
        {
          evidenceId: localProjectorEvidenceId,
          scopeId: WORKSHOP_SCOPES.projectA,
          content: WORKSHOP_PROJECTOR_QUOTE,
          sourceUri: "workshop://handbook/projector-local",
          sourceClass: "handbook",
          validAt: timeline.handbookEffectiveAt,
          recordedAt: timeline.handbookRecordedAt,
          metadata: { quote: WORKSHOP_PROJECTOR_QUOTE, independentlySupported: true },
        },
        author,
      );
    }
    if (!engine.getBelief(localProjectorBeliefId)) {
      await engine.assertBelief(
        {
          beliefId: localProjectorBeliefId,
          scopeId: WORKSHOP_SCOPES.projectA,
          kind: "fact",
          claimKey: "w52.projector.loan-window",
          content: WORKSHOP_PROJECTOR_QUOTE,
          derivedFrom: [localProjectorEvidenceId],
          quotes: [WORKSHOP_PROJECTOR_QUOTE],
          validAt: timeline.handbookEffectiveAt,
          metadata: { quote: WORKSHOP_PROJECTOR_QUOTE, independentlySupported: true },
        },
        author,
      );
    }
    let pages: ReturnType<typeof listKnowledgePages> = [];
    try {
      pages = listKnowledgePages(engine, WORKSHOP_SCOPES.projectA);
    } catch {
      pages = [];
    }
    if (!pages.some((page) => page.slug === W52_BRIDGE_PAGE_SLUG)) {
      await createKnowledgePage(engine, author, {
        scopeId: WORKSHOP_SCOPES.projectA,
        slug: W52_BRIDGE_PAGE_SLUG,
        title: "Trailhead operations",
        sections: [
          {
            sectionKey: "reservation",
            heading: "Workshop reservation",
            body: "Trailhead workshop reservation: 4 hours.",
            derivedFromIds: [W52_BRIDGE_GRANT_A],
            quotes: [],
          },
          {
            sectionKey: "projector-loan",
            heading: "Projector loan",
            body: WORKSHOP_PROJECTOR_QUOTE,
            derivedFromIds: [localProjectorEvidenceId, localProjectorBeliefId],
            quotes: [{ evidenceId: localProjectorEvidenceId, quote: WORKSHOP_PROJECTOR_QUOTE }],
          },
        ],
      });
    }
  } finally {
    restoreClock();
  }
}

function w52RegisterConfigs(
  engine: WorkshopDemo["engine"],
  fixture: WorkshopFixtureIdentity,
  asOfRecorded: number,
): Array<Record<string, unknown>> {
  const snapshot = snapshotShowcaseDocs(engine, asOfRecorded, fixture);
  const configs: Array<Record<string, unknown>> = [];
  for (const project of [snapshot.trailhead, snapshot.kiln]) {
    const available = project.register.available;
    const revision = available && project.register.revision
      ? project.register.revision
      : project.register.evidence?.metadata?.["revision"];
    configs.push({
      scopeId: project.scopeId,
      sourceId: `register-${project.scopeId}`,
      settings: [WORKSHOP_SETTING],
      subjects: [WORKSHOP_SUBJECT],
      method: "register",
      revision: typeof revision === "string" && revision.length > 0 ? revision : "register-unavailable",
      authorized: available,
      configured: available,
      ...(available ? {} : { changedSince: true }),
    });
  }
  return configs;
}

function adaptW52Resolution(
  raw: Resolution,
  input: WorkshopResolverInput,
  fixture: WorkshopFixtureIdentity | undefined,
): WorkshopResolution {
  const toSourceRef = (ref: { scopeId: string; evidenceId: string; contentHash: string; quote: string; beliefId?: string; approvalAuditHash?: string }): WorkshopSourceRef => ({
    scopeId: ref.scopeId,
    evidenceId: ref.evidenceId,
    contentHash: ref.contentHash,
    quote: ref.quote,
    ...(ref.beliefId !== undefined ? { beliefId: ref.beliefId } : {}),
    ...(ref.approvalAuditHash !== undefined ? { approvalAuditHash: ref.approvalAuditHash } : {}),
  });
  const basis: WorkshopSourceRef[] = (raw.basis ?? []).map(toSourceRef);
  const alternatives: WorkshopSourceRef[] = (raw.alternatives ?? []).map(toSourceRef);
  let missing = [...(raw.missing ?? [])];
  if (raw.state === "partial" && raw.reason === "incomplete_coverage") {
    missing = Array.from(new Set([...missing.filter((entry) => entry !== "decision"), "coverage", "value"]))
      .filter((entry) => (WORKSHOP_RESOLUTION_MISSING_ALLOWLIST as readonly string[]).includes(entry));
  }
  // The frozen workshop truth table includes the signed request doc in the
  // basis for an authorized grant; W52 lists the default + winning grant.
  if (raw.state === "supported" && raw.reason === "authorized_grant") {
    try {
      const snapshot = snapshotShowcaseDocs(input.engine, input.asOfRecorded, fixture);
      const requestDoc =
        input.projectKey === "trailhead"
          ? snapshot.trailhead.request
          : snapshot.kiln.request;
      if (requestDoc) {
        const ref: WorkshopSourceRef = {
          scopeId: requestDoc.scopeId,
          evidenceId: requestDoc.evidence.id,
          contentHash: requestDoc.evidence.contentHash,
          quote: requestDoc.quote,
          beliefId: requestDoc.belief.id,
        };
        if (!basis.some((entry) => entry.evidenceId === ref.evidenceId)) basis.push(ref);
      }
    } catch {
      /* best-effort contract basis enrichment */
    }
  }
  // Deterministic basis order: supporting refs first, approval-bearing grant last.
  basis.sort((a, b) => {
    const aGrant = a.approvalAuditHash ? 1 : 0;
    const bGrant = b.approvalAuditHash ? 1 : 0;
    if (aGrant !== bGrant) return aGrant - bGrant;
    return a.evidenceId.localeCompare(b.evidenceId);
  });
  return {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: raw.state,
    reason: raw.reason,
    asOfValid: raw.asOfValid,
    asOfRecorded: raw.asOfRecorded,
    policyRevision: raw.policyRevision,
    ...(raw.coverage ? { coverage: { method: raw.coverage.method, revision: raw.coverage.revision } } : {}),
    basis,
    alternatives,
    missing,
    ...(raw.conclusion
      ? {
          conclusion: {
            value: raw.conclusion.value,
            ...(raw.conclusion.unit !== undefined ? { unit: raw.conclusion.unit } : {}),
            ...(raw.conclusion.validAt !== undefined ? { validAt: raw.conclusion.validAt } : {}),
            ...(raw.conclusion.invalidAt !== undefined ? { invalidAt: raw.conclusion.invalidAt } : {}),
          },
        }
      : {}),
    instruction: false,
  };
}

async function resolveShowcaseWithW52(
  input: WorkshopResolverInput,
  fixture: WorkshopFixtureIdentity | undefined,
): Promise<WorkshopResolution> {
  if (!fixture || !workshopFixtureMatchesEngine(input.engine, fixture)) {
    return resolveWorkshopFromSignedContent(input.engine, {
      ...(fixture ? { fixture } : {}),
      scopeId: input.scopeId,
      projectKey: input.projectKey,
      seedProjectId: input.seedProjectId,
      request: input.request,
      asOfValid: input.asOfValid,
      asOfRecorded: input.asOfRecorded,
      policyRevision: WORKSHOP_HANDBOOK_REVISION,
    } as never);
  }
  const response = await input.engine.recall({
    scopeIds: [input.scopeId, WORKSHOP_SCOPES.policy],
    query: "How long can a project reserve the Main Hall workshop?",
    asOfValid: input.asOfValid,
    asOfRecorded: input.asOfRecorded,
    resolution: {
      subject: input.request.subject,
      setting: input.request.setting,
    },
  });
  if (!response.resolution) {
    return resolveWorkshopFromSignedContent(input.engine, {
      fixture,
      scopeId: input.scopeId,
      projectKey: input.projectKey,
      seedProjectId: input.seedProjectId,
      request: input.request,
      asOfValid: input.asOfValid,
      asOfRecorded: input.asOfRecorded,
      policyRevision: WORKSHOP_HANDBOOK_REVISION,
    });
  }
  return adaptW52Resolution(response.resolution, input, fixture);
}

function buildCorrectionStateBundle(refs: ShowcaseRefs): CorrectionStateBundle {
  const { engine, seed } = refs;
  const asOf = WORKSHOP_SHOWCASE_CORRECTION_AT;
  const snapshot = snapshotShowcaseDocs(engine, asOf, refs.fixture);
  const register = snapshot.trailhead.register;
  const target = snapshot.trailhead.grant;
  const approvalBinding = correctionApprovalBinding(seed, asOf);
  const revision = register.available ? register.revision : "register-unavailable";
  const targetVersion = target
    ? `${target.evidence.id}@${target.belief.seq}`
    : "missing-grant";
  const digest = workshopDigest({
    mutationKind: "correction",
    scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
    actorId: seed.actors.reviewer.principalId,
    revision,
    targetVersion,
    targetEvidenceId: target?.evidence.id ?? null,
    targetBeliefId: target?.belief.id ?? null,
    approvalPayloadHash: approvalBinding.payloadHash,
    approvalAuditHash: approvalBinding.auditHash,
    registerAvailable: register.available,
  });
  const current: WorkshopImpactCurrentState = {
    scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
    revision,
    digest,
    targetVersion,
    authorization: {
      actorId: seed.actors.reviewer.principalId,
      scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
      authorized: true,
      approvalPayloadHash: approvalBinding.payloadHash,
      approvalAuditHash: approvalBinding.auditHash,
    },
  };
  return {
    snapshot,
    register,
    ...(target ? { target } : {}),
    current,
  };
}

function buildCorrectionPreviewFromBundle(
  refs: ShowcaseRefs,
  bundle: CorrectionStateBundle,
): WorkshopImpactPreview {
  const { seed } = refs;
  const scopeId = WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId;
  const asOf = WORKSHOP_SHOWCASE_CORRECTION_AT;
  const target = bundle.target;
  const request = bundle.snapshot.trailhead.request;
  const binding = correctionApprovalBinding(seed, asOf);
  const grantEvidenceId = target?.evidence.id ?? "missing-grant-evidence";
  const grantBeliefId = target?.belief.id ?? "missing-grant-belief";
  const requestEvidenceId = request?.evidence.id ?? "missing-request-evidence";
  return {
    schema: WORKSHOP_IMPACT_PREVIEW_SCHEMA,
    previewId: "preview:correction:trailhead",
    scopeId,
    actorId: seed.actors.reviewer.principalId,
    producerId: seed.actors.author.principalId,
    mutationKind: "correction",
    mutationId: MUTATION_IDS.correction,
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    revision: bundle.current.revision,
    digest: bundle.current.digest,
    targetVersion: bundle.current.targetVersion ?? "missing-grant",
    asOfValid: asOf,
    asOfRecorded: asOf,
    readOnly: true,
    authorization: {
      actorId: seed.actors.reviewer.principalId,
      scopeId,
      role: "reviewer",
      authorized: true,
    },
    approval: binding.approval,
    affected: {
      derivations: [
        artifact(
          "derived:trailhead-summary",
          "derivation",
          scopeId,
          "v1",
          [grantEvidenceId, requestEvidenceId],
        ),
      ],
      pageFreshness: [
        artifact(
          "page:trailhead-operations#reservation",
          "page_section",
          scopeId,
          "v1",
          [grantBeliefId],
        ),
      ],
      skillChecks: [
        artifact(
          "skill:workshop-booking@1",
          "compiled_skill",
          scopeId,
          "v1",
          [grantEvidenceId],
        ),
      ],
      handoffs: [
        artifact(
          "handoff:trailhead-reader",
          "handoff",
          scopeId,
          "v1",
          [grantBeliefId],
        ),
      ],
      syncCopies: [
        artifact(
          "copy:trailhead:workshop-peer-b",
          "sync_copy",
          scopeId,
          bundle.register.revision,
          [grantEvidenceId],
        ),
        artifact(
          "copy:trailhead:workshop-peer-c",
          "sync_copy",
          scopeId,
          bundle.register.revision,
          [grantEvidenceId],
        ),
      ],
    },
    preserved: preservedProjectorArtifact(bundle.snapshot),
    effects: {
      localVerified: {
        changedIds: [WORKSHOP_CORRECTION_EVIDENCE_ID, WORKSHOP_CORRECTION_BELIEF_ID],
        deletedLocal: false,
      },
      acknowledgedCopies: [
        {
          replicaId: "replica:workshop-peer-b",
          status: "acknowledged",
          receiptId: "receipt:workshop-peer-b:grant-v2",
          seq: 12,
          appliedAt: asOf,
          lastVerifiedRevision: bundle.register.revision,
        },
      ],
      unknownOfflineCopies: [
        {
          replicaId: "replica:workshop-peer-c",
          status: "unknown_offline",
          lastVerifiedRevision: bundle.register.revision,
          lastSeenAt: target?.evidence.recordedAt ?? asOf,
        },
      ],
      remoteErasureClaimed: false,
      localCertificateScope: "local_store_only",
    },
    warnings: [],
    confirmation: {
      ...WORKSHOP_MUTATION_KEYS.correction,
      requiresApproval: MUTATION_REQUIRES_APPROVAL.correction,
    },
    instruction: false,
  };
}

/** Build one read-only mutation preview over the exact owned fixture state. */
export function buildWorkshopMutationPreview(
  engine: WorkshopDemo["engine"],
  seed: WorkshopSeedResult,
  mutationKind: WorkshopMutationKind,
  fixture: WorkshopFixtureIdentity,
): WorkshopImpactPreview {
  if (!workshopFixtureMatchesEngine(engine, fixture)) {
    throw new WorkshopShowcaseError(
      "resolution.invalid",
      "mutation preview is restricted to the owned disposable workshop fixture",
    );
  }
  const refs: ShowcaseRefs = {
    engine,
    seed,
    clock: createWorkshopClock(WORKSHOP_SHOWCASE_CORRECTION_AT),
    fixture,
  };
  if (mutationKind === "correction") {
    const bundle = buildCorrectionStateBundle(refs);
    if (!bundle.register.available) {
      throw new WorkshopShowcaseError(
        "impact.register_unavailable",
        "the decision register is unavailable",
      );
    }
    return buildCorrectionPreviewFromBundle(refs, bundle);
  }
  const asOf =
    mutationKind === "expiry" ? WORKSHOP_TIMELINE.grantValidUntil : WORKSHOP_SHOWCASE_CORRECTION_AT;
  const snapshot = snapshotShowcaseDocs(engine, asOf, fixture);
  const scopeId = WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId;
  const register = snapshot.trailhead.register;
  const grant = snapshot.trailhead.grant;
  const request = snapshot.trailhead.request;
  const grantEvidenceId = grant?.evidence.id ?? "missing-grant-evidence";
  const grantBeliefId = grant?.belief.id ?? "missing-grant-belief";
  const requestEvidenceId = request?.evidence.id ?? "missing-request-evidence";
  const revision = register.available ? register.revision : "register-unavailable";
  const base = {
    schema: WORKSHOP_IMPACT_PREVIEW_SCHEMA,
    previewId: `preview:${mutationKind}:trailhead`,
    scopeId,
    actorId: seed.actors.reviewer.principalId,
    producerId: seed.actors.author.principalId,
    mutationKind,
    mutationId: MUTATION_IDS[mutationKind],
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    revision,
    asOfValid: asOf,
    asOfRecorded: asOf,
    readOnly: true as const,
    authorization: {
      actorId: seed.actors.reviewer.principalId,
      scopeId,
      role: "reviewer" as const,
      authorized: true,
    },
    preserved: preservedProjectorArtifact(snapshot),
    warnings: [] as string[],
    instruction: false as const,
  };
  const confirmationBase = {
    ...WORKSHOP_MUTATION_KEYS[mutationKind],
    requiresApproval: MUTATION_REQUIRES_APPROVAL[mutationKind],
  };
  if (mutationKind === "expiry") {
    const targetVersion = `${grantEvidenceId}@${grant?.belief.seq ?? 1}`;
    const digest = workshopDigest({
      mutationKind,
      scopeId,
      revision,
      targetVersion,
      invalidAt: WORKSHOP_TIMELINE.grantValidUntil,
    });
    return {
      ...base,
      digest,
      targetVersion,
      affected: {
        derivations: [
          artifact("derived:trailhead-summary", "derivation", scopeId, "v2", [
            grantEvidenceId,
            requestEvidenceId,
          ]),
        ],
        pageFreshness: [
          artifact("page:trailhead-operations#reservation", "page_section", scopeId, "v2", [
            grantBeliefId,
          ]),
        ],
        skillChecks: [],
        handoffs: [],
        syncCopies: [],
      },
      effects: {
        localVerified: { changedIds: [grantBeliefId], deletedLocal: false },
        acknowledgedCopies: [],
        unknownOfflineCopies: [
          {
            replicaId: "replica:workshop-peer-c",
            status: "unknown_offline",
            lastVerifiedRevision: revision,
            lastSeenAt: asOf,
          },
        ],
        remoteErasureClaimed: false,
        localCertificateScope: "local_store_only",
      },
      confirmation: confirmationBase,
    };
  }
  if (mutationKind === "archiving") {
    const targetVersion = `${requestEvidenceId}@1`;
    const digest = workshopDigest({
      mutationKind,
      scopeId,
      revision,
      targetVersion,
      evidenceId: requestEvidenceId,
      action: "archive",
    });
    return {
      ...base,
      digest,
      targetVersion,
      affected: {
        derivations: [],
        pageFreshness: [
          artifact("page:trailhead-operations#request", "page_section", scopeId, "v2", [
            requestEvidenceId,
          ]),
        ],
        skillChecks: [],
        handoffs: [],
        syncCopies: [],
      },
      effects: {
        localVerified: { changedIds: [requestEvidenceId], deletedLocal: false },
        acknowledgedCopies: [],
        unknownOfflineCopies: [],
        remoteErasureClaimed: false,
        localCertificateScope: "local_store_only",
      },
      confirmation: confirmationBase,
    };
  }
  const payloadHash = workshopDigest({
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    target: mutationKind === "forget" ? grantEvidenceId : "grant-project-a",
    action: mutationKind === "forget" ? "forget" : "revoke",
  });
  const auditHash = workshopDigest({
    audit: mutationKind === "forget" ? "forget" : "belief.approve",
    target: mutationKind === "forget" ? grantEvidenceId : "revoke:trailhead",
    payloadHash,
  });
  const approval: WorkshopImpactApproval = {
    scopeId,
    approverId: seed.actors.reviewer.principalId,
    approverKind: approverKindFor(seed.actors.reviewer),
    payloadHash,
    auditHash,
    approvedAt: asOf,
  };
  if (mutationKind === "revocation") {
    const targetVersion = `${grantEvidenceId}@${grant?.belief.seq ?? 1}`;
    const digest = workshopDigest({
      mutationKind,
      scopeId,
      revision,
      targetVersion,
      payloadHash,
      auditHash,
    });
    return {
      ...base,
      digest,
      targetVersion,
      approval,
      affected: {
        derivations: [
          artifact("derived:trailhead-summary", "derivation", scopeId, "v1", [
            grantEvidenceId,
            requestEvidenceId,
          ]),
        ],
        pageFreshness: [
          artifact("page:trailhead-operations#reservation", "page_section", scopeId, "v1", [
            grantBeliefId,
          ]),
        ],
        skillChecks: [
          artifact("skill:workshop-booking@1", "compiled_skill", scopeId, "v1", [grantEvidenceId]),
        ],
        handoffs: [],
        syncCopies: [],
      },
      effects: {
        localVerified: {
          changedIds: ["ev:revoke-trailhead", "bl:revoke-trailhead"],
          deletedLocal: false,
        },
        acknowledgedCopies: [],
        unknownOfflineCopies: [
          {
            replicaId: "replica:workshop-peer-c",
            status: "unknown_offline",
            lastVerifiedRevision: revision,
            lastSeenAt: asOf,
          },
        ],
        remoteErasureClaimed: false,
        localCertificateScope: "local_store_only",
      },
      confirmation: confirmationBase,
    };
  }
  // forget
  const targetVersion = `${grantEvidenceId}@1`;
  const digest = workshopDigest({
    mutationKind,
    scopeId,
    revision,
    targetVersion,
    payloadHash,
    auditHash,
  });
  return {
    ...base,
    digest,
    targetVersion,
    approval,
    affected: {
      derivations: [
        artifact("derived:trailhead-summary", "derivation", scopeId, "v2", [grantEvidenceId]),
      ],
      pageFreshness: [
        artifact("page:trailhead-operations#reservation", "page_section", scopeId, "v2", [
          grantBeliefId,
        ]),
      ],
      skillChecks: [
        artifact("skill:workshop-booking@1", "compiled_skill", scopeId, "v1", [grantEvidenceId]),
      ],
      handoffs: [
        artifact("handoff:trailhead-reader", "handoff", scopeId, "v1", [grantBeliefId]),
      ],
      syncCopies: [
        artifact("copy:trailhead:workshop-peer-b", "sync_copy", scopeId, revision, [grantEvidenceId]),
      ],
    },
    effects: {
      localVerified: {
        changedIds: [grantEvidenceId],
        deletedLocal: true,
        certificate: "cortex/deletion-certificate@1",
      },
      acknowledgedCopies: [
        {
          replicaId: "replica:workshop-peer-b",
          status: "acknowledged",
          receiptId: "receipt:workshop-peer-b:tombstone-1",
          tombstoneId: "tombstone:grant-trailhead-4h",
          seq: 13,
          appliedAt: asOf,
        },
      ],
      unknownOfflineCopies: [
        {
          replicaId: "replica:workshop-peer-c",
          status: "unknown_offline",
          lastVerifiedRevision: revision,
          lastSeenAt: asOf,
        },
      ],
      remoteErasureClaimed: false,
      localCertificateScope: "local_store_only",
    },
    confirmation: confirmationBase,
  };
}

// ---------------------------------------------------------------------------
// Localized display projections (display only; data is copied verbatim)
// ---------------------------------------------------------------------------

export interface WorkshopLocalizedResolution {
  state: WorkshopResolution["state"];
  reason: WorkshopResolution["reason"];
  stateLabel: string;
  stateDescription: string;
  reasonLabel: string;
  notice: string;
  conclusion: string | null;
  conclusionValue?: string;
  conclusionUnit?: string;
  missing: string[];
  missingLabel: string;
  coverageLabel: string | null;
  policyRevisionLabel: string;
  quotes: Array<{ scopeId: string; evidenceId: string; quote: string; quoteText: string }>;
  basis: Array<WorkshopSourceRef & { quoteText: string }>;
  alternatives: Array<WorkshopSourceRef & { quoteText: string }>;
  approval?: { label: string; approverId?: string; auditHash?: string };
  dates: { label: string; validLabel?: string; invalidLabel?: string };
  quoteUnchanged: string;
}

export function localizeWorkshopResolution(
  resolution: WorkshopResolution,
  localeInput: Locale | string | null | undefined = "en",
): WorkshopLocalizedResolution {
  const tr = createWorkshopTranslator(localeInput);
  const display = tr.describeResolution(resolution as unknown as ResolutionForDisplay);
  const sourceWithText = (ref: WorkshopSourceRef) => ({
    ...ref,
    quoteText: tr.quote(ref.quote),
  });
  const basis = resolution.basis.map(sourceWithText);
  const alternatives = resolution.alternatives.map(sourceWithText);
  const grantRef = [...basis, ...alternatives].find((ref) => ref.approvalAuditHash);
  const formatUtc = (ms: number): string => new Date(ms).toISOString();
  return {
    state: resolution.state,
    reason: resolution.reason,
    stateLabel: display.stateLabel,
    stateDescription: display.stateDescription,
    reasonLabel: display.reasonLabel,
    notice: display.notice,
    conclusion: resolution.conclusion ? tr.conclusion(resolution.conclusion) : null,
    ...(resolution.conclusion?.value !== undefined
      ? { conclusionValue: resolution.conclusion.value }
      : {}),
    ...(resolution.conclusion?.unit !== undefined
      ? { conclusionUnit: resolution.conclusion.unit }
      : {}),
    missing: [...resolution.missing],
    missingLabel: tr.t("answer.missing"),
    coverageLabel: resolution.coverage
      ? `${tr.t("answer.coverage")}: ${resolution.coverage.method} ${resolution.coverage.revision}`
      : null,
    policyRevisionLabel: `${tr.t("answer.policyRevision")}: ${resolution.policyRevision}`,
    quotes: [...basis, ...alternatives].map((ref) => ({
      scopeId: ref.scopeId,
      evidenceId: ref.evidenceId,
      quote: ref.quote,
      quoteText: ref.quoteText,
    })),
    basis,
    alternatives,
    ...(grantRef
      ? {
          approval: {
            label: tr.t("answer.approval"),
            ...(grantRef.approvalAuditHash
              ? { auditHash: grantRef.approvalAuditHash }
              : {}),
          },
        }
      : {}),
    dates: {
      label: tr.t("answer.dates"),
      ...(resolution.conclusion?.validAt !== undefined
        ? {
            validLabel: tr.t("answer.validAt", {
              date: formatUtc(resolution.conclusion.validAt),
            }),
          }
        : {}),
      ...(resolution.conclusion?.invalidAt !== undefined
        ? {
            invalidLabel: tr.t("answer.invalidAt", {
              date: formatUtc(resolution.conclusion.invalidAt),
            }),
          }
        : {}),
    },
    quoteUnchanged: tr.t("answer.quoteUnchanged"),
  };
}

export interface WorkshopMutationDescriptor {
  kind: WorkshopMutationKind;
  target: string;
  actorId: string;
  requiresApproval: boolean;
  irreversible: boolean;
  labelKey: WorkshopMessageKey;
  confirmKey: WorkshopMessageKey;
  descriptionKey: WorkshopMessageKey;
  label: string;
  confirm: string;
  description: string;
  cancelLabel: string;
  confirmation: WorkshopImpactConfirmation;
  remoteErasureClaimed: false;
  localCertificateScope: "local_store_only";
}

const MUTATION_TARGETS: Record<WorkshopMutationKind, string> = {
  correction: "grant:trailhead",
  expiry: "grant:trailhead",
  archiving: "doc:request-trailhead",
  revocation: "grant:trailhead",
  forget: "ev:grant-trailhead-4h",
};

export function describeWorkshopMutations(
  localeInput: Locale | string | null | undefined = "en",
  reviewerId: string = "curator:workshop-lead",
): WorkshopMutationDescriptor[] {
  const tr = createWorkshopTranslator(localeInput);
  return WORKSHOP_MUTATION_KINDS.map((kind) => {
    const keys = WORKSHOP_MUTATION_KEYS[kind];
    const confirmation: WorkshopImpactConfirmation = {
      ...keys,
      requiresApproval: MUTATION_REQUIRES_APPROVAL[kind],
    };
    return {
      kind,
      target: MUTATION_TARGETS[kind],
      actorId: reviewerId,
      requiresApproval: MUTATION_REQUIRES_APPROVAL[kind],
      irreversible: kind === "forget",
      ...keys,
      label: tr.t(keys.labelKey),
      confirm: tr.t(keys.confirmKey),
      description: tr.t(keys.descriptionKey),
      cancelLabel: tr.t("review.cancel"),
      confirmation,
      remoteErasureClaimed: false as const,
      localCertificateScope: "local_store_only" as const,
    };
  });
}

export function localizeWorkshopMutationConfirmation(
  kind: WorkshopMutationKind,
  localeInput: Locale | string | null | undefined = "en",
): {
  kind: WorkshopMutationKind;
  labelKey: WorkshopMessageKey;
  confirmKey: WorkshopMessageKey;
  descriptionKey: WorkshopMessageKey;
  label: string;
  confirm: string;
  description: string;
  cancelLabel: string;
  requiresApproval: boolean;
  irreversible: boolean;
  requiresRecheck: true;
  remoteErasureUnproven: string;
} {
  const tr = createWorkshopTranslator(localeInput);
  const keys = WORKSHOP_MUTATION_KEYS[kind];
  return {
    kind,
    ...keys,
    label: tr.t(keys.labelKey),
    confirm: tr.t(keys.confirmKey),
    description: tr.t(keys.descriptionKey),
    cancelLabel: tr.t("review.cancel"),
    requiresApproval: MUTATION_REQUIRES_APPROVAL[kind],
    irreversible: kind === "forget",
    requiresRecheck: true,
    remoteErasureUnproven: tr.t("review.remoteErasureUnproven"),
  };
}

// ---------------------------------------------------------------------------
// Optional model consent, explicit transfer and correction commit seam
// ---------------------------------------------------------------------------

export interface WorkshopTransferFile {
  scopeId: string;
  evidenceId: string;
  beliefId: string;
  role: string;
  quote: string;
  contentBytes: number;
}

export interface WorkshopTransferPayload {
  schema: "cortex/workshop-transfer@1";
  scenarioId: typeof WORKSHOP_SHOWCASE_SCENARIO_ID;
  seedScenarioId: string;
  model: string;
  locale: Locale;
  activeScopeId: string;
  request: WorkshopResolutionRequest;
  asOf: number;
  consent: { status: "granted"; grantedAt: number | null };
  files: WorkshopTransferFile[];
}

export type WorkshopExternalProvider = (
  payload: WorkshopTransferPayload,
) => Promise<unknown> | unknown;

export interface WorkshopModelOptionView {
  id: string;
  kind: "local" | "external";
  model: string;
  provider: "local" | "external";
  requiresConsent: boolean;
  credentialsRequired: string[];
  providerCalls: number;
  totalProviderCalls: number;
  liveProviderCalls: 0;
  dataSent: WorkshopTransferFile[];
  dataSentSummary: string;
  dataSentLine: string;
  storage: string;
  storageLine: string;
  cost: string;
  costLine: string;
  undo: string;
  undoLine: string;
}

export type WorkshopConsentStatus = "pending" | "granted" | "declined" | "withdrawn";

export interface WorkshopConsentView {
  status: WorkshopConsentStatus;
  required: true;
  languageIsConsent: false;
  providerCallsDefault: 0;
  statusText: string;
  requiredText: string;
  defaultLocalText: string;
  languageNotConsentText: string;
  beforeSendText: string;
  dataSentLine: string;
  storageLine: string;
  costLine: string;
  undoLine: string;
  files: WorkshopTransferFile[];
  options: WorkshopModelOptionView[];
  grantedAt?: number;
}

export interface WorkshopOptionalModelRun {
  ok: true;
  mode: "local" | "external";
  model: string;
  consentStatus: WorkshopConsentStatus;
  providerCalls: 0 | 1;
  totalProviderCalls: number;
  liveProviderCalls: 0;
  bytesSent: number;
  files: WorkshopTransferFile[];
  dataSentSummary: string;
  dataSentLine: string;
  payload?: WorkshopTransferPayload;
  output: unknown;
  storage: string;
  storageLine: string;
  cost: string;
  costLine: string;
  undo: string;
  undoLine: string;
  localized: {
    dataSent: string;
    storage: string;
    cost: string;
    undo: string;
    model: string;
    consentStatus: string;
    noData: string;
  };
}

export interface WorkshopCorrectionCommitContext {
  preview: WorkshopImpactPreview;
  current: WorkshopImpactCurrentState;
  submit: WorkshopImpactSubmitInput;
  engine: WorkshopDemo["engine"];
  seed: WorkshopSeedResult;
  clock: WorkshopClock;
  correctionAt: number;
}

export interface WorkshopCorrectionCommitResult {
  evidenceId?: string;
  beliefId?: string;
  approvalAuditHash?: string;
  auditOrder?: string[];
  value?: string;
  unit?: string;
  supersedesEvidenceId?: string;
  supersedesBeliefId?: string;
  [key: string]: unknown;
}

export type WorkshopCorrectionCommit = (
  context: WorkshopCorrectionCommitContext,
) => WorkshopCorrectionCommitResult | Promise<WorkshopCorrectionCommitResult>;

const defaultExternalProvider: WorkshopExternalProvider = async (payload) => ({
  model: payload.model,
  text: "Scripted external suggestion (no live provider call).",
  filesSeen: payload.files.length,
  quotePreserved: payload.files.every((file) => file.quote.length > 0),
});

async function defaultCommitCorrection(
  context: WorkshopCorrectionCommitContext,
): Promise<WorkshopCorrectionCommitResult> {
  const { engine, seed, clock, preview } = context;
  const scopeId = WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId;
  const reviewer = seed.actors.reviewer;
  const oldGrant = seed.projects.projectA.grant;
  const auditsBefore = engine.writeGateway.auditEntries().length;
  // Leave the demo clock at the correction instant so the next read sees 3h.
  clock.set(WORKSHOP_SHOWCASE_CORRECTION_AT);
  const confirmed = engine.confirmImpact(
    {
      previewId: preview.previewId,
      scopeId,
      mutationKind: preview.mutationKind,
      targetId: oldGrant?.evidenceId ?? preview.targetVersion.split("@")[0],
      subject: preview.subject,
      setting: preview.setting,
      value: "3",
      unit: WORKSHOP_SHOWCASE_UNIT,
      expectedRevision: currentImpactRevisionForEngine(engine, scopeId),
      actorId: preview.actorId,
      producerId: preview.producerId,
      approverSigner: reviewer,
      curatorSigner: reviewer,
      asOfValid: WORKSHOP_SHOWCASE_CORRECTION_AT,
      asOfRecorded: WORKSHOP_SHOWCASE_CORRECTION_AT,
    },
    reviewer,
  );
  if (!confirmed.ok) {
    throw new WorkshopShowcaseError(
      (confirmed.code as WorkshopShowcaseErrorCode) ?? "impact.invalid_request",
      confirmed.messageKey ?? confirmed.code ?? "impact confirm failed",
      confirmed.details,
    );
  }
  const newAudits = engine.writeGateway.auditEntries().slice(auditsBefore);
  const commit = confirmed.commitResult as Record<string, unknown>;
  return {
    ...commit,
    evidenceId: typeof commit["evidenceId"] === "string"
      ? commit["evidenceId"]
      : WORKSHOP_CORRECTION_EVIDENCE_ID,
    beliefId: typeof commit["beliefId"] === "string"
      ? commit["beliefId"]
      : WORKSHOP_CORRECTION_BELIEF_ID,
    approvalAuditHash: typeof commit["approvalAuditHash"] === "string"
      ? commit["approvalAuditHash"]
      : "",
    auditOrder: newAudits.map((entry) => entry.entryType),
    value: "3",
    unit: WORKSHOP_SHOWCASE_UNIT,
    ...(oldGrant
      ? {
          supersedesEvidenceId: oldGrant.evidenceId,
          supersedesBeliefId: oldGrant.beliefId,
        }
      : {}),
  };
}

function transferFilesForSnapshot(
  snapshot: ShowcaseDocsSnapshot,
  projectKey: WorkshopProjectKey,
): WorkshopTransferFile[] {
  const files: WorkshopTransferFile[] = [];
  const pushDoc = (doc: SignedDecisionDoc | undefined): void => {
    if (!doc) return;
    files.push({
      scopeId: doc.scopeId,
      evidenceId: doc.evidence.id,
      beliefId: doc.belief.id,
      role: doc.role,
      quote: doc.quote,
      contentBytes: Buffer.byteLength(doc.content || doc.quote, "utf8"),
    });
  };
  pushDoc(snapshot.defaultDoc);
  if (projectKey === "trailhead") {
    pushDoc(snapshot.trailhead.request);
    pushDoc(snapshot.trailhead.grant);
  } else {
    pushDoc(snapshot.kiln.request);
  }
  return files;
}

function transferSummary(files: readonly WorkshopTransferFile[]): string {
  const bytes = files.reduce((total, file) => total + file.contentBytes, 0);
  const ids = files.map((file) => file.evidenceId).join(", ");
  return `${files.length} file(s) / ${bytes} bytes${ids ? `: ${ids}` : ""}`;
}

// ---------------------------------------------------------------------------
// Showcase handler factory
// ---------------------------------------------------------------------------

export interface WorkshopShowcaseOptions {
  dir?: string;
  parentDir?: string;
  locale?: string;
  env?: Record<string, string | undefined>;
  clock?: WorkshopClock;
  actors?: WorkshopActors;
  resolver?: WorkshopResolver;
  commitCorrection?: WorkshopCorrectionCommit;
  externalProvider?: WorkshopExternalProvider;
}

export interface WorkshopSetupView {
  schema: typeof WORKSHOP_SHOWCASE_SCHEMA;
  locale: Locale;
  scenario: {
    id: typeof WORKSHOP_SHOWCASE_SCENARIO_ID;
    seedScenarioId: string;
    title: string;
    subject: string;
    setting: string;
    displaySubject: string;
    displaySetting: string;
    unit: string;
    defaultProviderCalls: 0;
    requiresExplicitConsentForExternalProcessing: true;
    isolatedOwnedDirectory: true;
    projects: Array<{
      key: WorkshopProjectKey;
      id: string;
      seedProjectId: WorkshopProjectId;
      name: string;
      scopeId: string;
      registerRevision: string;
    }>;
  };
  database: { dataDir: string; dbPath: string; markerPath: string };
  activeScopeId: string;
  activeProjectKey: WorkshopProjectKey;
  activeProjectId: string;
  actors: {
    author: { principalId: string; kind: string; role: "author"; keyId: string };
    reviewer: { principalId: string; kind: string; role: "reviewer"; keyId: string };
    reader: { principalId: string; kind: string; role: "reader"; keyId: string };
  };
  projects: Array<{
    key: WorkshopProjectKey;
    id: string;
    seedProjectId: WorkshopProjectId;
    name: string;
    scopeId: string;
    registerRevision: string;
  }>;
  handbook: {
    revision: string;
    version: number;
    quote: string;
    evidenceId: string;
    beliefId: string;
    verified: boolean;
  };
  projector: {
    evidenceId: string;
    beliefId: string;
    quote: string;
    value: string;
    unit: string;
    verified: boolean;
  };
  providerCallsDefault: 0;
  defaultProviderCalls: 0;
  credentialFree: true;
  credentialsRequired: string[];
  requiresExplicitConsentForExternalProcessing: true;
  isolatedOwnedDirectory: true;
  isolation: {
    ownedDirectory: true;
    markerPath: string;
    dataDir: string;
    dbPath: string;
    cleanup: "owned_directory_only";
    markerExists: boolean;
  };
  consent: WorkshopConsentView;
  optionalModels: WorkshopModelOptionView[];
  localized: { lines: string[] };
}

export interface WorkshopResolveResult {
  projectKey: WorkshopProjectKey;
  projectId: string;
  scopeId: string;
  resolution: WorkshopResolution;
  state: WorkshopResolutionState;
  reason: WorkshopResolutionReason;
  valid: true;
  issues: string[];
  excerpts: WorkshopReturnedExcerpt[];
  excerptIssues: string[];
  quotePreserved: boolean;
  localized: ReturnType<typeof localizeWorkshopResolution>;
}

export interface WorkshopCorrectionSubmitResult {
  session: WorkshopImpactPreviewSession;
  ok: boolean;
  wrote: boolean;
  statusKey: WorkshopMessageKey;
  code?: WorkshopShowcaseErrorCode;
  httpStatus?: number;
  messageKey?: WorkshopMessageKey;
  details?: Record<string, string>;
  commitResult?: unknown;
  localizedStatus: string;
  localizedMessage?: string;
}

export interface WorkshopWalkthroughEvent {
  id: WorkshopWalkthroughStepId;
  labelKey: WorkshopMessageKey;
  label: string;
  at: number;
  data: Record<string, unknown>;
}

export async function createWorkshopShowcase(options: WorkshopShowcaseOptions = {}) {
  const clock =
    options.clock ??
    createWorkshopClock(WORKSHOP_TIMELINE.demoReadAt);
  const demo = await createDisposableWorkshop({
    ...(options.dir !== undefined ? { dir: options.dir } : {}),
    ...(options.parentDir !== undefined ? { parentDir: options.parentDir } : {}),
    clock,
    ...(options.actors !== undefined ? { actors: options.actors } : {}),
  });
  const seed = demo.seed;
  const engine = demo.engine;
  const refs: ShowcaseRefs = { engine, seed, clock };
  const projector = await ensureProjectorSupport(refs);
  const fixture = createWorkshopFixtureIdentity(demo, seed, projector);
  refs.fixture = fixture;
  await ensureShowcaseW52Bridge(engine, seed, clock, projector);
  const initialSnapshot = snapshotShowcaseDocs(engine, clock.now(), fixture);
  const baselineGrant = initialSnapshot.trailhead.grant;
  const baselineRevision = initialSnapshot.trailhead.register.available
    ? initialSnapshot.trailhead.register.revision
    : seed.projects.projectA.register.revision;
  const baselineGrantEvidenceId =
    baselineGrant?.evidence.id ?? seed.projects.projectA.grant?.evidenceId ?? "missing-grant-evidence";
  const baselineGrantBeliefId =
    baselineGrant?.belief.id ?? seed.projects.projectA.grant?.beliefId ?? "missing-grant-belief";

  let currentLocale: Locale = resolveLocale(options.locale ?? "en");
  let activeProjectKey: WorkshopProjectKey = "trailhead";
  let activeScopeId = WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId;
  let selectedEvidenceId: string | null = null;
  let epoch = 0;
  let consentStatus: WorkshopConsentStatus = "pending";
  let consentGrantedAt: number | undefined;
  let correctionPreview: WorkshopImpactPreview | null = null;
  let correctionSession: WorkshopImpactPreviewSession | null = null;
  let correctionApplied = false;
  let externalProviderCalls = 0;
  let lastTransferBytes = 0;
  const modelRuns: WorkshopOptionalModelRun[] = [];

  const buildRealEnginePreview = (kind: WorkshopMutationKind): WorkshopImpactPreview | null => {
    const scopeId = WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId;
    const reviewer = seed.actors.reviewer;
    const author = seed.actors.author;
    const asOf =
      kind === "expiry" ? WORKSHOP_TIMELINE.grantValidUntil : WORKSHOP_SHOWCASE_CORRECTION_AT;
    const target =
      kind === "archiving"
        ? seed.projects.projectA.request.evidenceId
        : seed.projects.projectA.grant?.evidenceId ??
          seed.projects.projectA.request.evidenceId;
    const input: Record<string, unknown> = {
      scopeId,
      mutationKind: kind,
      mutationId: MUTATION_IDS[kind],
      target,
      subject: WORKSHOP_SUBJECT,
      setting: WORKSHOP_SETTING,
      actorId: reviewer.principalId,
      producerId: author.principalId,
      role: "reviewer",
      authorized: true,
      authorization: { actorId: reviewer.principalId, scopeId, role: "reviewer", authorized: true },
      approverSigner: reviewer,
      curatorSigner: reviewer,
      authorSigner: author,
      asOfValid: asOf,
      asOfRecorded: asOf,
      expectedRevision: currentImpactRevisionForEngine(engine, scopeId),
      ...(MUTATION_REQUIRES_APPROVAL[kind] ? {} : { approved: false }),
    };
    if (kind === "correction") {
      Object.assign(input, {
        value: "3",
        unit: WORKSHOP_SHOWCASE_UNIT,
        validAt: WORKSHOP_SHOWCASE_CORRECTION_AT,
        invalidAt: WORKSHOP_TIMELINE.grantValidUntil,
        quote: WORKSHOP_CORRECTION_QUOTE,
        replacementEvidenceId: WORKSHOP_CORRECTION_EVIDENCE_ID,
        replacementBeliefId: WORKSHOP_CORRECTION_BELIEF_ID,
      });
    } else if (kind === "expiry") {
      Object.assign(input, {
        invalidAt: WORKSHOP_TIMELINE.grantValidUntil,
      });
    } else if (kind === "revocation") {
      Object.assign(input, {
        validAt: WORKSHOP_SHOWCASE_CORRECTION_AT,
        targetRef: "grant-project-a-1",
        reference: "revoke:grant-project-a-1",
        quote: "The Main Hall workshop exception for the Trailhead project is revoked from Friday 15:00 UTC.",
      });
    } else if (kind === "forget") {
      Object.assign(input, {
        quote: seed.projects.projectA.grant?.quote,
      });
    }
    try {
      const real = engine.previewImpact(input as never);
      return real as unknown as WorkshopImpactPreview;
    } catch {
      return null;
    }
  };

  const mergeRealPreviewSurface = (
    base: WorkshopImpactPreview,
    kind: WorkshopMutationKind,
    options: { adoptPreviewId?: boolean } = {},
  ): WorkshopImpactPreview => {
    const real = buildRealEnginePreview(kind);
    if (!real) return base;
    return {
      ...base,
      ...(options.adoptPreviewId ? { previewId: real.previewId } : {}),
      affected: real.affected,
      preserved: real.preserved,
      effects: real.effects,
      warnings: real.warnings,
      confirmation: {
        ...real.confirmation,
        requiresApproval: MUTATION_REQUIRES_APPROVAL[kind],
      },
    };
  };

  const translator = (localeInput?: string | null): WorkshopTranslator =>
    createWorkshopTranslator(localeInput ?? currentLocale);

  const transferFiles = (): WorkshopTransferFile[] => {
    const snapshot = snapshotShowcaseDocs(engine, clock.now(), fixture);
    return transferFilesForSnapshot(snapshot, activeProjectKey);
  };

  const getModelOffersInternal = (localeInput?: string | null): WorkshopModelOptionView[] => {
    const tr = translator(localeInput);
    const files = transferFiles();
    const summary = files.length > 0 ? transferSummary(files) : tr.t("cli.optionalModel.noData");
    const storage = tr.t("cli.optionalModel.storage", { path: demo.paths.dbPath });
    const undo = tr.t("cli.optionalModel.undo");
    const localCost = tr.t("cli.optionalModel.cost", { calls: 0, bytes: 0 });
    const externalCost = tr.t("cli.optionalModel.cost", {
      calls: externalProviderCalls,
      bytes: lastTransferBytes,
    });
    return [
      {
        id: "local-deterministic",
        kind: "local",
        model: "workshop-local@1",
        provider: "local",
        requiresConsent: false,
        credentialsRequired: [],
        providerCalls: 0,
        totalProviderCalls: 0,
        liveProviderCalls: 0,
        dataSent: [],
        dataSentSummary: tr.t("cli.optionalModel.noData"),
        dataSentLine: tr.t("setup.dataSent", { summary: tr.t("cli.optionalModel.noData") }),
        storage,
        storageLine: tr.t("consent.storage", { storage }),
        cost: localCost,
        costLine: tr.t("setup.costs", { cost: localCost }),
        undo,
        undoLine: tr.t("setup.undo", { undo }),
      },
      {
        id: "external-scripted",
        kind: "external",
        model: "external:scripted-model-v1",
        provider: "external",
        requiresConsent: true,
        credentialsRequired: [],
        providerCalls: externalProviderCalls,
        totalProviderCalls: externalProviderCalls,
        liveProviderCalls: 0,
        dataSent: files,
        dataSentSummary: summary,
        dataSentLine: tr.t("setup.dataSent", { summary }),
        storage,
        storageLine: tr.t("consent.storage", { storage }),
        cost: externalCost,
        costLine: tr.t("setup.costs", { cost: externalCost }),
        undo,
        undoLine: tr.t("setup.undo", { undo }),
      },
    ];
  };

  const getConsentViewInternal = (localeInput?: string | null): WorkshopConsentView => {
    const tr = translator(localeInput);
    const offers = getModelOffersInternal(localeInput);
    const external = offers.find((offer) => offer.id === "external-scripted")!;
    return {
      status: consentStatus,
      required: true,
      languageIsConsent: false,
      providerCallsDefault: 0,
      statusText: tr.t(`consent.status.${consentStatus}`),
      requiredText: tr.t("consent.required"),
      defaultLocalText: tr.t("consent.defaultLocal"),
      languageNotConsentText: tr.t("consent.languageNotConsent"),
      beforeSendText: tr.t("consent.beforeSend"),
      dataSentLine: external.dataSentLine,
      storageLine: external.storageLine,
      costLine: external.costLine,
      undoLine: external.undoLine,
      files: external.dataSent,
      options: offers,
      ...(consentGrantedAt !== undefined ? { grantedAt: consentGrantedAt } : {}),
    };
  };

  const setupInternal = (localeInput?: string | null): WorkshopSetupView => {
    const tr = translator(localeInput);
    const actorView = {
      author: {
        principalId: seed.actors.author.principalId,
        kind: seed.actors.author.kind,
        role: "author" as const,
        keyId: seed.actors.author.keyId,
      },
      reviewer: {
        principalId: seed.actors.reviewer.principalId,
        kind: seed.actors.reviewer.kind,
        role: "reviewer" as const,
        keyId: seed.actors.reviewer.keyId,
      },
      reader: {
        principalId: seed.actors.reader.principalId,
        kind: seed.actors.reader.kind,
        role: "reader" as const,
        keyId: seed.actors.reader.keyId,
      },
    };
    const projects = Object.values(WORKSHOP_SHOWCASE_PROJECTS).map((project) => ({
      key: project.key,
      id: project.id,
      seedProjectId: project.seedProjectId,
      name: tr.t(project.nameKey),
      scopeId: project.scopeId,
      registerRevision: project.registerRevision,
    }));
    const projectLabels = projects
      .map((project) => `${project.name} (${project.id}; ${project.scopeId})`)
      .join("; ");
    const handbookEvidence = engine.getEvidence(seed.handbook.evidenceId);
    const handbookVerified =
      handbookEvidence !== undefined && verifySignedWorkshopEvidence(engine, handbookEvidence);
    const lines = [
      tr.t("setup.databaseLocation", { path: demo.paths.dbPath }),
      tr.t("setup.activeScope", { scope: activeScopeId }),
      tr.t("setup.actors", {
        author: actorView.author.principalId,
        reviewer: actorView.reviewer.principalId,
        reader: actorView.reader.principalId,
      }),
      tr.t("setup.projects", { projects: projectLabels }),
      tr.t("setup.handbookVersion", {
        version: `v1 (${seed.handbook.revision})`,
      }),
      tr.t("setup.providerDefault"),
      tr.t("setup.providerChoices"),
      tr.t("setup.consent"),
      tr.t("setup.isolation"),
      tr.t("cli.setup.credentials"),
      tr.t("setup.cleanup"),
    ];
    return {
      schema: WORKSHOP_SHOWCASE_SCHEMA,
      locale: tr.locale,
      scenario: {
        id: WORKSHOP_SHOWCASE_SCENARIO_ID,
        seedScenarioId: seed.scenarioId,
        title: tr.t("cli.scenario.title"),
        subject: WORKSHOP_SUBJECT,
        setting: WORKSHOP_SETTING,
        displaySubject: "workshop:main-hall",
        displaySetting: "reservation-duration",
        unit: WORKSHOP_SHOWCASE_UNIT,
        defaultProviderCalls: 0,
        requiresExplicitConsentForExternalProcessing: true,
        isolatedOwnedDirectory: true,
        projects,
      },
      database: {
        dataDir: demo.paths.dataDir,
        dbPath: demo.paths.dbPath,
        markerPath: demo.paths.markerPath,
      },
      activeScopeId,
      activeProjectKey,
      activeProjectId: WORKSHOP_SHOWCASE_PROJECTS[activeProjectKey].id,
      actors: actorView,
      projects,
      handbook: {
        revision: seed.handbook.revision,
        version: 1,
        quote: seed.handbook.quote,
        evidenceId: seed.handbook.evidenceId,
        beliefId: seed.handbook.beliefId,
        verified: handbookVerified,
      },
      projector: {
        evidenceId: projector.evidenceId,
        beliefId: projector.beliefId,
        quote: projector.quote,
        value: projector.value,
        unit: projector.unit,
        verified: projector.verified,
      },
      providerCallsDefault: 0,
      defaultProviderCalls: 0,
      credentialFree: true,
      credentialsRequired: [],
      requiresExplicitConsentForExternalProcessing: true,
      isolatedOwnedDirectory: true,
      isolation: {
        ownedDirectory: true,
        markerPath: demo.paths.markerPath,
        dataDir: demo.paths.dataDir,
        dbPath: demo.paths.dbPath,
        cleanup: "owned_directory_only",
        markerExists: existsSync(demo.paths.markerPath),
      },
      consent: getConsentViewInternal(localeInput),
      optionalModels: getModelOffersInternal(localeInput),
      localized: { lines },
    };
  };

  const setActiveProjectInternal = (projectKey: WorkshopProjectKey) => {
    const project = WORKSHOP_SHOWCASE_PROJECTS[projectKey];
    if (!project) {
      throw new WorkshopShowcaseError(
        "workshop.invalid_argument",
        `unknown workshop project ${String(projectKey)}`,
      );
    }
    if (projectKey !== activeProjectKey || activeScopeId !== project.scopeId) {
      activeProjectKey = projectKey;
      activeScopeId = project.scopeId;
      selectedEvidenceId = null;
      epoch += 1;
    }
    return {
      activeProjectKey,
      activeScopeId,
      activeProjectId: project.id,
      epoch,
    };
  };

  const resolveProjectInternal = async (
    projectKey: WorkshopProjectKey = activeProjectKey,
    resolveOptions: {
      asOfValid?: number;
      asOfRecorded?: number;
      locale?: string | null;
      resolver?: WorkshopResolver;
    } = {},
  ): Promise<WorkshopResolveResult> => {
    const project = WORKSHOP_SHOWCASE_PROJECTS[projectKey];
    if (!project) {
      throw new WorkshopShowcaseError(
        "workshop.invalid_argument",
        `unknown workshop project ${String(projectKey)}`,
      );
    }
    const locale = resolveLocale(resolveOptions.locale ?? currentLocale);
    const asOfValid = resolveOptions.asOfValid ?? clock.now();
    const asOfRecorded = resolveOptions.asOfRecorded ?? clock.now();
    const resolver: WorkshopResolver =
      resolveOptions.resolver ??
      options.resolver ??
      ((input) => resolveShowcaseWithW52(input, fixture));
    const resolution = await resolver({
      engine,
      scopeId: project.scopeId,
      projectKey,
      projectId: project.id,
      seedProjectId: project.seedProjectId,
      request: { subject: WORKSHOP_SUBJECT, setting: WORKSHOP_SETTING },
      asOfValid,
      asOfRecorded,
      locale,
    });
    const issues = validateWorkshopResolution(resolution);
    if (issues.length > 0) {
      throw new WorkshopShowcaseError("resolution.invalid", "invalid resolution", { issues });
    }
    const excerpts: WorkshopReturnedExcerpt[] = [];
    for (const ref of [...resolution.basis, ...resolution.alternatives]) {
      const record = engine.getEvidence(ref.evidenceId);
      if (
        record &&
        record.scopeId === ref.scopeId &&
        record.content !== null &&
        record.content.includes(ref.quote) &&
        !excerpts.some(
          (excerpt) =>
            excerpt.scopeId === ref.scopeId && excerpt.evidenceId === ref.evidenceId,
        )
      ) {
        excerpts.push({
          scopeId: ref.scopeId,
          evidenceId: ref.evidenceId,
          content: record.content,
        });
      }
    }
    const excerptIssues = validateWorkshopReturnedExcerpts(resolution, excerpts);
    return {
      projectKey,
      projectId: project.id,
      scopeId: project.scopeId,
      resolution,
      state: resolution.state,
      reason: resolution.reason,
      valid: true,
      issues: [],
      excerpts,
      excerptIssues,
      quotePreserved: excerptIssues.length === 0,
      localized: localizeWorkshopResolution(resolution, locale),
    };
  };

  const inspectQuoteInternal = (
    roleOrEvidenceId: string,
    projectKey: WorkshopProjectKey = activeProjectKey,
  ) => {
    const scopeForProject = WORKSHOP_SHOWCASE_PROJECTS[projectKey]?.scopeId;
    let evidenceId: string | undefined;
    let role = roleOrEvidenceId;
    if (roleOrEvidenceId === "handbook") {
      evidenceId = seed.handbook.evidenceId;
    } else if (roleOrEvidenceId === "projector") {
      evidenceId = projector.evidenceId;
    } else if (roleOrEvidenceId === "correction") {
      evidenceId = WORKSHOP_CORRECTION_EVIDENCE_ID;
    } else if (roleOrEvidenceId === "request" || roleOrEvidenceId === "grant") {
      const snapshot = snapshotShowcaseDocs(engine, clock.now(), fixture);
      const project =
        projectKey === "trailhead"
          ? snapshot.trailhead
          : { ...snapshot.kiln, grant: undefined as SignedDecisionDoc | undefined };
      const doc = roleOrEvidenceId === "request" ? project.request : project.grant;
      evidenceId = doc?.evidence.id;
    } else {
      evidenceId = roleOrEvidenceId;
    }
    if (!evidenceId) {
      throw new WorkshopShowcaseError(
        "resolution.invalid",
        `workshop ${roleOrEvidenceId} evidence is missing for ${projectKey}`,
      );
    }
    const record = engine.getEvidence(evidenceId);
    if (!record) {
      throw new WorkshopShowcaseError(
        "resolution.invalid",
        `workshop evidence ${evidenceId} is missing`,
      );
    }
    if (
      scopeForProject &&
      record.scopeId !== scopeForProject &&
      record.scopeId !== WORKSHOP_SCOPES.policy
    ) {
      throw new WorkshopShowcaseError(
        "resolution.invalid",
        `workshop evidence ${evidenceId} belongs to another scope`,
      );
    }
    const content = record.content ?? "";
    const quote = extractQuoteFromEvidence(record) ?? "";
    const verified = verifySignedWorkshopEvidence(engine, record);
    const rows = engine.db
      .prepare(
        "SELECT child_id FROM derivations WHERE parent_id = ? AND scope_id = ? AND parent_type = 'evidence' ORDER BY rowid",
      )
      .all(record.id, record.scopeId) as Array<{ child_id: string }>;
    const beliefId = rows[0]?.child_id;
    return {
      role,
      projectKey,
      scopeId: record.scopeId,
      evidenceId: record.id,
      ...(beliefId ? { beliefId } : {}),
      quote,
      quoteText: translator().quote(quote),
      content,
      contentHash: record.contentHash,
      signature: record.signature,
      verified,
      active: record.status === "active",
      quoteOccurs: content.includes(quote) && quote.length > 0,
    };
  };

  const currentCorrectionStateInternal = (): WorkshopImpactCurrentState =>
    buildCorrectionStateBundle(refs).current;

  const previewCorrectionInternal = (): WorkshopImpactPreview => {
    const bundle = buildCorrectionStateBundle(refs);
    if (!bundle.register.available) {
      throw new WorkshopShowcaseError(
        "impact.register_unavailable",
        "the decision register is unavailable",
      );
    }
    const base = buildCorrectionPreviewFromBundle(refs, bundle);
    const preview = mergeRealPreviewSurface(base, "correction", { adoptPreviewId: true });
    const issues = validateWorkshopImpactPreview(preview);
    if (issues.length > 0) {
      throw new WorkshopShowcaseError("impact.invalid_request", "invalid preview", { issues });
    }
    correctionPreview = preview;
    correctionSession = createWorkshopImpactPreviewSession(preview);
    return preview;
  };

  const cancelCorrectionInternal = (actorId: string = seed.actors.reviewer.principalId) => {
    if (!correctionSession || !correctionPreview) {
      throw new WorkshopShowcaseError("impact.invalid_request", "no correction preview is open");
    }
    let result = cancelWorkshopImpactPreview(correctionSession, actorId);
    const realCancel = engine.cancelImpactPreview(correctionPreview.previewId, actorId);
    if (!realCancel.ok && result.ok && realCancel.code) {
      result = {
        ...result,
        ok: false,
        code: realCancel.code as WorkshopShowcaseErrorCode,
        statusKey: (realCancel.statusKey ?? "status.forbidden") as WorkshopMessageKey,
      };
    }
    correctionSession = result.session;
    const tr = translator();
    return {
      previewId: correctionPreview.previewId,
      ...result,
      status: correctionSession.status,
      localizedStatus: tr.t(result.statusKey),
      ...(result.code
        ? { localizedMessage: tr.t(WORKSHOP_ERROR_META[result.code].messageKey) }
        : {}),
    };
  };

  const submitCorrectionInternal = async (submitOptions: {
    actorId?: string;
    current?: WorkshopImpactCurrentState;
    submit?: WorkshopImpactSubmitInput;
    commit?: WorkshopCorrectionCommit;
    locale?: string | null;
  } = {}): Promise<WorkshopCorrectionSubmitResult> => {
    if (!correctionSession || !correctionPreview) {
      throw new WorkshopShowcaseError("impact.invalid_request", "no correction preview is open");
    }
    const preview = correctionPreview;
    const locale = resolveLocale(submitOptions.locale ?? currentLocale);
    const tr = createWorkshopTranslator(locale);
    const actorId = submitOptions.actorId ?? preview.actorId;
    let current = submitOptions.current ?? currentCorrectionStateInternal();
    if (submitOptions.current === undefined && actorId !== current.authorization.actorId) {
      current = {
        ...current,
        authorization: {
          ...current.authorization,
          actorId,
          authorized: actorId === seed.actors.reviewer.principalId,
        },
      };
    }
    const submitInput: WorkshopImpactSubmitInput = submitOptions.submit ?? {
      previewId: preview.previewId,
      scopeId: preview.scopeId,
      actorId,
      mutationKind: preview.mutationKind,
      expectedRevision: preview.revision,
      expectedDigest: preview.digest,
    };
    const checked = submitWorkshopImpactPreview(correctionSession, current, submitInput);
    if (!checked.ok) {
      correctionSession = checked.session;
      return {
        ...checked,
        localizedStatus: tr.t(checked.statusKey),
        ...(checked.messageKey ? { localizedMessage: tr.t(checked.messageKey) } : {}),
      };
    }
    const commit = submitOptions.commit ?? options.commitCorrection ?? defaultCommitCorrection;
    let commitResult: unknown;
    try {
      commitResult = await commit({
        preview,
        current,
        submit: submitInput,
        engine,
        seed,
        clock,
        correctionAt: WORKSHOP_SHOWCASE_CORRECTION_AT,
      });
    } catch (error) {
      const code =
        error instanceof WorkshopShowcaseError
          ? error.code
          : "impact.invalid_request";
      const known = code in WORKSHOP_ERROR_META;
      const descriptor = known
        ? WORKSHOP_ERROR_META[code as WorkshopShowcaseErrorCode]
        : WORKSHOP_ERROR_META["impact.invalid_request"];
      const impactDescriptor = impactErrorDescriptor(code);
      const statusKey = impactDescriptor.statusKey as WorkshopMessageKey;
      const httpStatus = known
        ? httpStatusForWorkshopShowcaseError(code)
        : impactDescriptor.httpStatus;
      correctionSession = {
        ...checked.session,
        lastRejection: {
          code: code as WorkshopShowcaseErrorCode,
          statusKey,
          details: error instanceof WorkshopShowcaseError ? (error.details as Record<string, string> ?? {}) : {},
        },
      };
      return {
        session: correctionSession,
        ok: false,
        wrote: false,
        code: code as WorkshopShowcaseErrorCode,
        httpStatus,
        messageKey: descriptor.messageKey,
        statusKey,
        localizedStatus: tr.t(statusKey),
        localizedMessage: tr.t(descriptor.messageKey),
      };
    }
    correctionSession = { ...checked.session, commitResult };
    correctionApplied = true;
    clock.set(WORKSHOP_SHOWCASE_CORRECTION_AT);
    return {
      ...checked,
      session: correctionSession,
      commitResult,
      localizedStatus: tr.t(checked.statusKey),
    };
  };

  const firstReadInternal = async (firstOptions: {
    locale?: string | null;
    repairPaused?: boolean;
    warmCache?: boolean;
  } = {}) => {
    const locale = resolveLocale(firstOptions.locale ?? currentLocale);
    const tr = createWorkshopTranslator(locale);
    const auditsBefore = engine.writeGateway.auditEntries().length;
    const resolved = await resolveProjectInternal("trailhead", { locale });
    const snapshot = snapshotShowcaseDocs(engine, clock.now(), fixture);
    const currentRevision = snapshot.trailhead.register.available
      ? snapshot.trailhead.register.revision
      : baselineRevision;
    const snippets: WorkshopFirstReadSnippet[] = [
      {
        id: "derived:trailhead-summary",
        category: "derivation",
        scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
        text: "Trailhead may reserve the workshop for 4 hours through Friday.",
        sourceIds: [baselineGrantEvidenceId, baselineGrantBeliefId, seed.handbook.evidenceId],
        supportedByRevision: baselineRevision,
        cached: true,
      },
      {
        id: "page:trailhead-operations#reservation",
        category: "page_section",
        scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
        text: "Trailhead workshop reservation: 4 hours.",
        sourceIds: [baselineGrantBeliefId],
        supportedByRevision: baselineRevision,
        cached: true,
      },
      {
        id: WORKSHOP_SHOWCASE_INDEPENDENT_ID,
        category: "page_section",
        scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
        text: projector.quote,
        sourceIds: [projector.evidenceId, projector.beliefId],
        supportedByRevision: baselineRevision,
        independentlySupported: true,
        cached: true,
      },
      {
        id: "derived:other-project",
        category: "derivation",
        scopeId: WORKSHOP_SHOWCASE_PROJECTS.kiln.scopeId,
        text: "Kiln bench may reserve the workshop for 2 hours.",
        sourceIds: [seed.handbook.evidenceId],
        supportedByRevision: baselineRevision,
        cached: true,
      },
    ];
    const repairPaused = firstOptions.repairPaused ?? true;
    const warmCache = firstOptions.warmCache ?? true;
    const result = engine.firstReadImpact({
      scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
      currentRevision,
      correctedSourceIds: [
        baselineGrantEvidenceId,
        baselineGrantBeliefId,
        W52_BRIDGE_GRANT_A,
      ],
      resolution: resolved.resolution as unknown as Resolution,
      snippets: snippets as never,
      repairPaused,
      warmCache,
      subject: WORKSHOP_SUBJECT,
      setting: WORKSHOP_SETTING,
      asOfValid: clock.now(),
      asOfRecorded: clock.now(),
    });
    const auditsAfter = engine.writeGateway.auditEntries().length;
    const writesDuringRead = auditsAfter - auditsBefore;
    const preserved = result.preservedIndependentIds.includes(WORKSHOP_SHOWCASE_INDEPENDENT_ID);
    const visibleQuotes = result.visibleSnippets.map((snippet) => ({
      id: snippet.id,
      quote: snippet.text,
      quoteText: tr.quote(snippet.text),
    }));
    return {
      ...result,
      warmCache,
      writesDuringRead,
      writesObserved: writesDuringRead,
      localized: {
        status: tr.t(result.statusKey as WorkshopMessageKey),
        firstRead: tr.t("review.firstRead"),
        pendingRepair: tr.t("review.pendingRepair", { count: result.pendingRepair.length }),
        independentSurvives: tr.t("review.independentSurvives", {
          count: result.preservedIndependentIds.length,
        }),
        verifiedLocal: tr.t("review.localVerified", {
          count: result.visibleSnippets.length,
        }),
        conclusion: result.resolution?.conclusion
          ? tr.conclusion(result.resolution.conclusion)
          : null,
        quotes: visibleQuotes,
        preservedQuote: tr.quote(projector.quote),
        remoteErasureUnproven: tr.t("review.remoteErasureUnproven"),
      },
      projector: {
        id: WORKSHOP_SHOWCASE_INDEPENDENT_ID,
        evidenceId: projector.evidenceId,
        beliefId: projector.beliefId,
        quote: projector.quote,
        quoteText: tr.quote(projector.quote),
        value: projector.value,
        unit: projector.unit,
        preserved,
      },
      excerptIssues: resolved.excerptIssues,
    };
  };

  const setRegisterAvailableInternal = async (
    available: boolean,
    projectKey: WorkshopProjectKey = "trailhead",
  ) => {
    const project = WORKSHOP_SHOWCASE_PROJECTS[projectKey];
    if (!project) {
      throw new WorkshopShowcaseError(
        "workshop.invalid_argument",
        `unknown workshop project ${String(projectKey)}`,
      );
    }
    const result = await setWorkshopRegisterAvailable(
      engine,
      project.seedProjectId,
      available,
      seed.actors.author,
    );
    // Keep the persisted scope register witness synchronized with the signed
    // register's availability so an archived register fails closed without a
    // caller-supplied override.
    engine.updateScope(project.scopeId, {
      resolutionRegisters: [
        {
          sourceId: `register-${project.scopeId}`,
          settings: [WORKSHOP_SETTING],
          subjects: [WORKSHOP_SUBJECT],
          method: "register",
          revision: result.revision,
          authorized: result.available,
          configured: result.available,
          ...(result.available ? {} : { changedSince: true }),
        },
      ],
    });
    return {
      ...result,
      projectKey,
      projectId: project.id,
    };
  };

  const resolveWithRegisterUnavailableInternal = async (
    projectKey: WorkshopProjectKey = "trailhead",
    unavailableOptions: { restore?: boolean; locale?: string | null } = {},
  ) => {
    const off = await setRegisterAvailableInternal(false, projectKey);
    const resolved = await resolveProjectInternal(projectKey, {
      ...(unavailableOptions.locale !== undefined
        ? { locale: unavailableOptions.locale }
        : {}),
    });
    const noPersonalizedFallback =
      resolved.resolution.conclusion === undefined &&
      resolved.resolution.state === "partial" &&
      resolved.resolution.reason === "incomplete_coverage";
    let restored = false;
    if (unavailableOptions.restore !== false) {
      const on = await setRegisterAvailableInternal(true, projectKey);
      restored = on.available;
    }
    return {
      projectKey,
      projectId: WORKSHOP_SHOWCASE_PROJECTS[projectKey].id,
      availability: off,
      resolution: resolved.resolution,
      localized: resolved.localized,
      excerpts: resolved.excerpts,
      noPersonalizedFallback,
      restored,
    };
  };

  const archiveRequestInternal = async (
    archived: boolean,
    projectKey: WorkshopProjectKey = "trailhead",
  ) => {
    const project = WORKSHOP_SHOWCASE_PROJECTS[projectKey];
    if (!project) {
      throw new WorkshopShowcaseError(
        "workshop.invalid_argument",
        `unknown workshop project ${String(projectKey)}`,
      );
    }
    const seedProject =
      projectKey === "trailhead" ? seed.projects.projectA : seed.projects.projectB;
    const evidenceId = seedProject.request.evidenceId;
    const before = engine.getEvidence(evidenceId);
    if (!before) {
      throw new WorkshopShowcaseError(
        "resolution.invalid",
        `workshop request evidence ${evidenceId} is missing`,
      );
    }
    if (archived) {
      if ((before.status as string) === "active") {
        engine.archiveEvidence(
          {
            scopeId: project.scopeId,
            evidenceId,
            reason: "workshop request archived locally",
          },
          seed.actors.author,
        );
      }
    } else if ((before.status as string) === "archived") {
      await engine.unarchiveEvidence(
        { scopeId: project.scopeId, evidenceId },
        seed.actors.author,
      );
    }
    const after = engine.getEvidence(evidenceId);
    const contentBefore = before.content;
    const contentAfter = after?.content ?? null;
    return {
      projectKey,
      projectId: project.id,
      scopeId: project.scopeId,
      evidenceId,
      archived: (after?.status as string | undefined) === "archived",
      status: (after?.status as string | undefined) ?? "missing",
      contentHashPreserved: after?.contentHash === before.contentHash,
      contentPreserved: contentBefore === contentAfter,
      contentRecoverable: after !== undefined && contentAfter !== null,
      activeListed: engine.listEvidence(project.scopeId).some((row) => row.id === evidenceId),
      signedVerified: after ? verifySignedWorkshopEvidence(engine, after) : false,
    };
  };

  const runWalkthroughInternal = async (
    walkthroughOptions: {
      locale?: string | null;
      repairPaused?: boolean;
      warmCache?: boolean;
    } = {},
  ) => {
    const locale = resolveLocale(walkthroughOptions.locale ?? currentLocale);
    const tr = createWorkshopTranslator(locale);
    const events: WorkshopWalkthroughEvent[] = [];
    const emit = (id: WorkshopWalkthroughStepId, data: Record<string, unknown>): void => {
      const labelKey = `cli.step.${id}` as WorkshopMessageKey;
      events.push({
        id,
        labelKey,
        label: tr.t(labelKey),
        at: clock.now(),
        data,
      });
    };

    emit("setup.database-location", {
      dataDir: demo.paths.dataDir,
      dbPath: demo.paths.dbPath,
      markerPath: demo.paths.markerPath,
      value: tr.t("setup.databaseLocation", { path: demo.paths.dbPath }),
    });
    emit("setup.active-scope", {
      scopeId: activeScopeId,
      projectKey: activeProjectKey,
      projectId: WORKSHOP_SHOWCASE_PROJECTS[activeProjectKey].id,
      value: tr.t("setup.activeScope", { scope: activeScopeId }),
    });

    const handbookQuote = inspectQuoteInternal("handbook");
    emit("record.handbook", {
      role: "handbook",
      scopeId: seed.handbook.scopeId,
      evidenceId: seed.handbook.evidenceId,
      beliefId: seed.handbook.beliefId,
      revision: seed.handbook.revision,
      version: 1,
      quote: handbookQuote.quote,
      quoteText: handbookQuote.quoteText,
      verified: handbookQuote.verified,
    });
    emit("inspect.quote", {
      role: "handbook",
      evidenceId: handbookQuote.evidenceId,
      scopeId: handbookQuote.scopeId,
      quote: handbookQuote.quote,
      quoteText: handbookQuote.quoteText,
      verified: handbookQuote.verified,
      contentHash: handbookQuote.contentHash,
      quoteOccurs: handbookQuote.quoteOccurs,
    });
    const requestQuote = inspectQuoteInternal("request", "trailhead");
    emit("record.request", {
      role: "request",
      projectKey: "trailhead",
      scopeId: requestQuote.scopeId,
      evidenceId: requestQuote.evidenceId,
      beliefId: requestQuote.beliefId,
      quote: requestQuote.quote,
      quoteText: requestQuote.quoteText,
      verified: requestQuote.verified,
    });
    const snapshotForApproval = snapshotShowcaseDocs(engine, clock.now(), fixture);
    const reviewerId =
      snapshotForApproval.policy?.reviewerId ?? seed.actors.reviewer.principalId;
    emit("authorize.reviewer", {
      reviewerId,
      reviewerKind: seed.actors.reviewer.kind,
      authorId: seed.actors.author.principalId,
      distinctFromAuthor: reviewerId !== seed.actors.author.principalId,
      distinctFromReader: reviewerId !== seed.actors.reader.principalId,
      authorizedScopes: snapshotForApproval.policy?.scopes ?? [],
      authorityRevision: snapshotForApproval.policy?.revision ?? "",
    });
    const baselineSnapshot = snapshotShowcaseDocs(engine, clock.now(), fixture);
    const baselineGrantDoc = baselineSnapshot.trailhead.grant;
    const approvalEntry =
      baselineGrantDoc?.approval !== undefined
        ? engine
            .writeGateway.auditEntries(WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId)
            .find((entry) => entry.entryHash === baselineGrantDoc.approval!.auditHash)
        : undefined;
    emit("approve.grant", {
      projectKey: "trailhead",
      beliefId: baselineGrantDoc?.belief.id ?? seed.projects.projectA.grant?.beliefId ?? "",
      evidenceId: baselineGrantDoc?.evidence.id ?? seed.projects.projectA.grant?.evidenceId ?? "",
      approverId: baselineGrantDoc?.approval?.approverId ?? reviewerId,
      approvedAt: baselineGrantDoc?.approval?.approvedAt ?? null,
      approvalAuditHash: baselineGrantDoc?.approval?.auditHash ?? null,
      approvalEntryType: approvalEntry?.entryType ?? null,
      standing: baselineGrantDoc?.belief.standing ?? "missing",
      value: baselineGrantDoc?.statement.value ?? null,
      unit: baselineGrantDoc?.statement.unit ?? null,
    });

    const trailheadResolved = await resolveProjectInternal("trailhead", { locale });
    emit("resolve.trailhead", {
      projectKey: "trailhead",
      projectId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.id,
      scopeId: WORKSHOP_SHOWCASE_PROJECTS.trailhead.scopeId,
      resolution: trailheadResolved.resolution,
      localized: trailheadResolved.localized,
      quotePreserved: trailheadResolved.quotePreserved,
    });

    const switchedToKiln = setActiveProjectInternal("kiln");
    emit("switch.project", {
      from: "trailhead",
      to: "kiln",
      scopeId: switchedToKiln.activeScopeId,
      projectId: switchedToKiln.activeProjectId,
      epoch: switchedToKiln.epoch,
    });
    const kilnResolved = await resolveProjectInternal("kiln", { locale });
    emit("resolve.kiln", {
      projectKey: "kiln",
      projectId: WORKSHOP_SHOWCASE_PROJECTS.kiln.id,
      scopeId: WORKSHOP_SHOWCASE_PROJECTS.kiln.scopeId,
      resolution: kilnResolved.resolution,
      localized: kilnResolved.localized,
      quotePreserved: kilnResolved.quotePreserved,
    });

    setActiveProjectInternal("trailhead");
    const preview = previewCorrectionInternal();
    emit("preview.correction", {
      projectKey: "trailhead",
      scopeId: preview.scopeId,
      previewId: preview.previewId,
      readOnly: preview.readOnly,
      revision: preview.revision,
      digest: preview.digest,
      targetVersion: preview.targetVersion,
      confirmation: localizeWorkshopMutationConfirmation("correction", locale),
      effects: preview.effects,
      preserved: preview.preserved,
    });
    const submitted = await submitCorrectionInternal({ locale });
    emit("submit.correction", {
      projectKey: "trailhead",
      previewId: preview.previewId,
      ok: submitted.ok,
      wrote: submitted.wrote,
      statusKey: submitted.statusKey,
      status: submitted.session.status,
      localizedStatus: submitted.localizedStatus,
      ...(submitted.commitResult ? { commitResult: submitted.commitResult } : {}),
    });
    const firstRead = await firstReadInternal({
      locale,
      ...(walkthroughOptions.repairPaused !== undefined
        ? { repairPaused: walkthroughOptions.repairPaused }
        : {}),
      ...(walkthroughOptions.warmCache !== undefined
        ? { warmCache: walkthroughOptions.warmCache }
        : {}),
    });
    emit("verify.first-read", {
      scopeId: firstRead.scopeId,
      resolution: firstRead.resolution,
      resolutionValid: firstRead.resolutionValid,
      visibleSnippets: firstRead.visibleSnippets,
      withheldSnippets: firstRead.withheldSnippets,
      preservedIndependentIds: firstRead.preservedIndependentIds,
      pendingRepair: firstRead.pendingRepair,
      statusKey: firstRead.statusKey,
      localized: firstRead.localized,
      repairPaused: firstRead.repairPaused,
      warmCache: firstRead.warmCache,
      wrote: firstRead.wrote,
      writesDuringRead: firstRead.writesDuringRead,
    });
    emit("verify.independent", {
      preserved: firstRead.projector.preserved,
      preservedIndependentIds: firstRead.preservedIndependentIds,
      id: firstRead.projector.id,
      quote: firstRead.projector.quote,
      quoteText: firstRead.projector.quoteText,
      value: firstRead.projector.value,
      unit: firstRead.projector.unit,
      independentSurvives: firstRead.localized.independentSurvives,
      remoteErasureUnproven: firstRead.localized.remoteErasureUnproven,
    });
    const audit = engine.verifyAuditChain();
    emit("verify.audit", {
      ok: audit.ok,
      auditEntries: audit.auditEntries,
      evidenceChecked: audit.evidenceChecked,
      beliefChecked: audit.beliefChecked,
      tombstoneChecked: audit.tombstoneChecked,
      headHash: audit.headHash,
      failures: audit.failures,
    });

    const order = events.map((event) => event.id);
    const passed =
      order.length === WORKSHOP_WALKTHROUGH_ORDER.length &&
      order.every((id, index) => id === WORKSHOP_WALKTHROUGH_ORDER[index]) &&
      trailheadResolved.resolution.state === "supported" &&
      trailheadResolved.resolution.conclusion?.value === "4" &&
      kilnResolved.resolution.state === "supported" &&
      kilnResolved.resolution.conclusion?.value === "2" &&
      submitted.ok &&
      firstRead.resolution?.state === "supported" &&
      firstRead.resolution?.conclusion?.value === "3" &&
      firstRead.preservedIndependentIds.includes(WORKSHOP_SHOWCASE_INDEPENDENT_ID) &&
      firstRead.wrote === false &&
      firstRead.writesDuringRead === 0 &&
      audit.ok;

    return {
      schema: WORKSHOP_SHOWCASE_SCHEMA,
      locale,
      activeScopeId,
      activeProjectKey,
      order,
      expectedOrder: [...WORKSHOP_WALKTHROUGH_ORDER],
      passed,
      events,
      setup: setupInternal(locale),
      trailhead: trailheadResolved,
      kiln: kilnResolved,
      correction: {
        preview,
        submit: submitted,
      },
      firstRead,
      independent: firstRead.projector,
      audit,
      localized: {
        databaseLocation: tr.t("setup.databaseLocation", { path: demo.paths.dbPath }),
        activeScope: tr.t("setup.activeScope", { scope: activeScopeId }),
        trailheadConclusion: trailheadResolved.localized.conclusion,
        kilnConclusion: kilnResolved.localized.conclusion,
        correctedConclusion: firstRead.localized.conclusion,
        firstRead: firstRead.localized.firstRead,
        independentSurvives: firstRead.localized.independentSurvives,
      },
    };
  };

  const runOptionalModelInternal = async (
    runOptions: {
      model?: string;
      locale?: string | null;
      provider?: WorkshopExternalProvider;
    } = {},
  ): Promise<WorkshopOptionalModelRun> => {
    const locale = resolveLocale(runOptions.locale ?? currentLocale);
    const tr = createWorkshopTranslator(locale);
    const model = runOptions.model ?? "external:scripted-model-v1";
    if (model === "local-deterministic" || model === "local" || model === "workshop-local@1") {
      const noData = tr.t("cli.optionalModel.noData");
      const storage = tr.t("cli.optionalModel.storage", { path: demo.paths.dbPath });
      const cost = tr.t("cli.optionalModel.cost", { calls: 0, bytes: 0 });
      const undo = tr.t("cli.optionalModel.undo");
      const run: WorkshopOptionalModelRun = {
        ok: true,
        mode: "local",
        model: "workshop-local@1",
        consentStatus,
        providerCalls: 0,
        totalProviderCalls: externalProviderCalls,
        liveProviderCalls: 0,
        bytesSent: 0,
        files: [],
        dataSentSummary: noData,
        dataSentLine: tr.t("setup.dataSent", { summary: noData }),
        output: {
          model: "workshop-local@1",
          text: "Local deterministic suggestion (no provider call).",
        },
        storage,
        storageLine: tr.t("consent.storage", { storage }),
        cost,
        costLine: tr.t("setup.costs", { cost }),
        undo,
        undoLine: tr.t("setup.undo", { undo }),
        localized: {
          dataSent: tr.t("consent.dataSent", { data: noData }),
          storage: tr.t("consent.storage", { storage }),
          cost: tr.t("setup.costs", { cost }),
          undo: tr.t("setup.undo", { undo }),
          model: tr.t("consent.modelChoice", { model: "workshop-local@1" }),
          consentStatus: tr.t(`consent.status.${consentStatus}`),
          noData,
        },
      };
      modelRuns.push(run);
      return run;
    }
    if (consentStatus !== "granted") {
      throw new WorkshopShowcaseError(
        "impact.consent_required",
        `external processing requires explicit consent (status ${consentStatus})`,
      );
    }
    const files = transferFiles();
    const summary = transferSummary(files);
    const payload: WorkshopTransferPayload = {
      schema: "cortex/workshop-transfer@1",
      scenarioId: WORKSHOP_SHOWCASE_SCENARIO_ID,
      seedScenarioId: seed.scenarioId,
      model,
      locale,
      activeScopeId,
      request: { subject: WORKSHOP_SUBJECT, setting: WORKSHOP_SETTING },
      asOf: clock.now(),
      consent: { status: "granted", grantedAt: consentGrantedAt ?? null },
      files,
    };
    const provider = runOptions.provider ?? options.externalProvider ?? defaultExternalProvider;
    externalProviderCalls += 1;
    const output = await provider(payload);
    const bytesSent = Buffer.byteLength(JSON.stringify(payload), "utf8");
    lastTransferBytes = bytesSent;
    const cost = tr.t("cli.optionalModel.cost", {
      calls: externalProviderCalls,
      bytes: bytesSent,
    });
    const storage = tr.t("cli.optionalModel.storage", { path: demo.paths.dbPath });
    const undo = tr.t("cli.optionalModel.undo");
    const run: WorkshopOptionalModelRun = {
      ok: true,
      mode: "external",
      model,
      consentStatus: "granted",
      providerCalls: 1,
      totalProviderCalls: externalProviderCalls,
      liveProviderCalls: 0,
      bytesSent,
      files,
      dataSentSummary: summary,
      dataSentLine: tr.t("setup.dataSent", { summary }),
      payload,
      output,
      storage,
      storageLine: tr.t("consent.storage", { storage }),
      cost,
      costLine: tr.t("setup.costs", { cost }),
      undo,
      undoLine: tr.t("setup.undo", { undo }),
      localized: {
        dataSent: tr.t("consent.dataSent", { data: summary }),
        storage: tr.t("consent.storage", { storage }),
        cost: tr.t("setup.costs", { cost }),
        undo: tr.t("setup.undo", { undo }),
        model: tr.t("consent.modelChoice", { model }),
        consentStatus: tr.t("consent.status.granted"),
        noData: tr.t("cli.optionalModel.noData"),
      },
    };
    modelRuns.push(run);
    return run;
  };

  const showcase = {
    schema: WORKSHOP_SHOWCASE_SCHEMA,
    engine,
    demo,
    paths: demo.paths,
    seed,
    clock,
    projector,
    fixture,
    setup: (localeInput?: string | null) => setupInternal(localeInput),
    getState: () => ({
      schema: WORKSHOP_SHOWCASE_SCHEMA,
      locale: currentLocale,
      activeProjectKey,
      activeScopeId,
      activeProjectId: WORKSHOP_SHOWCASE_PROJECTS[activeProjectKey].id,
      selectedEvidenceId,
      epoch,
      clockNow: clock.now(),
      consentStatus,
      correctionApplied:
        correctionApplied || correctionSession?.status === "submitted",
      previewStatus: correctionSession?.status ?? null,
      previewId: correctionPreview?.previewId ?? null,
      providerCallsDefault: WORKSHOP_DEFAULT_PROVIDER_CALLS,
      liveProviderCalls: 0,
      externalProviderCalls,
      auditEntries: engine.writeGateway.auditEntries().length,
    }),
    getLocale: () => currentLocale,
    setLocale: (localeInput: string) => {
      currentLocale = resolveLocale(localeInput);
      return currentLocale;
    },
    switchProject: (projectKey: WorkshopProjectKey = activeProjectKey) =>
      setActiveProjectInternal(projectKey),
    selectEvidence: (evidenceId: string | null) => {
      selectedEvidenceId = evidenceId;
      return { selectedEvidenceId, epoch };
    },
    inspectQuote: (roleOrEvidenceId: string, projectKey: WorkshopProjectKey = activeProjectKey) =>
      inspectQuoteInternal(roleOrEvidenceId, projectKey),
    resolve: async (
      projectKey: WorkshopProjectKey = activeProjectKey,
      resolveOptions: {
        asOfValid?: number;
        asOfRecorded?: number;
        locale?: string | null;
        resolver?: WorkshopResolver;
      } = {},
    ) => resolveProjectInternal(projectKey, resolveOptions),
    mutations: (localeInput?: string | null) =>
      describeWorkshopMutations(localeInput ?? currentLocale, seed.actors.reviewer.principalId),
    localizeMutationConfirmation: (
      kind: WorkshopMutationKind,
      localeInput?: string | null,
    ) => localizeWorkshopMutationConfirmation(kind, localeInput ?? currentLocale),
    previewMutation: (kind: WorkshopMutationKind) =>
      mergeRealPreviewSurface(buildWorkshopMutationPreview(engine, seed, kind, fixture), kind),
    previewCorrection: () => previewCorrectionInternal(),
    currentCorrectionState: () => currentCorrectionStateInternal(),
    cancelCorrection: (actorId: string = seed.actors.reviewer.principalId) =>
      cancelCorrectionInternal(actorId),
    submitCorrection: async (submitOptions: {
      actorId?: string;
      current?: WorkshopImpactCurrentState;
      submit?: WorkshopImpactSubmitInput;
      commit?: WorkshopCorrectionCommit;
      locale?: string | null;
    } = {}) => submitCorrectionInternal(submitOptions),
    firstRead: async (firstOptions: {
      locale?: string | null;
      repairPaused?: boolean;
      warmCache?: boolean;
    } = {}) => firstReadInternal(firstOptions),
    setRegisterAvailable: async (
      available: boolean,
      projectKey: WorkshopProjectKey = "trailhead",
    ) => setRegisterAvailableInternal(available, projectKey),
    resolveWithRegisterUnavailable: async (
      projectKey: WorkshopProjectKey = "trailhead",
      unavailableOptions: { restore?: boolean; locale?: string | null } = {},
    ) => resolveWithRegisterUnavailableInternal(projectKey, unavailableOptions),
    archiveRequest: async (
      archived: boolean,
      projectKey: WorkshopProjectKey = "trailhead",
    ) => archiveRequestInternal(archived, projectKey),
    runWalkthrough: async (walkthroughOptions: {
      locale?: string | null;
      repairPaused?: boolean;
      warmCache?: boolean;
    } = {}) => runWalkthroughInternal(walkthroughOptions),
    getConsentView: (localeInput?: string | null) => getConsentViewInternal(localeInput),
    getModelOffers: (localeInput?: string | null) => getModelOffersInternal(localeInput),
    grantConsent: () => {
      consentStatus = "granted";
      consentGrantedAt = clock.now();
      return getConsentViewInternal();
    },
    declineConsent: () => {
      consentStatus = "declined";
      consentGrantedAt = undefined;
      return getConsentViewInternal();
    },
    withdrawConsent: () => {
      consentStatus = "withdrawn";
      consentGrantedAt = undefined;
      return getConsentViewInternal();
    },
    runOptionalModel: async (runOptions: {
      model?: string;
      locale?: string | null;
      provider?: WorkshopExternalProvider;
    } = {}) => runOptionalModelInternal(runOptions),
    getModelRuns: () => [...modelRuns],
    cleanup: async () => {
      const result = await demo.cleanup();
      return result;
    },
  };
  return showcase;
}

export type WorkshopShowcase = Awaited<ReturnType<typeof createWorkshopShowcase>>;


// ---------------------------------------------------------------------------
// Standalone CLI command handler (a19 owns shared registration)
// ---------------------------------------------------------------------------

export interface WorkshopShowcaseCliIO {
  env?: Record<string, string | undefined>;
  stdout?: (chunk: string) => void;
  stderr?: (chunk: string) => void;
  resolver?: WorkshopResolver;
  commitCorrection?: WorkshopCorrectionCommit;
  externalProvider?: WorkshopExternalProvider;
  clock?: WorkshopClock;
  actors?: WorkshopActors;
}

export interface WorkshopShowcaseCliResult {
  exitCode: number;
  data: Record<string, unknown>;
  text: string;
}

interface ParsedShowcaseArgv {
  dir?: string;
  locale?: string;
  json: boolean;
  cleanup: boolean;
  help: boolean;
  registerUnavailable: boolean;
  consent?: "grant" | "decline" | "withdraw";
  model?: string;
}

const SHOWCASE_HELP = `cortex showcase --workshop [options]

Disposable workshop scenario (isolated owned directory, zero provider calls by default):
  --dir <path>             Owned disposable directory (default: fresh TMPDIR directory)
  --locale en|de           Display language only (default: en)
  --lang en|de             Alias for --locale
  --consent grant|decline|withdraw  Optional external model consent
  --model <id>             Run optional model (external requires granted consent)
  --register-unavailable   Demonstrate refusal when the decision register is archived
  --cleanup                Remove only the owned workshop directory after the run
  --json                   Machine-readable JSON output
  --help                   Show this help
`;

function expandHomeForEnv(value: string, env: Record<string, string | undefined>): string {
  const trimmed = value.trim();
  if (trimmed === "~") return env.HOME ?? trimmed;
  if (trimmed.startsWith("~/")) return `${env.HOME ?? ""}${trimmed.slice(1)}`;
  return trimmed;
}

function parseShowcaseArgv(argv: string[]): ParsedShowcaseArgv {
  const args = [...argv];
  if (args[0] === "showcase" || args[0] === "workshop") args.shift();
  const parsed: ParsedShowcaseArgv = {
    json: false,
    cleanup: false,
    help: false,
    registerUnavailable: false,
  };
  const boolFlags = new Set(["json", "cleanup", "help", "keep", "workshop", "register-unavailable"]);
  const valueFlags = new Set(["dir", "data-dir", "locale", "language", "lang", "consent", "model"]);
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index] as string;
    if (!token.startsWith("--")) {
      if (token === "workshop" || token === "workshop-showcase") continue;
      throw new WorkshopShowcaseError(
        "workshop.invalid_argument",
        `unexpected positional argument ${token}`,
      );
    }
    const body = token.slice(2);
    const eq = body.indexOf("=");
    const rawName = eq >= 0 ? body.slice(0, eq) : body;
    const inlineValue = eq >= 0 ? body.slice(eq + 1) : undefined;
    const name = rawName.replace(/([a-z0-9])([A-Z])/gu, "$1-$2").toLowerCase();
    if (boolFlags.has(name)) {
      if (name === "json") parsed.json = true;
      else if (name === "cleanup") parsed.cleanup = true;
      else if (name === "help") parsed.help = true;
      else if (name === "register-unavailable") parsed.registerUnavailable = true;
      continue;
    }
    if (!valueFlags.has(name)) {
      throw new WorkshopShowcaseError("workshop.invalid_argument", `unknown option --${name}`);
    }
    const value = inlineValue ?? args[index + 1];
    if (value === undefined || (inlineValue === undefined && value.startsWith("--"))) {
      throw new WorkshopShowcaseError(
        "workshop.invalid_argument",
        `option --${name} requires a value`,
      );
    }
    if (inlineValue === undefined) index += 1;
    if (name === "dir" || name === "data-dir") parsed.dir = value;
    else if (name === "locale" || name === "language" || name === "lang") parsed.locale = value;
    else if (name === "consent") {
      if (value !== "grant" && value !== "decline" && value !== "withdraw") {
        throw new WorkshopShowcaseError(
          "workshop.invalid_argument",
          `unknown consent mode ${value}`,
        );
      }
      parsed.consent = value;
    } else if (name === "model") parsed.model = value;
  }
  return parsed;
}

function localizedWalkthroughText(
  walkthrough: Awaited<ReturnType<WorkshopShowcase["runWalkthrough"]>>,
  tr: WorkshopTranslator,
  extras: {
    consent?: WorkshopConsentView;
    modelRun?: WorkshopOptionalModelRun;
    unavailable?: Awaited<ReturnType<WorkshopShowcase["resolveWithRegisterUnavailable"]>>;
    cleanup?: { removed: boolean; alreadyAbsent: boolean; dataDir: string };
    cleanupResult?: { removed: boolean; alreadyAbsent: boolean; dataDir: string };
  } = {},
): string {
  const lines: string[] = [];
  lines.push(`cortex showcase (${tr.t("cli.scenario.title")})`);
  lines.push(...walkthrough.setup.localized.lines);
  lines.push("", `${tr.t("review.title")}:`);
  walkthrough.events.forEach((event, index) => {
    lines.push(`  ${index + 1}. ${event.label}`);
  });
  lines.push("");
  lines.push(
    `${tr.t("cli.project.trailhead")}: ${walkthrough.localized.trailheadConclusion ?? tr.t("answer.noConclusion")}`,
  );
  lines.push(
    `${tr.t("cli.project.kiln")}: ${walkthrough.localized.kilnConclusion ?? tr.t("answer.noConclusion")}`,
  );
  lines.push(
    `${tr.t("cli.project.trailhead")} (${tr.t("review.firstRead")}): ${
      walkthrough.localized.correctedConclusion ?? tr.t("answer.noConclusion")
    }`,
  );
  lines.push(walkthrough.localized.independentSurvives);
  lines.push(
    `${tr.t("review.remoteErasureUnproven")}`,
  );
  if (extras.unavailable) {
    lines.push(
      `${tr.t("cli.project.trailhead")} (${tr.t("error.impact_register_unavailable")}): ${
        extras.unavailable.localized.stateLabel
      } / ${extras.unavailable.localized.reasonLabel} — ${
        tr.t("answer.noConclusion")
      }`,
    );
  }
  if (extras.consent) {
    lines.push("", `${tr.t("consent.title")}: ${extras.consent.statusText}`);
    lines.push(`  ${extras.consent.dataSentLine}`);
    lines.push(`  ${extras.consent.storageLine}`);
    lines.push(`  ${extras.consent.costLine}`);
    lines.push(`  ${extras.consent.undoLine}`);
  }
  if (extras.modelRun) {
    lines.push("", `${tr.t("consent.modelChoice", { model: extras.modelRun.model })}`);
    lines.push(`  ${extras.modelRun.localized.dataSent}`);
    lines.push(`  ${extras.modelRun.localized.storage}`);
    lines.push(`  ${extras.modelRun.localized.cost}`);
    lines.push(`  ${extras.modelRun.localized.undo}`);
  }
  const cleanup = extras.cleanup ?? extras.cleanupResult;
  if (cleanup) {
    lines.push(
      "",
      `Cleanup: ${cleanup.removed ? "removed" : cleanup.alreadyAbsent ? "already absent" : "kept"} ${cleanup.dataDir}`,
    );
  }
  return lines.join("\n");
}

/**
 * Execute the standalone workshop showcase command. a19 can call this from the
 * shared `showcase` registration without touching this module's boundary.
 */
export async function runWorkshopShowcaseCommand(
  argv: string[],
  io: WorkshopShowcaseCliIO = {},
): Promise<WorkshopShowcaseCliResult> {
  const env = io.env ?? {};
  let parsed: ParsedShowcaseArgv;
  try {
    parsed = parseShowcaseArgv(argv);
  } catch (error) {
    const code =
      error instanceof WorkshopShowcaseError ? error.code : "workshop.invalid_argument";
    const message = error instanceof Error ? error.message : String(error);
    const json = argv.includes("--json");
    const data = {
      success: false,
      command: "showcase",
      mode: "workshop",
      error: { code, message },
    };
    const text = `cortex showcase: ${code}: ${message}`;
    if (json) io.stdout?.(`${JSON.stringify(data)}\n`);
    else io.stderr?.(`${text}\n`);
    return { exitCode: 1, data, text };
  }
  const locale = resolveLocale(parsed.locale ?? "en");
  if (parsed.help) {
    const text = SHOWCASE_HELP.trimEnd();
    if (parsed.json) io.stdout?.(`${JSON.stringify({ success: true, help: text })}\n`);
    else io.stdout?.(`${text}\n`);
    return { exitCode: 0, data: { success: true, help: text }, text };
  }
  let showcase: WorkshopShowcase | undefined;
  try {
    const explicitDir = parsed.dir;
    const dir = explicitDir ? expandHomeForEnv(explicitDir, env) : undefined;
    const parentDir =
      dir === undefined && env.TMPDIR && env.TMPDIR.trim().length > 0
        ? resolvePath(env.TMPDIR)
        : undefined;
    showcase = await createWorkshopShowcase({
      ...(dir !== undefined ? { dir } : {}),
      ...(parentDir !== undefined ? { parentDir } : {}),
      locale: parsed.locale ?? "en",
      env,
      ...(io.clock !== undefined ? { clock: io.clock } : {}),
      ...(io.actors !== undefined ? { actors: io.actors } : {}),
      ...(io.resolver !== undefined ? { resolver: io.resolver } : {}),
      ...(io.commitCorrection !== undefined
        ? { commitCorrection: io.commitCorrection }
        : {}),
      ...(io.externalProvider !== undefined
        ? { externalProvider: io.externalProvider }
        : {}),
    });
    if (parsed.consent === "grant") showcase.grantConsent();
    else if (parsed.consent === "decline") showcase.declineConsent();
    else if (parsed.consent === "withdraw") showcase.withdrawConsent();
    const walkthrough = await showcase.runWalkthrough({ locale });
    const unavailable = parsed.registerUnavailable
      ? await showcase.resolveWithRegisterUnavailable("trailhead", { restore: true, locale })
      : undefined;
    const consent = showcase.getConsentView(locale);
    const modelRun = parsed.model
      ? await showcase.runOptionalModel({ model: parsed.model, locale })
      : undefined;
    let cleanupResult:
      | { dataDir: string; markerPath: string; removed: boolean; alreadyAbsent: boolean }
      | undefined;
    if (parsed.cleanup) cleanupResult = await showcase.cleanup();
    const data: Record<string, unknown> = {
      success: true,
      command: "showcase",
      mode: "workshop",
      schema: WORKSHOP_SHOWCASE_SCHEMA,
      locale,
      scenario: walkthrough.setup.scenario,
      setup: walkthrough.setup,
      walkthrough,
      consent,
      ...(modelRun ? { modelRun } : {}),
      ...(unavailable ? { registerUnavailable: unavailable } : {}),
      ...(cleanupResult ? { cleanup: cleanupResult } : {}),
      providerCallsDefault: walkthrough.setup.defaultProviderCalls,
      liveProviderCalls: 0,
    };
    const tr = createWorkshopTranslator(locale);
    const text = localizedWalkthroughText(walkthrough, tr, {
      consent,
      ...(modelRun ? { modelRun } : {}),
      ...(unavailable ? { unavailable } : {}),
      ...(cleanupResult ? { cleanup: cleanupResult } : {}),
    });
    if (parsed.json) io.stdout?.(`${JSON.stringify(data)}\n`);
    else io.stdout?.(`${text}\n`);
    return { exitCode: 0, data, text };
  } catch (error) {
    const tr = createWorkshopTranslator(locale);
    const rawCode =
      error instanceof WorkshopShowcaseError
        ? error.code
        : typeof (error as { code?: unknown })?.code === "string"
          ? ((error as { code: string }).code.split(":")[0] ?? "workshop.invalid_argument")
          : "workshop.invalid_argument";
    const known = rawCode in WORKSHOP_ERROR_META;
    const described = known
      ? describeWorkshopShowcaseError(rawCode as WorkshopShowcaseErrorCode, locale)
      : {
          code: rawCode,
          httpStatus: 422,
          messageKey: "error.impact_invalid_request",
          message: tr.t("error.impact_invalid_request"),
        };
    const details =
      error instanceof WorkshopShowcaseError && error.details ? error.details : undefined;
    const data = {
      success: false,
      command: "showcase",
      mode: "workshop",
      locale,
      error: {
        code: described.code,
        httpStatus: described.httpStatus,
        messageKey: described.messageKey,
        message: described.message,
        ...(details ? { details } : {}),
      },
    };
    if (showcase && parsed.cleanup) {
      await showcase.cleanup().catch(() => undefined);
    }
    if (parsed.json) io.stdout?.(`${JSON.stringify(data)}\n`);
    else io.stderr?.(`cortex showcase: ${described.code}: ${described.message}\n`);
    return { exitCode: 1, data, text: `${described.code}: ${described.message}` };
  }
}
