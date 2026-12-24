/**
 * Wave 53 workshop contract (a15 → freeze53).
 *
 * Pure, dependency-light frozen fixtures and validators shared by the W53
 * downstream branches (`a16` impact projection, `a17` Inspector UI, `a18`
 * showcase handler, `a19` browser integration):
 *
 *  - demo actors, two projects, versioned handbook, complete register and
 *    independent supported material that must survive a neighboring correction;
 *  - literal §4.3 `cortex/resolution@1` structural types and state constraints;
 *  - mutation inputs for correction, expiry, archiving, revocation and forget;
 *  - read-only impact preview, stale-submit rejection, cancel-without-write;
 *  - first-read projection while background repair is paused (warm caches);
 *  - boot request/size/latency budgets and the unchanged idle-boot allowlist;
 *  - complete English/German display catalog (display only; quotes/units intact);
 *  - required Inspector DOM ids, table columns and basic accessibility markers;
 *  - typed errors, request limits and walkthrough event order.
 *
 * No database, network, provider or wall-clock access occurs in this module.
 * It is a test-only fixture oracle under `packages/cli/test/` (no product
 * wiring, no duplicate resolution or locale logic on the product path).
 */

import { createHash } from "node:crypto";

import {
  WORKSHOP_LOCALES,
  WORKSHOP_LOCALE_KEYS,
  WORKSHOP_STRINGS,
  assertLiteralQuoteAndUnit,
  translateWorkshop,
  validateWorkshopLocaleCatalog,
  type LocaleCatalogProblem,
  type WorkshopLocale,
  type WorkshopLocaleKey,
} from "./workshop-contract-strings.ts";

export * from "./workshop-contract-strings.ts";

export const WORKSHOP_CONTRACT_SCHEMA = "cortex/workshop-contract@1" as const;
export const WORKSHOP_RESOLUTION_SCHEMA = "cortex/resolution@1" as const;
export const WORKSHOP_IMPACT_PREVIEW_SCHEMA = "cortex/impact-preview@1" as const;

// ---------------------------------------------------------------------------
// Pure deterministic digest and UTC clock
// ---------------------------------------------------------------------------

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

/** SHA-256 over sorted-key JSON; stable across processes and runtimes. */
export function workshopDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Frozen UTC instants (milliseconds), week of Monday 2026-01-05. */
export const WORKSHOP_CLOCK = {
  handbook: 1_767_225_600_000, // 2026-01-01T00:00:00Z
  request: 1_767_603_600_000, // 2026-01-05T09:00:00Z
  grant: 1_767_607_200_000, // 2026-01-05T10:00:00Z
  baseline: 1_767_607_800_000, // 2026-01-05T10:10:00Z
  correction: 1_767_970_800_000, // 2026-01-09T15:00:00Z
  afterCorrection: 1_767_974_400_000, // 2026-01-09T16:00:00Z
  windowEnd: 1_768_003_200_000, // 2026-01-10T00:00:00Z (half-open)
  nextWeek: 1_768_208_400_000, // 2026-01-12T09:00:00Z
} as const;

// ---------------------------------------------------------------------------
// Frozen demo scenario: actors, scopes, projects, versioned handbook
// ---------------------------------------------------------------------------

export const WORKSHOP_ACTORS = {
  author: {
    principalId: "agent:workshop-author",
    kind: "agent",
    role: "author",
    scopes: [
      "scope:workshop:handbook",
      "scope:workshop:trailhead",
      "scope:workshop:kiln",
    ],
  },
  reviewer: {
    principalId: "curator:workshop-lead",
    kind: "curator",
    role: "reviewer",
    scopes: [
      "scope:workshop:handbook",
      "scope:workshop:trailhead",
      "scope:workshop:kiln",
    ],
  },
  reader: {
    principalId: "human:workshop-reader",
    kind: "human",
    role: "reader",
    scopes: [
      "scope:workshop:handbook",
      "scope:workshop:trailhead",
      "scope:workshop:kiln",
    ],
  },
} as const;

export const WORKSHOP_SCOPES = {
  handbook: "scope:workshop:handbook",
  trailhead: "scope:workshop:trailhead",
  kiln: "scope:workshop:kiln",
} as const;

export const WORKSHOP_PROJECTS = [
  {
    id: "project:trailhead",
    name: "Trailhead shelter",
    scopeId: WORKSHOP_SCOPES.trailhead,
    registerRevision: "workshop-register:trailhead@1",
  },
  {
    id: "project:kiln",
    name: "Kiln bench",
    scopeId: WORKSHOP_SCOPES.kiln,
    registerRevision: "workshop-register:kiln@1",
  },
] as const;

export const WORKSHOP_SUBJECT = "workshop:main-hall" as const;
export const WORKSHOP_SETTING = "reservation-duration" as const;
export const WORKSHOP_UNIT = "hours" as const;
export const WORKSHOP_INDEPENDENT_SUBJECT = "equipment:projector" as const;
export const WORKSHOP_INDEPENDENT_SETTING = "loan-window" as const;

export const WORKSHOP_HANDBOOK = {
  id: "workshop-handbook",
  version: "v1",
  policyRevision: "workshop-handbook@1",
  scopeId: WORKSHOP_SCOPES.handbook,
  documentId: "ev:handbook-v1",
  ref: "handbook:v1#reservation-duration",
} as const;

export type WorkshopRole = "default" | "request" | "grant" | "deny" | "revoke" | "context";

export interface WorkshopDocument {
  id: string;
  scopeId: string;
  evidenceId: string;
  role: WorkshopRole;
  subject: string;
  setting: string;
  ref: string;
  quote: string;
  contentHash: string;
  validAt: number;
  recordedAt: number;
  invalidAt?: number;
  value?: string;
  unit?: string;
  target?: string;
  approvedAt?: number;
  approver?: string;
  supersedes?: string;
}

export interface WorkshopApproval {
  scopeId: string;
  approverId: string;
  approverKind: "human" | "curator";
  payloadHash: string;
  auditHash: string;
  approvedAt: number;
}

function makeDocument(
  input: Omit<WorkshopDocument, "contentHash">,
): WorkshopDocument {
  return { ...input, contentHash: workshopDigest(input.quote) };
}

export const WORKSHOP_QUOTES = {
  handbook:
    "A project may reserve the Main Hall workshop for up to 2 hours.",
  request: "The Trailhead project requests 6 hours for the Main Hall workshop.",
  grant:
    "The Main Hall workshop is approved for the Trailhead project for up to 4 hours through Friday.",
  correction:
    "The Main Hall workshop allowance for the Trailhead project is corrected to 3 hours from Friday 15:00 UTC.",
  revocation:
    "The Main Hall workshop exception for the Trailhead project is revoked from Friday 15:00 UTC.",
  independentDefault: "A project may borrow the projector for up to 24 hours.",
  conflictFour:
    "The Main Hall workshop is approved for the Trailhead project for up to 4 hours through Friday.",
  conflictFive:
    "The Main Hall workshop is approved for the Trailhead project for up to 5 hours through Friday.",
} as const;

export const WORKSHOP_DOCUMENTS: readonly WorkshopDocument[] = [
  makeDocument({
    id: "doc:handbook-workshop",
    scopeId: WORKSHOP_SCOPES.handbook,
    evidenceId: "ev:handbook-v1",
    role: "default",
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    ref: WORKSHOP_HANDBOOK.ref,
    quote: WORKSHOP_QUOTES.handbook,
    validAt: WORKSHOP_CLOCK.handbook,
    recordedAt: WORKSHOP_CLOCK.handbook,
    value: "2",
    unit: WORKSHOP_UNIT,
  }),
  makeDocument({
    id: "doc:handbook-projector",
    scopeId: WORKSHOP_SCOPES.handbook,
    evidenceId: "ev:handbook-projector-v1",
    role: "default",
    subject: WORKSHOP_INDEPENDENT_SUBJECT,
    setting: WORKSHOP_INDEPENDENT_SETTING,
    ref: "handbook:v1#projector-loan",
    quote: WORKSHOP_QUOTES.independentDefault,
    validAt: WORKSHOP_CLOCK.handbook,
    recordedAt: WORKSHOP_CLOCK.handbook,
    value: "24",
    unit: WORKSHOP_UNIT,
  }),
  makeDocument({
    id: "doc:request-trailhead",
    scopeId: WORKSHOP_SCOPES.trailhead,
    evidenceId: "ev:request-trailhead",
    role: "request",
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    ref: "request:trailhead-2026-01-05",
    quote: WORKSHOP_QUOTES.request,
    validAt: WORKSHOP_CLOCK.request,
    recordedAt: WORKSHOP_CLOCK.request,
    value: "6",
    unit: WORKSHOP_UNIT,
    target: "grant:trailhead",
  }),
  makeDocument({
    id: "doc:grant-trailhead",
    scopeId: WORKSHOP_SCOPES.trailhead,
    evidenceId: "ev:grant-trailhead-4h",
    role: "grant",
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    ref: "grant:trailhead-4h",
    quote: WORKSHOP_QUOTES.grant,
    validAt: WORKSHOP_CLOCK.grant,
    recordedAt: WORKSHOP_CLOCK.grant,
    invalidAt: WORKSHOP_CLOCK.windowEnd,
    value: "4",
    unit: WORKSHOP_UNIT,
    target: "grant:trailhead",
    approvedAt: WORKSHOP_CLOCK.grant,
    approver: WORKSHOP_ACTORS.reviewer.principalId,
  }),
  makeDocument({
    id: "doc:correction-trailhead",
    scopeId: WORKSHOP_SCOPES.trailhead,
    evidenceId: "ev:grant-trailhead-3h",
    role: "grant",
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    ref: "grant:trailhead-3h",
    quote: WORKSHOP_QUOTES.correction,
    validAt: WORKSHOP_CLOCK.correction,
    recordedAt: WORKSHOP_CLOCK.correction,
    invalidAt: WORKSHOP_CLOCK.windowEnd,
    value: "3",
    unit: WORKSHOP_UNIT,
    target: "grant:trailhead",
    approvedAt: WORKSHOP_CLOCK.correction,
    approver: WORKSHOP_ACTORS.reviewer.principalId,
    supersedes: "doc:grant-trailhead",
  }),
];

export const WORKSHOP_EDGE_DOCUMENTS: readonly WorkshopDocument[] = [
  makeDocument({
    id: "doc:revoke-trailhead",
    scopeId: WORKSHOP_SCOPES.trailhead,
    evidenceId: "ev:revoke-trailhead",
    role: "revoke",
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    ref: "revoke:trailhead-2026-01-09",
    quote: WORKSHOP_QUOTES.revocation,
    validAt: WORKSHOP_CLOCK.correction,
    recordedAt: WORKSHOP_CLOCK.correction,
    target: "grant:trailhead",
    approvedAt: WORKSHOP_CLOCK.correction,
    approver: WORKSHOP_ACTORS.reviewer.principalId,
  }),
  makeDocument({
    id: "doc:conflict-grant-four",
    scopeId: WORKSHOP_SCOPES.trailhead,
    evidenceId: "ev:conflict-grant-four",
    role: "grant",
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    ref: "grant:trailhead-conflict-a",
    quote: WORKSHOP_QUOTES.conflictFour,
    validAt: WORKSHOP_CLOCK.grant,
    recordedAt: WORKSHOP_CLOCK.grant,
    invalidAt: WORKSHOP_CLOCK.windowEnd,
    value: "4",
    unit: WORKSHOP_UNIT,
    target: "grant:trailhead",
    approvedAt: WORKSHOP_CLOCK.grant,
    approver: WORKSHOP_ACTORS.reviewer.principalId,
  }),
  makeDocument({
    id: "doc:conflict-grant-five",
    scopeId: WORKSHOP_SCOPES.trailhead,
    evidenceId: "ev:conflict-grant-five",
    role: "grant",
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    ref: "grant:trailhead-conflict-b",
    quote: WORKSHOP_QUOTES.conflictFive,
    validAt: WORKSHOP_CLOCK.grant,
    recordedAt: WORKSHOP_CLOCK.grant,
    invalidAt: WORKSHOP_CLOCK.windowEnd,
    value: "5",
    unit: WORKSHOP_UNIT,
    target: "grant:trailhead",
    approvedAt: WORKSHOP_CLOCK.grant,
    approver: WORKSHOP_ACTORS.reviewer.principalId,
  }),
];

export const WORKSHOP_APPROVAL: WorkshopApproval = {
  scopeId: WORKSHOP_SCOPES.trailhead,
  approverId: WORKSHOP_ACTORS.reviewer.principalId,
  approverKind: "curator",
  payloadHash: workshopDigest({
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    value: "4",
    unit: WORKSHOP_UNIT,
    target: "grant:trailhead",
  }),
  auditHash: workshopDigest({ audit: "belief.approve", target: "grant:trailhead", seq: 4 }),
  approvedAt: WORKSHOP_CLOCK.grant,
};

export const WORKSHOP_SCENARIO = {
  id: "workshop-2026-01-05",
  title: "Main Hall workshop allowance",
  subject: WORKSHOP_SUBJECT,
  setting: WORKSHOP_SETTING,
  unit: WORKSHOP_UNIT,
  handbook: WORKSHOP_HANDBOOK,
  actors: WORKSHOP_ACTORS,
  scopes: WORKSHOP_SCOPES,
  projects: WORKSHOP_PROJECTS,
  clock: WORKSHOP_CLOCK,
  documents: WORKSHOP_DOCUMENTS,
  edgeDocuments: WORKSHOP_EDGE_DOCUMENTS,
  approval: WORKSHOP_APPROVAL,
  independent: {
    subject: WORKSHOP_INDEPENDENT_SUBJECT,
    setting: WORKSHOP_INDEPENDENT_SETTING,
    documentId: "doc:handbook-projector",
    value: "24",
    unit: WORKSHOP_UNIT,
    quote: WORKSHOP_QUOTES.independentDefault,
  },
  defaultProviderCalls: 0,
  requiresExplicitConsentForExternalProcessing: true,
  isolatedOwnedDirectory: true,
} as const;

// ---------------------------------------------------------------------------
// Mutation kinds, labels, typed errors and request limits
// ---------------------------------------------------------------------------

export type WorkshopMutationKind =
  | "correction"
  | "expiry"
  | "archiving"
  | "revocation"
  | "forget";

export const WORKSHOP_MUTATION_KINDS: readonly WorkshopMutationKind[] = [
  "correction",
  "expiry",
  "archiving",
  "revocation",
  "forget",
];

export const WORKSHOP_MUTATION_KEYS = {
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
} as const satisfies Record<
  WorkshopMutationKind,
  {
    labelKey: WorkshopLocaleKey;
    confirmKey: WorkshopLocaleKey;
    descriptionKey: WorkshopLocaleKey;
  }
>;

export type WorkshopErrorCode =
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
  | "workshop.missing_param";

export interface WorkshopErrorDescriptor {
  code: WorkshopErrorCode;
  httpStatus: number;
  messageKey: WorkshopLocaleKey;
}

export const WORKSHOP_ERRORS: Record<WorkshopErrorCode, WorkshopErrorDescriptor> = {
  "impact.preview_stale": {
    code: "impact.preview_stale",
    httpStatus: 409,
    messageKey: "error.impact_preview_stale",
  },
  "impact.preview_forbidden": {
    code: "impact.preview_forbidden",
    httpStatus: 403,
    messageKey: "error.impact_preview_forbidden",
  },
  "impact.preview_scope_mismatch": {
    code: "impact.preview_scope_mismatch",
    httpStatus: 403,
    messageKey: "error.impact_preview_scope_mismatch",
  },
  "impact.preview_cancelled": {
    code: "impact.preview_cancelled",
    httpStatus: 409,
    messageKey: "error.impact_preview_cancelled",
  },
  "impact.preview_already_submitted": {
    code: "impact.preview_already_submitted",
    httpStatus: 409,
    messageKey: "error.impact_preview_already_submitted",
  },
  "impact.invalid_request": {
    code: "impact.invalid_request",
    httpStatus: 400,
    messageKey: "error.impact_invalid_request",
  },
  "impact.register_unavailable": {
    code: "impact.register_unavailable",
    httpStatus: 503,
    messageKey: "error.impact_register_unavailable",
  },
  "impact.mutation_unsupported": {
    code: "impact.mutation_unsupported",
    httpStatus: 400,
    messageKey: "error.impact_mutation_unsupported",
  },
  "impact.consent_required": {
    code: "impact.consent_required",
    httpStatus: 400,
    messageKey: "error.impact_consent_required",
  },
  "resolution.invalid": {
    code: "resolution.invalid",
    httpStatus: 400,
    messageKey: "error.resolution_invalid",
  },
  "resolution.unsupported_extension": {
    code: "resolution.unsupported_extension",
    httpStatus: 400,
    messageKey: "error.resolution_unsupported",
  },
  "approval.self": {
    code: "approval.self",
    httpStatus: 403,
    messageKey: "error.approval_self",
  },
  "approval.hash_mismatch": {
    code: "approval.hash_mismatch",
    httpStatus: 403,
    messageKey: "error.approval_hash",
  },
  "approval.late": {
    code: "approval.late",
    httpStatus: 403,
    messageKey: "error.impact_preview_forbidden",
  },
  "workshop.locale_key_missing": {
    code: "workshop.locale_key_missing",
    httpStatus: 400,
    messageKey: "error.resolution_invalid",
  },
  "workshop.missing_param": {
    code: "workshop.missing_param",
    httpStatus: 400,
    messageKey: "error.impact_invalid_request",
  },
};

export class WorkshopContractError extends Error {
  readonly code: WorkshopErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: WorkshopErrorCode, message?: string, details?: Record<string, unknown>) {
    super(message ? `${code}: ${message}` : code);
    this.name = "WorkshopContractError";
    this.code = code;
    this.details = details;
  }
}

export function httpStatusForWorkshopError(code: string): number {
  const entry = WORKSHOP_ERRORS[code as WorkshopErrorCode];
  return entry?.httpStatus ?? 422;
}

export function describeWorkshopError(
  code: WorkshopErrorCode,
  locale: WorkshopLocale = "en",
): { code: string; httpStatus: number; messageKey: string; message: string } {
  const entry = WORKSHOP_ERRORS[code];
  return {
    code: entry.code,
    httpStatus: entry.httpStatus,
    messageKey: entry.messageKey,
    message: translateWorkshop(locale, entry.messageKey),
  };
}

/** Request and pool limits frozen from §4.2 and the existing daemon. */
export const WORKSHOP_REQUEST_LIMITS = {
  relevancePoolMax: 40,
  decisionLookupMax: 32,
  decisionOverflowSentinelMax: 1,
  focusedPolicySearchMax: 1,
  referenceBatchMax: 4,
  defaultK: 8,
  maxK: 100,
  defaultMaxTokens: 2000,
  httpMaxBodyBytes: 8 * 1024 * 1024,
} as const;

// ---------------------------------------------------------------------------
// Literal §4.3 resolution interface (local structural types, UTC ms)
// ---------------------------------------------------------------------------

export type ResolutionState = "supported" | "partial" | "contested" | "unknown";
export type ResolutionReason =
  | "authorized_grant"
  | "applicable_default"
  | "missing_support"
  | "ambiguous_subject"
  | "incomplete_coverage"
  | "conflict"
  | "budget";

export interface ResolutionRequest {
  subject: string;
  setting: string;
}

export interface ResolutionLocator {
  kind: "page" | "section" | "lines" | "table_cell" | "xml_path" | "image" | "document";
  sourceUri?: string;
  contentHash?: string;
  page?: number;
  section?: string;
  startLine?: number;
  endLine?: number;
  derivedCaption?: boolean;
  [key: string]: unknown;
}

export interface SourceRef {
  scopeId: string;
  evidenceId: string;
  contentHash: string;
  quote: string;
  locator?: ResolutionLocator;
  beliefId?: string;
  approvalAuditHash?: string;
}

export interface ResolutionCoverage {
  method: "register" | "snapshot";
  revision: string;
}

export interface ResolutionConclusion {
  value: string;
  unit?: string;
  validAt?: number;
  invalidAt?: number;
}

export interface Resolution {
  schema: typeof WORKSHOP_RESOLUTION_SCHEMA;
  state: ResolutionState;
  reason: ResolutionReason;
  asOfValid: number;
  asOfRecorded: number;
  policyRevision: string;
  coverage?: ResolutionCoverage;
  basis: SourceRef[];
  alternatives: SourceRef[];
  missing: string[];
  conclusion?: ResolutionConclusion;
  instruction: false;
}

/** Finite allowlist for `resolution.missing` (spec §4.3). */
export const RESOLUTION_MISSING_ALLOWLIST = [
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

const RESOLUTION_STATES: readonly ResolutionState[] = [
  "supported",
  "partial",
  "contested",
  "unknown",
];
const RESOLUTION_REASONS: readonly ResolutionReason[] = [
  "authorized_grant",
  "applicable_default",
  "missing_support",
  "ambiguous_subject",
  "incomplete_coverage",
  "conflict",
  "budget",
];

const SHA256_HEX = /^[0-9a-f]{64}$/u;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isUtcMs(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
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

/** State-specific constraints from §4.3; returns safe issue strings. */
export function validateResolution(value: unknown): string[] {
  const issues: string[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return ["resolution: expected object"];
  }
  const r = value as Record<string, unknown>;
  if (r["schema"] !== WORKSHOP_RESOLUTION_SCHEMA) {
    issues.push(`resolution.schema: expected ${WORKSHOP_RESOLUTION_SCHEMA}`);
  }
  if (!RESOLUTION_STATES.includes(r["state"] as ResolutionState)) {
    issues.push("resolution.state: invalid enum");
  }
  if (!RESOLUTION_REASONS.includes(r["reason"] as ResolutionReason)) {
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
  const allow = new Set<string>(RESOLUTION_MISSING_ALLOWLIST);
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

  const state = r["state"] as ResolutionState | undefined;
  const reason = r["reason"] as ResolutionReason | undefined;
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
    if (!["missing_support", "incomplete_coverage", "ambiguous_subject", "budget"].includes(reason ?? "")) {
      issues.push("unknown.reason: expected a safe abstention reason");
    }
    if (hasConclusion) issues.push("unknown.conclusion: only supported may supply a value");
    if (basis.length > 0) issues.push("unknown.basis: must have no answer-bearing material");
    if (alternatives.length > 0) issues.push("unknown.alternatives: must be empty");
  }
  if (state !== "supported" && hasConclusion) {
    issues.push("resolution.conclusion: only supported may supply a resolved value");
  }
  if (state === "supported" && !basis.some((ref) => (ref as SourceRef).approvalAuditHash) && reason === "authorized_grant") {
    issues.push("supported.basis: authorized_grant requires approval attribution");
  }
  return issues;
}

export interface ReturnedExcerpt {
  scopeId: string;
  evidenceId: string;
  content: string;
}

/** The returned excerpts must contain every exact basis/alternative quote. */
export function validateReturnedExcerpts(
  resolution: Resolution,
  excerpts: readonly ReturnedExcerpt[],
): string[] {
  const issues: string[] = [];
  const refs = [...resolution.basis, ...resolution.alternatives];
  for (const ref of refs) {
    const found = excerpts.some(
      (excerpt) =>
        excerpt.scopeId === ref.scopeId &&
        excerpt.evidenceId === ref.evidenceId &&
        excerpt.content.includes(ref.quote),
    );
    if (!found) {
      issues.push(`quote_missing:${ref.scopeId}:${ref.evidenceId}`);
    }
  }
  return issues;
}

export type ResolutionExtensionOutcome =
  | { kind: "resolved"; resolution: Resolution }
  | { kind: "ordinary_recall" }
  | { kind: "invalid"; code: "resolution.invalid"; issues: string[] }
  | { kind: "unsupported"; code: "resolution.unsupported_extension"; status: "unsupported" };

/**
 * Interpret the additive `resolution` response field. A missing extension
 * (`requested:true`) yields a typed `unsupported` outcome, never a verified answer.
 */
export function readResolutionExtension(
  response: { resolution?: unknown } | null | undefined,
  requested: boolean,
): ResolutionExtensionOutcome {
  if (!response || response.resolution === undefined) {
    return requested
      ? {
          kind: "unsupported",
          code: "resolution.unsupported_extension",
          status: "unsupported",
        }
      : { kind: "ordinary_recall" };
  }
  const issues = validateResolution(response.resolution);
  if (issues.length > 0) return { kind: "invalid", code: "resolution.invalid", issues };
  return { kind: "resolved", resolution: response.resolution as Resolution };
}

export interface ResolutionBudgetInput {
  k?: number;
  maxTokens?: number;
  poolItems?: number;
  decisionEvents?: number;
  overflowSentinel?: boolean;
  focusedPolicySearches?: number;
  references?: number;
}

/** Validate disclosure bounds and return whether coverage remains provable. */
export function checkResolutionBudget(input: ResolutionBudgetInput): {
  issues: string[];
  coverageValid: boolean;
  k: number;
  maxTokens: number;
} {
  const issues: string[] = [];
  const k = input.k ?? WORKSHOP_REQUEST_LIMITS.defaultK;
  const maxTokens = input.maxTokens ?? WORKSHOP_REQUEST_LIMITS.defaultMaxTokens;
  if (!Number.isInteger(k) || k < 1 || k > WORKSHOP_REQUEST_LIMITS.maxK) {
    issues.push("budget.k: expected integer 1..100");
  }
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    issues.push("budget.maxTokens: expected positive integer");
  }
  if (
    input.poolItems !== undefined &&
    (!Number.isInteger(input.poolItems) ||
      input.poolItems < 0 ||
      input.poolItems > WORKSHOP_REQUEST_LIMITS.relevancePoolMax)
  ) {
    issues.push("budget.poolItems: exceeds 40 unique items");
  }
  let overflow = false;
  if (input.decisionEvents !== undefined) {
    if (!Number.isInteger(input.decisionEvents) || input.decisionEvents < 0) {
      issues.push("budget.decisionEvents: expected nonnegative integer");
    } else if (input.decisionEvents > WORKSHOP_REQUEST_LIMITS.decisionLookupMax) {
      issues.push("budget.decisionEvents: exceeds 32 matching events");
      overflow = true;
    }
  }
  if (input.overflowSentinel) overflow = true;
  if (
    input.focusedPolicySearches !== undefined &&
    (!Number.isInteger(input.focusedPolicySearches) ||
      input.focusedPolicySearches > WORKSHOP_REQUEST_LIMITS.focusedPolicySearchMax)
  ) {
    issues.push("budget.focusedPolicySearches: at most one focused policy search");
  }
  if (
    input.references !== undefined &&
    (!Number.isInteger(input.references) ||
      input.references > WORKSHOP_REQUEST_LIMITS.referenceBatchMax)
  ) {
    issues.push("budget.references: at most four distinct references");
  }
  return { issues, coverageValid: !overflow, k, maxTokens };
}

// ---------------------------------------------------------------------------
// Approval, resolution fixtures and expected truth table
// ---------------------------------------------------------------------------

export interface ApprovalCheckInput {
  approval: WorkshopApproval;
  producerActorId: string;
  allowedReviewerIds: readonly string[];
  expectedPayloadHash: string;
  asOfRecorded: number;
  scopeId: string;
}

/**
 * Match the approval signer, scope, payload and recorded time to the local
 * policy. Approval after the recorded clock cannot change earlier knowledge.
 */
export function validateWorkshopApproval(input: ApprovalCheckInput): string[] {
  const issues: string[] = [];
  const { approval } = input;
  if (approval.approverId === input.producerActorId) {
    issues.push("approval.self: producer cannot approve own payload");
  }
  if (!input.allowedReviewerIds.includes(approval.approverId)) {
    issues.push("approval.authority: approver lacks authority over this setting");
  }
  if (approval.approverKind !== "human" && approval.approverKind !== "curator") {
    issues.push("approval.kind: requires human or curator");
  }
  if (approval.scopeId !== input.scopeId) {
    issues.push("approval.scope: approval is bound to another scope");
  }
  if (!SHA256_HEX.test(approval.payloadHash) || approval.payloadHash !== input.expectedPayloadHash) {
    issues.push("approval.hash_mismatch: approval is not bound to this payload");
  }
  if (!SHA256_HEX.test(approval.auditHash)) {
    issues.push("approval.audit: audit hash required");
  }
  if (!isUtcMs(approval.approvedAt)) {
    issues.push("approval.approvedAt: expected UTC ms integer");
  } else if (approval.approvedAt > input.asOfRecorded) {
    issues.push("approval.late: approval recorded after the requested recorded time");
  }
  return issues;
}

function sourceRefFor(
  doc: WorkshopDocument,
  beliefId?: string,
  approvalAuditHash?: string,
): SourceRef {
  return {
    scopeId: doc.scopeId,
    evidenceId: doc.evidenceId,
    contentHash: doc.contentHash,
    quote: doc.quote,
    locator: {
      kind: "section",
      section: doc.ref,
      sourceUri: `workshop://${doc.scopeId}/${doc.evidenceId}`,
    },
    ...(beliefId ? { beliefId } : {}),
    ...(approvalAuditHash ? { approvalAuditHash } : {}),
  };
}

function docById(id: string, edge = false): WorkshopDocument {
  const doc = [...WORKSHOP_DOCUMENTS, ...(edge ? WORKSHOP_EDGE_DOCUMENTS : [])].find(
    (candidate) => candidate.id === id,
  );
  if (!doc) throw new Error(`workshop fixture missing ${id}`);
  return doc;
}

const HANDBOOK_REF = sourceRefFor(docById("doc:handbook-workshop"), "belief:handbook-default@1");
const REQUEST_REF = sourceRefFor(docById("doc:request-trailhead"), "belief:request-trailhead@1");
const GRANT_REF = sourceRefFor(
  docById("doc:grant-trailhead"),
  "belief:grant-trailhead@1",
  WORKSHOP_APPROVAL.auditHash,
);
const CORRECTION_REF = sourceRefFor(
  docById("doc:correction-trailhead"),
  "belief:grant-trailhead@2",
  workshopDigest({ audit: "belief.approve", target: "grant:trailhead", seq: 8 }),
);
const REVOKE_REF = sourceRefFor(
  docById("doc:revoke-trailhead", true),
  "belief:revoke-trailhead@1",
  workshopDigest({ audit: "belief.approve", target: "revoke:trailhead", seq: 9 }),
);
const PROJECTOR_REF = sourceRefFor(
  docById("doc:handbook-projector"),
  "belief:projector-loan@1",
);

export const WORKSHOP_RESOLUTIONS = {
  trailheadGrantBaseline: {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "supported",
    reason: "authorized_grant",
    asOfValid: WORKSHOP_CLOCK.baseline,
    asOfRecorded: WORKSHOP_CLOCK.baseline,
    policyRevision: WORKSHOP_HANDBOOK.policyRevision,
    coverage: {
      method: "register",
      revision: WORKSHOP_PROJECTS[0].registerRevision,
    },
    basis: [HANDBOOK_REF, REQUEST_REF, GRANT_REF],
    alternatives: [],
    missing: [],
    conclusion: {
      value: "4",
      unit: WORKSHOP_UNIT,
      validAt: WORKSHOP_CLOCK.grant,
      invalidAt: WORKSHOP_CLOCK.windowEnd,
    },
    instruction: false,
  } satisfies Resolution,

  kilnDefault: {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "supported",
    reason: "applicable_default",
    asOfValid: WORKSHOP_CLOCK.baseline,
    asOfRecorded: WORKSHOP_CLOCK.baseline,
    policyRevision: WORKSHOP_HANDBOOK.policyRevision,
    coverage: {
      method: "register",
      revision: WORKSHOP_PROJECTS[1].registerRevision,
    },
    basis: [HANDBOOK_REF],
    alternatives: [],
    missing: [],
    conclusion: {
      value: "2",
      unit: WORKSHOP_UNIT,
      validAt: WORKSHOP_CLOCK.handbook,
    },
    instruction: false,
  } satisfies Resolution,

  trailheadCorrected: {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "supported",
    reason: "authorized_grant",
    asOfValid: WORKSHOP_CLOCK.afterCorrection,
    asOfRecorded: WORKSHOP_CLOCK.afterCorrection,
    policyRevision: WORKSHOP_HANDBOOK.policyRevision,
    coverage: {
      method: "register",
      revision: "workshop-register:trailhead@2",
    },
    basis: [HANDBOOK_REF, REQUEST_REF, CORRECTION_REF],
    alternatives: [],
    missing: [],
    conclusion: {
      value: "3",
      unit: WORKSHOP_UNIT,
      validAt: WORKSHOP_CLOCK.correction,
      invalidAt: WORKSHOP_CLOCK.windowEnd,
    },
    instruction: false,
  } satisfies Resolution,

  trailheadAfterExpiry: {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "supported",
    reason: "applicable_default",
    asOfValid: WORKSHOP_CLOCK.windowEnd,
    asOfRecorded: WORKSHOP_CLOCK.windowEnd,
    policyRevision: WORKSHOP_HANDBOOK.policyRevision,
    coverage: {
      method: "register",
      revision: "workshop-register:trailhead@2",
    },
    basis: [HANDBOOK_REF],
    alternatives: [],
    missing: [],
    conclusion: {
      value: "2",
      unit: WORKSHOP_UNIT,
      validAt: WORKSHOP_CLOCK.handbook,
    },
    instruction: false,
  } satisfies Resolution,

  trailheadAfterRevocation: {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "supported",
    reason: "applicable_default",
    asOfValid: WORKSHOP_CLOCK.afterCorrection,
    asOfRecorded: WORKSHOP_CLOCK.afterCorrection,
    policyRevision: WORKSHOP_HANDBOOK.policyRevision,
    coverage: {
      method: "register",
      revision: "workshop-register:trailhead@3",
    },
    basis: [HANDBOOK_REF, REVOKE_REF],
    alternatives: [],
    missing: [],
    conclusion: {
      value: "2",
      unit: WORKSHOP_UNIT,
      validAt: WORKSHOP_CLOCK.handbook,
    },
    instruction: false,
  } satisfies Resolution,

  trailheadAfterForget: {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "partial",
    reason: "missing_support",
    asOfValid: WORKSHOP_CLOCK.afterCorrection,
    asOfRecorded: WORKSHOP_CLOCK.afterCorrection,
    policyRevision: WORKSHOP_HANDBOOK.policyRevision,
    basis: [HANDBOOK_REF, REQUEST_REF],
    alternatives: [],
    missing: ["approval", "value"],
    instruction: false,
  } satisfies Resolution,

  trailheadRegisterUnavailable: {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "partial",
    reason: "incomplete_coverage",
    asOfValid: WORKSHOP_CLOCK.baseline,
    asOfRecorded: WORKSHOP_CLOCK.baseline,
    policyRevision: WORKSHOP_HANDBOOK.policyRevision,
    basis: [HANDBOOK_REF, REQUEST_REF],
    alternatives: [],
    missing: ["coverage", "value"],
    instruction: false,
  } satisfies Resolution,

  trailheadContested: {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "contested",
    reason: "conflict",
    asOfValid: WORKSHOP_CLOCK.baseline,
    asOfRecorded: WORKSHOP_CLOCK.baseline,
    policyRevision: WORKSHOP_HANDBOOK.policyRevision,
    coverage: {
      method: "register",
      revision: WORKSHOP_PROJECTS[0].registerRevision,
    },
    basis: [HANDBOOK_REF],
    alternatives: [
      sourceRefFor(
        docById("doc:conflict-grant-four", true),
        "belief:grant-trailhead-conflict-a",
        WORKSHOP_APPROVAL.auditHash,
      ),
      sourceRefFor(
        docById("doc:conflict-grant-five", true),
        "belief:grant-trailhead-conflict-b",
        workshopDigest({ audit: "belief.approve", target: "grant:trailhead-conflict-b", seq: 7 }),
      ),
    ],
    missing: [],
    instruction: false,
  } satisfies Resolution,

  trailheadAmbiguous: {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "partial",
    reason: "ambiguous_subject",
    asOfValid: WORKSHOP_CLOCK.baseline,
    asOfRecorded: WORKSHOP_CLOCK.baseline,
    policyRevision: WORKSHOP_HANDBOOK.policyRevision,
    basis: [HANDBOOK_REF],
    alternatives: [],
    missing: ["subject"],
    instruction: false,
  } satisfies Resolution,

  trailheadContestedBudget: {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "partial",
    reason: "budget",
    asOfValid: WORKSHOP_CLOCK.baseline,
    asOfRecorded: WORKSHOP_CLOCK.baseline,
    policyRevision: WORKSHOP_HANDBOOK.policyRevision,
    basis: [HANDBOOK_REF],
    alternatives: [
      sourceRefFor(
        docById("doc:conflict-grant-four", true),
        "belief:grant-trailhead-conflict-a",
        WORKSHOP_APPROVAL.auditHash,
      ),
    ],
    missing: ["alternatives"],
    instruction: false,
  } satisfies Resolution,

  unknownNoMaterial: {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "unknown",
    reason: "missing_support",
    asOfValid: WORKSHOP_CLOCK.baseline,
    asOfRecorded: WORKSHOP_CLOCK.baseline,
    policyRevision: WORKSHOP_HANDBOOK.policyRevision,
    basis: [],
    alternatives: [],
    missing: ["basis", "coverage"],
    instruction: false,
  } satisfies Resolution,

  independentProjector: {
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    state: "supported",
    reason: "applicable_default",
    asOfValid: WORKSHOP_CLOCK.afterCorrection,
    asOfRecorded: WORKSHOP_CLOCK.afterCorrection,
    policyRevision: WORKSHOP_HANDBOOK.policyRevision,
    coverage: {
      method: "register",
      revision: "workshop-register:trailhead@2",
    },
    basis: [PROJECTOR_REF],
    alternatives: [],
    missing: [],
    conclusion: {
      value: "24",
      unit: WORKSHOP_UNIT,
      validAt: WORKSHOP_CLOCK.handbook,
    },
    instruction: false,
  } satisfies Resolution,
} as const;

/** Expected truth-table rows; tests and downstream nodes can replay them. */
export const WORKSHOP_EXPECTATIONS = [
  { id: "trailhead-grant-baseline", resolution: WORKSHOP_RESOLUTIONS.trailheadGrantBaseline },
  { id: "kiln-default", resolution: WORKSHOP_RESOLUTIONS.kilnDefault },
  { id: "trailhead-corrected", resolution: WORKSHOP_RESOLUTIONS.trailheadCorrected },
  { id: "trailhead-after-expiry", resolution: WORKSHOP_RESOLUTIONS.trailheadAfterExpiry },
  { id: "trailhead-after-revocation", resolution: WORKSHOP_RESOLUTIONS.trailheadAfterRevocation },
  { id: "trailhead-after-forget", resolution: WORKSHOP_RESOLUTIONS.trailheadAfterForget },
  {
    id: "trailhead-register-unavailable",
    resolution: WORKSHOP_RESOLUTIONS.trailheadRegisterUnavailable,
  },
  { id: "trailhead-contested", resolution: WORKSHOP_RESOLUTIONS.trailheadContested },
  { id: "trailhead-ambiguous", resolution: WORKSHOP_RESOLUTIONS.trailheadAmbiguous },
  { id: "trailhead-contested-budget", resolution: WORKSHOP_RESOLUTIONS.trailheadContestedBudget },
  { id: "unknown-no-material", resolution: WORKSHOP_RESOLUTIONS.unknownNoMaterial },
  { id: "independent-projector", resolution: WORKSHOP_RESOLUTIONS.independentProjector },
] as const;

export interface WorkshopMutationInput {
  id: string;
  kind: WorkshopMutationKind;
  scopeId: string;
  subject: string;
  setting: string;
  target: string;
  actorId: string;
  authorization: {
    actorId: string;
    scopeId: string;
    role: "author" | "reviewer" | "reader";
    authorized: boolean;
  };
  approvalRequired: boolean;
  approval?: WorkshopApproval;
  effectiveAt: number;
  expectedRegisterRevision: string;
  expectedDigest: string;
  value?: string;
  unit?: string;
  validAt?: number;
  invalidAt?: number;
  supersedes?: string;
  reason?: string;
  labelKey: WorkshopLocaleKey;
  confirmKey: WorkshopLocaleKey;
}

const TRAILHEAD_REVISION = WORKSHOP_PROJECTS[0].registerRevision;
const MUTATION_DIGEST = workshopDigest({
  scopeId: WORKSHOP_SCOPES.trailhead,
  subject: WORKSHOP_SUBJECT,
  setting: WORKSHOP_SETTING,
  target: "grant:trailhead",
  registerRevision: TRAILHEAD_REVISION,
});

export const WORKSHOP_MUTATIONS: Record<WorkshopMutationKind, WorkshopMutationInput> = {
  correction: {
    id: "mutation:correction-trailhead",
    kind: "correction",
    scopeId: WORKSHOP_SCOPES.trailhead,
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    target: "grant:trailhead",
    actorId: WORKSHOP_ACTORS.reviewer.principalId,
    authorization: {
      actorId: WORKSHOP_ACTORS.reviewer.principalId,
      scopeId: WORKSHOP_SCOPES.trailhead,
      role: "reviewer",
      authorized: true,
    },
    approvalRequired: true,
    approval: {
      ...WORKSHOP_APPROVAL,
      approvedAt: WORKSHOP_CLOCK.correction,
      payloadHash: workshopDigest({
        subject: WORKSHOP_SUBJECT,
        setting: WORKSHOP_SETTING,
        value: "3",
        unit: WORKSHOP_UNIT,
        target: "grant:trailhead",
      }),
      auditHash: workshopDigest({
        audit: "belief.approve",
        target: "grant:trailhead",
        seq: 8,
      }),
    },
    effectiveAt: WORKSHOP_CLOCK.correction,
    expectedRegisterRevision: TRAILHEAD_REVISION,
    expectedDigest: MUTATION_DIGEST,
    value: "3",
    unit: WORKSHOP_UNIT,
    validAt: WORKSHOP_CLOCK.correction,
    invalidAt: WORKSHOP_CLOCK.windowEnd,
    supersedes: "doc:grant-trailhead",
    reason: "authorized_correction",
    labelKey: WORKSHOP_MUTATION_KEYS.correction.labelKey,
    confirmKey: WORKSHOP_MUTATION_KEYS.correction.confirmKey,
  },
  expiry: {
    id: "mutation:expiry-trailhead",
    kind: "expiry",
    scopeId: WORKSHOP_SCOPES.trailhead,
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    target: "grant:trailhead",
    actorId: WORKSHOP_ACTORS.reviewer.principalId,
    authorization: {
      actorId: WORKSHOP_ACTORS.reviewer.principalId,
      scopeId: WORKSHOP_SCOPES.trailhead,
      role: "reviewer",
      authorized: true,
    },
    approvalRequired: false,
    effectiveAt: WORKSHOP_CLOCK.windowEnd,
    expectedRegisterRevision: "workshop-register:trailhead@2",
    expectedDigest: workshopDigest({
      scopeId: WORKSHOP_SCOPES.trailhead,
      target: "grant:trailhead",
      invalidAt: WORKSHOP_CLOCK.windowEnd,
    }),
    invalidAt: WORKSHOP_CLOCK.windowEnd,
    reason: "validity_interval_ended",
    labelKey: WORKSHOP_MUTATION_KEYS.expiry.labelKey,
    confirmKey: WORKSHOP_MUTATION_KEYS.expiry.confirmKey,
  },
  archiving: {
    id: "mutation:archive-request-trailhead",
    kind: "archiving",
    scopeId: WORKSHOP_SCOPES.trailhead,
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    target: "doc:request-trailhead",
    actorId: WORKSHOP_ACTORS.reviewer.principalId,
    authorization: {
      actorId: WORKSHOP_ACTORS.reviewer.principalId,
      scopeId: WORKSHOP_SCOPES.trailhead,
      role: "reviewer",
      authorized: true,
    },
    approvalRequired: false,
    effectiveAt: WORKSHOP_CLOCK.afterCorrection,
    expectedRegisterRevision: "workshop-register:trailhead@2",
    expectedDigest: workshopDigest({
      scopeId: WORKSHOP_SCOPES.trailhead,
      evidenceId: "ev:request-trailhead",
      action: "archive",
    }),
    reason: "reversible_local_archive",
    labelKey: WORKSHOP_MUTATION_KEYS.archiving.labelKey,
    confirmKey: WORKSHOP_MUTATION_KEYS.archiving.confirmKey,
  },
  revocation: {
    id: "mutation:revoke-trailhead",
    kind: "revocation",
    scopeId: WORKSHOP_SCOPES.trailhead,
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    target: "grant:trailhead",
    actorId: WORKSHOP_ACTORS.reviewer.principalId,
    authorization: {
      actorId: WORKSHOP_ACTORS.reviewer.principalId,
      scopeId: WORKSHOP_SCOPES.trailhead,
      role: "reviewer",
      authorized: true,
    },
    approvalRequired: true,
    approval: {
      scopeId: WORKSHOP_SCOPES.trailhead,
      approverId: WORKSHOP_ACTORS.reviewer.principalId,
      approverKind: "curator",
      payloadHash: workshopDigest({
        subject: WORKSHOP_SUBJECT,
        setting: WORKSHOP_SETTING,
        target: "grant:trailhead",
        action: "revoke",
      }),
      auditHash: workshopDigest({ audit: "belief.approve", target: "revoke:trailhead", seq: 9 }),
      approvedAt: WORKSHOP_CLOCK.correction,
    },
    effectiveAt: WORKSHOP_CLOCK.correction,
    expectedRegisterRevision: TRAILHEAD_REVISION,
    expectedDigest: workshopDigest({
      scopeId: WORKSHOP_SCOPES.trailhead,
      target: "grant:trailhead",
      action: "revoke",
    }),
    invalidAt: WORKSHOP_CLOCK.correction,
    reason: "authorized_revocation",
    labelKey: WORKSHOP_MUTATION_KEYS.revocation.labelKey,
    confirmKey: WORKSHOP_MUTATION_KEYS.revocation.confirmKey,
  },
  forget: {
    id: "mutation:forget-grant-trailhead",
    kind: "forget",
    scopeId: WORKSHOP_SCOPES.trailhead,
    subject: WORKSHOP_SUBJECT,
    setting: WORKSHOP_SETTING,
    target: "ev:grant-trailhead-4h",
    actorId: WORKSHOP_ACTORS.reviewer.principalId,
    authorization: {
      actorId: WORKSHOP_ACTORS.reviewer.principalId,
      scopeId: WORKSHOP_SCOPES.trailhead,
      role: "reviewer",
      authorized: true,
    },
    approvalRequired: true,
    approval: {
      scopeId: WORKSHOP_SCOPES.trailhead,
      approverId: WORKSHOP_ACTORS.reviewer.principalId,
      approverKind: "curator",
      payloadHash: workshopDigest({
        subject: WORKSHOP_SUBJECT,
        setting: WORKSHOP_SETTING,
        target: "ev:grant-trailhead-4h",
        action: "forget",
      }),
      auditHash: workshopDigest({ audit: "forget", target: "ev:grant-trailhead-4h", seq: 10 }),
      approvedAt: WORKSHOP_CLOCK.afterCorrection,
    },
    effectiveAt: WORKSHOP_CLOCK.afterCorrection,
    expectedRegisterRevision: "workshop-register:trailhead@2",
    expectedDigest: workshopDigest({
      scopeId: WORKSHOP_SCOPES.trailhead,
      evidenceId: "ev:grant-trailhead-4h",
      action: "forget",
    }),
    reason: "sole_approval_forgotten",
    labelKey: WORKSHOP_MUTATION_KEYS.forget.labelKey,
    confirmKey: WORKSHOP_MUTATION_KEYS.forget.confirmKey,
  },
};

// ---------------------------------------------------------------------------
// Read-only impact preview and stale-submit guard
// ---------------------------------------------------------------------------

export interface ImpactArtifact {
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

export interface ImpactSyncEffect {
  replicaId: string;
  status: "acknowledged" | "unknown_offline";
  receiptId?: string;
  tombstoneId?: string;
  seq?: number;
  appliedAt?: number;
  lastVerifiedRevision?: string;
  lastSeenAt?: number;
}

export interface ImpactEffects {
  localVerified: {
    changedIds: string[];
    deletedLocal: boolean;
    certificate?: string;
  };
  acknowledgedCopies: ImpactSyncEffect[];
  unknownOfflineCopies: ImpactSyncEffect[];
  remoteErasureClaimed: false;
  localCertificateScope: "local_store_only";
}

export interface ImpactConfirmation {
  labelKey: WorkshopLocaleKey;
  confirmKey: WorkshopLocaleKey;
  descriptionKey: WorkshopLocaleKey;
  requiresApproval: boolean;
}

export interface ImpactPreview {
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
  approval?: WorkshopApproval;
  affected: {
    derivations: ImpactArtifact[];
    pageFreshness: ImpactArtifact[];
    skillChecks: ImpactArtifact[];
    handoffs: ImpactArtifact[];
    syncCopies: ImpactArtifact[];
  };
  preserved: ImpactArtifact[];
  effects: ImpactEffects;
  warnings: string[];
  confirmation: ImpactConfirmation;
  instruction: false;
}

function artifact(
  id: string,
  kind: ImpactArtifact["kind"],
  scopeId: string,
  version: string,
  reliesOn: string[],
  extra: Partial<ImpactArtifact> = {},
): ImpactArtifact {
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

const TRAILHEAD_PREVIEW_DIGEST = workshopDigest({
  scopeId: WORKSHOP_SCOPES.trailhead,
  revision: TRAILHEAD_REVISION,
  targetVersion: "grant:trailhead@1",
  subject: WORKSHOP_SUBJECT,
  setting: WORKSHOP_SETTING,
});

const PROJECTOR_ARTIFACT = artifact(
  "section:projector-loan",
  "page_section",
  WORKSHOP_SCOPES.trailhead,
  "handbook:v1#projector-loan",
  ["ev:handbook-projector-v1", "belief:projector-loan@1"],
  { independentlySupported: true, description: "Independent projector loan section" },
);

function makeImpactPreview(
  kind: WorkshopMutationKind,
  input: {
    asOfValid: number;
    asOfRecorded: number;
    revision: string;
    targetVersion: string;
    digest: string;
    affected: ImpactPreview["affected"];
    effects: ImpactEffects;
    preserved?: ImpactArtifact[];
  },
): ImpactPreview {
  const mutation = WORKSHOP_MUTATIONS[kind];
  const keys = WORKSHOP_MUTATION_KEYS[kind];
  return {
    schema: WORKSHOP_IMPACT_PREVIEW_SCHEMA,
    previewId: `preview:${kind}:trailhead`,
    scopeId: mutation.scopeId,
    actorId: mutation.actorId,
    producerId: WORKSHOP_ACTORS.author.principalId,
    mutationKind: kind,
    mutationId: mutation.id,
    subject: mutation.subject,
    setting: mutation.setting,
    revision: input.revision,
    digest: input.digest,
    targetVersion: input.targetVersion,
    asOfValid: input.asOfValid,
    asOfRecorded: input.asOfRecorded,
    readOnly: true,
    authorization: mutation.authorization,
    ...(mutation.approval ? { approval: mutation.approval } : {}),
    affected: input.affected,
    preserved: input.preserved ?? [PROJECTOR_ARTIFACT],
    effects: input.effects,
    warnings: [],
    confirmation: {
      labelKey: keys.labelKey,
      confirmKey: keys.confirmKey,
      descriptionKey: keys.descriptionKey,
      requiresApproval: mutation.approvalRequired,
    },
    instruction: false,
  };
}

export const WORKSHOP_IMPACT_PREVIEWS: Record<WorkshopMutationKind, ImpactPreview> = {
  correction: makeImpactPreview("correction", {
    asOfValid: WORKSHOP_CLOCK.correction,
    asOfRecorded: WORKSHOP_CLOCK.correction,
    revision: TRAILHEAD_REVISION,
    targetVersion: "grant:trailhead@1",
    digest: TRAILHEAD_PREVIEW_DIGEST,
    affected: {
      derivations: [
        artifact(
          "derived:trailhead-summary",
          "derivation",
          WORKSHOP_SCOPES.trailhead,
          "v1",
          ["ev:grant-trailhead-4h", "ev:handbook-v1"],
        ),
      ],
      pageFreshness: [
        artifact(
          "page:trailhead-operations#reservation",
          "page_section",
          WORKSHOP_SCOPES.trailhead,
          "v1",
          ["belief:grant-trailhead@1"],
        ),
      ],
      skillChecks: [
        artifact(
          "skill:workshop-booking@1",
          "compiled_skill",
          WORKSHOP_SCOPES.trailhead,
          "v1",
          ["ev:grant-trailhead-4h"],
        ),
      ],
      handoffs: [
        artifact(
          "handoff:trailhead-reader",
          "handoff",
          WORKSHOP_SCOPES.trailhead,
          "v1",
          ["belief:grant-trailhead@1"],
        ),
      ],
      syncCopies: [
        artifact(
          "copy:trailhead:workshop-peer-b",
          "sync_copy",
          WORKSHOP_SCOPES.trailhead,
          "workshop-register:trailhead@1",
          ["ev:grant-trailhead-4h"],
        ),
        artifact(
          "copy:trailhead:workshop-peer-c",
          "sync_copy",
          WORKSHOP_SCOPES.trailhead,
          "workshop-register:trailhead@1",
          ["ev:grant-trailhead-4h"],
        ),
      ],
    },
    effects: {
      localVerified: {
        changedIds: ["ev:grant-trailhead-3h", "belief:grant-trailhead@2"],
        deletedLocal: false,
      },
      acknowledgedCopies: [
        {
          replicaId: "replica:workshop-peer-b",
          status: "acknowledged",
          receiptId: "receipt:workshop-peer-b:grant-v1",
          seq: 12,
          appliedAt: WORKSHOP_CLOCK.correction,
          lastVerifiedRevision: "workshop-register:trailhead@1",
        },
      ],
      unknownOfflineCopies: [
        {
          replicaId: "replica:workshop-peer-c",
          status: "unknown_offline",
          lastVerifiedRevision: "workshop-register:trailhead@1",
          lastSeenAt: WORKSHOP_CLOCK.grant,
        },
      ],
      remoteErasureClaimed: false,
      localCertificateScope: "local_store_only",
    },
  }),
  expiry: makeImpactPreview("expiry", {
    asOfValid: WORKSHOP_CLOCK.windowEnd,
    asOfRecorded: WORKSHOP_CLOCK.windowEnd,
    revision: "workshop-register:trailhead@2",
    targetVersion: "grant:trailhead@1",
    digest: workshopDigest({
      scopeId: WORKSHOP_SCOPES.trailhead,
      revision: "workshop-register:trailhead@2",
      targetVersion: "grant:trailhead@1",
      invalidAt: WORKSHOP_CLOCK.windowEnd,
    }),
    affected: {
      derivations: [
        artifact(
          "derived:trailhead-summary",
          "derivation",
          WORKSHOP_SCOPES.trailhead,
          "v2",
          ["ev:grant-trailhead-4h", "ev:handbook-v1"],
        ),
      ],
      pageFreshness: [
        artifact(
          "page:trailhead-operations#reservation",
          "page_section",
          WORKSHOP_SCOPES.trailhead,
          "v2",
          ["belief:grant-trailhead@1"],
        ),
      ],
      skillChecks: [],
      handoffs: [],
      syncCopies: [],
    },
    effects: {
      localVerified: {
        changedIds: ["belief:grant-trailhead@1"],
        deletedLocal: false,
      },
      acknowledgedCopies: [],
      unknownOfflineCopies: [
        {
          replicaId: "replica:workshop-peer-c",
          status: "unknown_offline",
          lastVerifiedRevision: "workshop-register:trailhead@2",
          lastSeenAt: WORKSHOP_CLOCK.correction,
        },
      ],
      remoteErasureClaimed: false,
      localCertificateScope: "local_store_only",
    },
  }),
  archiving: makeImpactPreview("archiving", {
    asOfValid: WORKSHOP_CLOCK.afterCorrection,
    asOfRecorded: WORKSHOP_CLOCK.afterCorrection,
    revision: "workshop-register:trailhead@2",
    targetVersion: "ev:request-trailhead@1",
    digest: workshopDigest({
      scopeId: WORKSHOP_SCOPES.trailhead,
      revision: "workshop-register:trailhead@2",
      targetVersion: "ev:request-trailhead@1",
      action: "archive",
    }),
    affected: {
      derivations: [],
      pageFreshness: [
        artifact(
          "page:trailhead-operations#request",
          "page_section",
          WORKSHOP_SCOPES.trailhead,
          "v2",
          ["ev:request-trailhead"],
        ),
      ],
      skillChecks: [],
      handoffs: [],
      syncCopies: [],
    },
    effects: {
      localVerified: {
        changedIds: ["ev:request-trailhead"],
        deletedLocal: false,
      },
      acknowledgedCopies: [],
      unknownOfflineCopies: [],
      remoteErasureClaimed: false,
      localCertificateScope: "local_store_only",
    },
  }),
  revocation: makeImpactPreview("revocation", {
    asOfValid: WORKSHOP_CLOCK.afterCorrection,
    asOfRecorded: WORKSHOP_CLOCK.afterCorrection,
    revision: TRAILHEAD_REVISION,
    targetVersion: "grant:trailhead@1",
    digest: workshopDigest({
      scopeId: WORKSHOP_SCOPES.trailhead,
      revision: TRAILHEAD_REVISION,
      targetVersion: "grant:trailhead@1",
      action: "revoke",
    }),
    affected: {
      derivations: [
        artifact(
          "derived:trailhead-summary",
          "derivation",
          WORKSHOP_SCOPES.trailhead,
          "v1",
          ["ev:grant-trailhead-4h", "ev:handbook-v1"],
        ),
      ],
      pageFreshness: [
        artifact(
          "page:trailhead-operations#reservation",
          "page_section",
          WORKSHOP_SCOPES.trailhead,
          "v1",
          ["belief:grant-trailhead@1"],
        ),
      ],
      skillChecks: [
        artifact(
          "skill:workshop-booking@1",
          "compiled_skill",
          WORKSHOP_SCOPES.trailhead,
          "v1",
          ["ev:grant-trailhead-4h"],
        ),
      ],
      handoffs: [],
      syncCopies: [],
    },
    effects: {
      localVerified: {
        changedIds: ["ev:revoke-trailhead", "belief:revoke-trailhead@1"],
        deletedLocal: false,
      },
      acknowledgedCopies: [],
      unknownOfflineCopies: [
        {
          replicaId: "replica:workshop-peer-c",
          status: "unknown_offline",
          lastVerifiedRevision: "workshop-register:trailhead@1",
          lastSeenAt: WORKSHOP_CLOCK.grant,
        },
      ],
      remoteErasureClaimed: false,
      localCertificateScope: "local_store_only",
    },
  }),
  forget: makeImpactPreview("forget", {
    asOfValid: WORKSHOP_CLOCK.afterCorrection,
    asOfRecorded: WORKSHOP_CLOCK.afterCorrection,
    revision: "workshop-register:trailhead@2",
    targetVersion: "ev:grant-trailhead-4h@1",
    digest: workshopDigest({
      scopeId: WORKSHOP_SCOPES.trailhead,
      revision: "workshop-register:trailhead@2",
      targetVersion: "ev:grant-trailhead-4h@1",
      action: "forget",
    }),
    affected: {
      derivations: [
        artifact(
          "derived:trailhead-summary",
          "derivation",
          WORKSHOP_SCOPES.trailhead,
          "v2",
          ["ev:grant-trailhead-4h"],
        ),
      ],
      pageFreshness: [
        artifact(
          "page:trailhead-operations#reservation",
          "page_section",
          WORKSHOP_SCOPES.trailhead,
          "v2",
          ["belief:grant-trailhead@1"],
        ),
      ],
      skillChecks: [
        artifact(
          "skill:workshop-booking@1",
          "compiled_skill",
          WORKSHOP_SCOPES.trailhead,
          "v1",
          ["ev:grant-trailhead-4h"],
        ),
      ],
      handoffs: [
        artifact(
          "handoff:trailhead-reader",
          "handoff",
          WORKSHOP_SCOPES.trailhead,
          "v1",
          ["belief:grant-trailhead@1"],
        ),
      ],
      syncCopies: [
        artifact(
          "copy:trailhead:workshop-peer-b",
          "sync_copy",
          WORKSHOP_SCOPES.trailhead,
          "workshop-register:trailhead@1",
          ["ev:grant-trailhead-4h"],
        ),
      ],
    },
    effects: {
      localVerified: {
        changedIds: ["ev:grant-trailhead-4h"],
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
          appliedAt: WORKSHOP_CLOCK.afterCorrection,
        },
      ],
      unknownOfflineCopies: [
        {
          replicaId: "replica:workshop-peer-c",
          status: "unknown_offline",
          lastVerifiedRevision: "workshop-register:trailhead@1",
          lastSeenAt: WORKSHOP_CLOCK.grant,
        },
      ],
      remoteErasureClaimed: false,
      localCertificateScope: "local_store_only",
    },
  }),
};

function validateImpactArtifact(value: unknown, path: string): string[] {
  const issues: string[] = [];
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return [`${path}: expected object`];
  }
  const a = value as Record<string, unknown>;
  for (const field of ["id", "scopeId", "version"]) {
    if (!isNonEmptyString(a[field])) issues.push(`${path}.${field}: required string`);
  }
  if (!isNonEmptyString(a["digest"]) || !SHA256_HEX.test(a["digest"] as string)) {
    issues.push(`${path}.digest: expected 64 lowercase hex chars`);
  }
  if (!Array.isArray(a["reliesOn"])) issues.push(`${path}.reliesOn: expected array`);
  if (a["kind"] === undefined) issues.push(`${path}.kind: required`);
  return issues;
}

/** Validate the read-only preview and its state-specific invariants. */
export function validateImpactPreview(value: unknown): string[] {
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

  const mutation = kind ? WORKSHOP_MUTATIONS[kind] : undefined;
  if (mutation) {
    if (p["scopeId"] !== mutation.scopeId) issues.push("preview.scopeId: mutation scope mismatch");
    if (p["mutationId"] !== mutation.id) issues.push("preview.mutationId: mutation mismatch");
    if (mutation.approvalRequired) {
      const approval = p["approval"];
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
        } else if (isUtcMs(p["asOfRecorded"]) && (a["approvedAt"] as number) > (p["asOfRecorded"] as number)) {
          issues.push("preview.approval: approval recorded after preview clock");
        }
      }
    } else if (p["approval"] !== undefined) {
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
        if (expectedStatus === "acknowledged") {
          if (!isNonEmptyString(c["receiptId"])) {
            issues.push(`preview.effects.${label}[${index}].receiptId: required`);
          }
          if (isNonEmptyString(c["replicaId"])) seenAcknowledged.add(c["replicaId"] as string);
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
  } else if (mutation) {
    const c = confirmation as Record<string, unknown>;
    const expectedKeys = WORKSHOP_MUTATION_KEYS[kind!];
    if (c["labelKey"] !== expectedKeys.labelKey) {
      issues.push("preview.confirmation.labelKey: mutation-specific label required");
    }
    if (c["confirmKey"] !== expectedKeys.confirmKey) {
      issues.push("preview.confirmation.confirmKey: mutation-specific confirm required");
    }
    if (c["descriptionKey"] !== expectedKeys.descriptionKey) {
      issues.push("preview.confirmation.descriptionKey: mismatch");
    }
    if (c["requiresApproval"] !== mutation.approvalRequired) {
      issues.push("preview.confirmation.requiresApproval: mismatch");
    }
  }
  return issues;
}

export interface ImpactCurrentState {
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

export interface ImpactSubmitInput {
  previewId: string;
  scopeId: string;
  actorId: string;
  mutationKind: WorkshopMutationKind;
  expectedRevision: string;
  expectedDigest: string;
}

export type ImpactSubmitCheck =
  | { ok: true; previewId: string }
  | {
      ok: false;
      code: WorkshopErrorCode;
      httpStatus: number;
      messageKey: WorkshopLocaleKey;
      statusKey: WorkshopLocaleKey;
      details: Record<string, string>;
    };

function rejectSubmit(
  code: WorkshopErrorCode,
  statusKey: WorkshopLocaleKey,
  details: Record<string, string>,
): ImpactSubmitCheck {
  const descriptor = WORKSHOP_ERRORS[code];
  return {
    ok: false,
    code,
    httpStatus: descriptor.httpStatus,
    messageKey: descriptor.messageKey,
    statusKey,
    details,
  };
}

/**
 * Pure submit guard: recheck scope, authorization, approval binding, affected
 * version, revision and digest at submit. Reject stale or unauthorized previews.
 */
export function checkImpactSubmit(
  preview: ImpactPreview,
  current: ImpactCurrentState,
  submit: ImpactSubmitInput,
): ImpactSubmitCheck {
  const previewIssues = validateImpactPreview(preview);
  if (previewIssues.length > 0) {
    return rejectSubmit("impact.invalid_request", "status.stale", {
      reason: "invalid_preview",
      issues: previewIssues.join("|"),
    });
  }
  if (submit.previewId !== preview.previewId) {
    return rejectSubmit("impact.invalid_request", "status.stale", { reason: "preview_id_mismatch" });
  }
  if (submit.scopeId !== preview.scopeId || current.scopeId !== preview.scopeId || current.authorization.scopeId !== preview.scopeId) {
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
    return rejectSubmit("impact.invalid_request", "status.stale", { reason: "mutation_mismatch" });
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
    (current.assignmentRevision !== undefined && current.assignmentRevision !== preview.revision)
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
        !preview.affected.syncCopies.every((artifact) => artifact.version !== version) &&
        version !== preview.targetVersion &&
        target === preview.mutationId,
    )
  ) {
    return rejectSubmit("impact.preview_stale", "status.stale", { reason: "affected_version_changed" });
  }
  return { ok: true, previewId: preview.previewId };
}

export type ImpactSessionStatus = "previewed" | "submitted" | "cancelled";

export interface ImpactPreviewSession {
  preview: ImpactPreview;
  status: ImpactSessionStatus;
  lastRejection?: {
    code: WorkshopErrorCode;
    statusKey: WorkshopLocaleKey;
    details: Record<string, string>;
  };
  commitResult?: unknown;
}

export function createImpactPreviewSession(preview: ImpactPreview): ImpactPreviewSession {
  const issues = validateImpactPreview(preview);
  if (issues.length > 0) {
    throw new WorkshopContractError("impact.invalid_request", "invalid preview", { issues });
  }
  return { preview, status: "previewed" };
}

export function cancelImpactPreview(
  session: ImpactPreviewSession,
  actorId: string,
  scopeId: string = session.preview.scopeId,
): {
  session: ImpactPreviewSession;
  ok: boolean;
  wrote: false;
  statusKey: WorkshopLocaleKey;
  code?: WorkshopErrorCode;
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

export function submitImpactPreview(
  session: ImpactPreviewSession,
  current: ImpactCurrentState,
  submit: ImpactSubmitInput,
  commit?: (preview: ImpactPreview, current: ImpactCurrentState, submit: ImpactSubmitInput) => unknown,
): {
  session: ImpactPreviewSession;
  ok: boolean;
  wrote: boolean;
  statusKey: WorkshopLocaleKey;
  code?: WorkshopErrorCode;
  httpStatus?: number;
  messageKey?: WorkshopLocaleKey;
  details?: Record<string, string>;
  commitResult?: unknown;
} {
  if (session.status === "cancelled") {
    return {
      session,
      ok: false,
      wrote: false,
      code: "impact.preview_cancelled",
      httpStatus: WORKSHOP_ERRORS["impact.preview_cancelled"].httpStatus,
      messageKey: WORKSHOP_ERRORS["impact.preview_cancelled"].messageKey,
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
      httpStatus: WORKSHOP_ERRORS["impact.preview_already_submitted"].httpStatus,
      messageKey: WORKSHOP_ERRORS["impact.preview_already_submitted"].messageKey,
      statusKey: "status.alreadySubmitted",
      details: { reason: "already_submitted" },
    };
  }
  const checked = checkImpactSubmit(session.preview, current, submit);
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
// First read with background repair paused (warm caches)
// ---------------------------------------------------------------------------

export interface DerivedSnippet {
  id: string;
  category: "derivation" | "page_section" | "compiled_skill" | "handoff";
  scopeId: string;
  text: string;
  sourceIds: string[];
  supportedByRevision: string;
  independentlySupported?: boolean;
  cached?: boolean;
}

export interface FirstReadInput {
  scopeId: string;
  currentRevision: string;
  correctedSourceIds: string[];
  resolution: Resolution;
  snippets: readonly DerivedSnippet[];
  repairPaused: boolean;
  warmCache?: boolean;
}

export interface WithheldSnippet {
  id: string;
  reason: "stale_pending_repair" | "scope_mismatch";
}

export interface FirstReadResult {
  scopeId: string;
  resolutionValid: boolean;
  resolution: Resolution | null;
  visibleSnippets: DerivedSnippet[];
  withheldSnippets: WithheldSnippet[];
  preservedIndependentIds: string[];
  pendingRepair: string[];
  repairPaused: boolean;
  wrote: false;
  statusKey: WorkshopLocaleKey;
}

/**
 * Pure first-read projection after a local correction. Unsupported derived
 * guidance is withheld even from warm caches while repair is paused; sections
 * supported by an independent basis remain visible. No writes occur on read.
 */
export function buildFirstReadAfterCorrection(input: FirstReadInput): FirstReadResult {
  const resolutionIssues = validateResolution(input.resolution);
  const resolutionValid = resolutionIssues.length === 0;
  const visibleSnippets: DerivedSnippet[] = [];
  const withheldSnippets: WithheldSnippet[] = [];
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
    wrote: false,
    statusKey: resolutionValid ? "review.firstRead" : "error.resolution_invalid",
  };
}

export const WORKSHOP_FIRST_READ_SNIPPETS: readonly DerivedSnippet[] = [
  {
    id: "derived:trailhead-summary",
    category: "derivation",
    scopeId: WORKSHOP_SCOPES.trailhead,
    text: "Trailhead may reserve the workshop for 4 hours through Friday.",
    sourceIds: ["ev:grant-trailhead-4h", "ev:handbook-v1"],
    supportedByRevision: "workshop-register:trailhead@1",
    cached: true,
  },
  {
    id: "page:trailhead-operations#reservation",
    category: "page_section",
    scopeId: WORKSHOP_SCOPES.trailhead,
    text: "Trailhead workshop reservation: 4 hours.",
    sourceIds: ["belief:grant-trailhead@1"],
    supportedByRevision: "workshop-register:trailhead@1",
    cached: true,
  },
  {
    id: "section:projector-loan",
    category: "page_section",
    scopeId: WORKSHOP_SCOPES.trailhead,
    text: "A project may borrow the projector for up to 24 hours.",
    sourceIds: ["ev:handbook-projector-v1", "belief:projector-loan@1"],
    supportedByRevision: "workshop-register:trailhead@1",
    independentlySupported: true,
    cached: true,
  },
  {
    id: "derived:other-project",
    category: "derivation",
    scopeId: WORKSHOP_SCOPES.kiln,
    text: "Kiln bench may reserve the workshop for 2 hours.",
    sourceIds: ["ev:handbook-v1"],
    supportedByRevision: "workshop-register:kiln@1",
    cached: true,
  },
];

// ---------------------------------------------------------------------------
// Inspector DOM ids, columns and UI contract
// ---------------------------------------------------------------------------

export const WORKSHOP_DOM_IDS = {
  relationshipTable: "relationship-table",
  impactPreview: "impact-preview",
  impactConfirm: "impact-confirm",
  impactCancel: "impact-cancel",
  impactStatus: "impact-status",
} as const;

export const WORKSHOP_TABLE_COLUMNS = [
  "subject",
  "relationship",
  "source",
  "standing",
  "dates",
  "actions",
] as const;

export type WorkshopTableColumn = (typeof WORKSHOP_TABLE_COLUMNS)[number];

export const WORKSHOP_COLUMN_LABEL_KEYS: Record<WorkshopTableColumn, WorkshopLocaleKey> = {
  subject: "review.subject",
  relationship: "review.relationship",
  source: "review.source",
  standing: "review.standing",
  dates: "review.dates",
  actions: "review.actions",
};

export const WORKSHOP_KEYBOARD_KEYS = [
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "Enter",
  "Escape",
] as const;

function openingTag(markup: string, id: string): string | null {
  const match = new RegExp(
    `<[^>]*\\bid\\s*=\\s*["']${id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}["'][^>]*>`,
    "iu",
  ).exec(markup);
  return match ? match[0] : null;
}

/** Locale-agnostic structural checks plus translated header/control labels. */
export function validateWorkshopUiMarkup(
  markup: string,
  locale: WorkshopLocale = "en",
): string[] {
  const issues: string[] = [];
  for (const [name, id] of Object.entries(WORKSHOP_DOM_IDS)) {
    const tag = openingTag(markup, id);
    if (!tag) {
      issues.push(`ui.missing_id:${id}`);
      continue;
    }
    if (name === "relationshipTable") {
      const table =
        /^<table\b/iu.test(tag) ||
        /\brole\s*=\s*["'](?:table|grid)["']/iu.test(tag);
      if (!table) issues.push("ui.relationship_table: expected table element or role=table");
    }
    if (name === "impactPreview") {
      if (!/\brole\s*=\s*["']dialog["']/iu.test(tag)) {
        issues.push("ui.impact_preview: expected role=dialog");
      }
      if (!/\b(?:aria-modal\s*=\s*["']true["'])/iu.test(tag)) {
        issues.push("ui.impact_preview: expected aria-modal=true");
      }
      if (!/\baria-label(?:ledby)?\s*=\s*["'][^"']+["']/iu.test(tag)) {
        issues.push("ui.impact_preview: expected accessible name");
      }
    }
    if (name === "impactConfirm" || name === "impactCancel") {
      if (!/^<button\b/iu.test(tag)) {
        issues.push(`ui.${name}: expected button element`);
      }
      if (!/\btype\s*=\s*["']button["']/iu.test(tag)) {
        issues.push(`ui.${name}: expected type=button`);
      }
      if (!/\baria-label\s*=\s*["'][^"']+["']/iu.test(tag)) {
        issues.push(`ui.${name}: expected aria-label`);
      }
    }
    if (name === "impactStatus") {
      if (!/\brole\s*=\s*["']status["']/iu.test(tag)) {
        issues.push("ui.impact_status: expected role=status");
      }
      if (!/\baria-live\s*=\s*["']polite["']/iu.test(tag)) {
        issues.push("ui.impact_status: expected aria-live=polite");
      }
    }
  }
  for (const column of WORKSHOP_TABLE_COLUMNS) {
    if (!new RegExp(`\\bdata-column\\s*=\\s*["']${column}["']`, "iu").test(markup)) {
      issues.push(`ui.missing_column:${column}`);
    }
    const label = translateWorkshop(locale, WORKSHOP_COLUMN_LABEL_KEYS[column]);
    if (!markup.includes(label)) {
      issues.push(`ui.missing_column_label:${locale}:${column}`);
    }
  }
  for (const key of [
    "review.confirm",
    "review.cancel",
    "a11y.colorIndependent",
    "review.remoteErasureUnproven",
  ] as const) {
    if (!markup.includes(translateWorkshop(locale, key))) {
      issues.push(`ui.missing_label:${locale}:${key}`);
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Boot budget (measured baseline + request allowlist)
// ---------------------------------------------------------------------------

export const WORKSHOP_BOOT_BUDGET = {
  // Measured on base 5d260a8f with fixed nonce: 644_867 UTF-8 bytes.
  htmlBytesBaseline: 644_867,
  // Keep the self-contained document under 768 KiB after locales + UI wiring.
  htmlBytesMax: 786_432,
  graphCoreResponseBytesMax: 61_440,
  totalBootResponseBytesMax: 131_072,
  graphCoreLatencyMsMax: 100,
  neighborhoodLatencyMsMax: 30,
  maxBootRequests: 6,
  maxGraphCoreRequests: 2,
  maxPerEndpointRequests: 2,
  graphCoreLimitDefault: 120,
  graphCoreLimitMax: 500,
  neighborhoodLimitDefault: 30,
  neighborhoodLimitMax: 100,
  firstDocumentsLimit: 30,
  conflictsLimit: 50,
  idleBootEndpoints: ["/health", "/v1/scopes", "/v1/graph/core"],
  idleBootForbiddenEndpoints: [
    "/v1/documents",
    "/v1/graph",
    "/v1/conflicts",
    "/v1/connectors",
    "/v1/sources/git",
    "/v1/sources/connectors",
    "/v1/webhooks",
    "/v1/keys",
    "/v1/enrich/status",
    "/v1/reembed/status",
    "/v1/vision/status",
  ],
  providerCallsDefault: 0,
} as const;

export interface BootRequestTrace {
  method: string;
  path: string;
  query?: Record<string, string>;
  responseBytes?: number;
  elapsedMs?: number;
}

export interface BootTrace {
  requests: BootRequestTrace[];
  htmlBytes: number;
  writes?: number;
  startedJobs?: readonly string[];
}

export interface BootBudgetViolation {
  code: string;
  detail: string;
  index?: number;
}

/** Validate the idle boot allowlist, request bounds, payloads and HTML budget. */
export function checkBootBudget(trace: BootTrace): BootBudgetViolation[] {
  const violations: BootBudgetViolation[] = [];
  if (!Number.isSafeInteger(trace.htmlBytes) || trace.htmlBytes <= 0) {
    violations.push({ code: "boot.html_missing", detail: "htmlBytes must be positive" });
  } else if (trace.htmlBytes > WORKSHOP_BOOT_BUDGET.htmlBytesMax) {
    violations.push({
      code: "boot.html_budget_exceeded",
      detail: `${trace.htmlBytes} > ${WORKSHOP_BOOT_BUDGET.htmlBytesMax}`,
    });
  }
  if (trace.writes !== undefined && trace.writes !== 0) {
    violations.push({ code: "boot.write_during_read", detail: `writes=${trace.writes}` });
  }
  if ((trace.startedJobs?.length ?? 0) > 0) {
    violations.push({
      code: "boot.job_started_without_expiry",
      detail: `startedJobs=${(trace.startedJobs ?? []).join(",")}`,
    });
  }
  if (trace.requests.length > WORKSHOP_BOOT_BUDGET.maxBootRequests) {
    violations.push({
      code: "boot.too_many_requests",
      detail: `${trace.requests.length} > ${WORKSHOP_BOOT_BUDGET.maxBootRequests}`,
    });
  }
  const counts = new Map<string, number>();
  let totalResponseBytes = 0;
  trace.requests.forEach((request, index) => {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      violations.push({
        code: "boot.method_not_read",
        detail: `${method} ${request.path}`,
        index,
      });
    }
    const allowed = (WORKSHOP_BOOT_BUDGET.idleBootEndpoints as readonly string[]).includes(
      request.path,
    );
    if (!allowed) {
      violations.push({
        code: "boot.unexpected_endpoint",
        detail: request.path,
        index,
      });
    }
    const count = (counts.get(request.path) ?? 0) + 1;
    counts.set(request.path, count);
    const maxPerEndpoint =
      request.path === "/v1/graph/core"
        ? WORKSHOP_BOOT_BUDGET.maxGraphCoreRequests
        : WORKSHOP_BOOT_BUDGET.maxPerEndpointRequests;
    if (count > maxPerEndpoint) {
      violations.push({
        code: "boot.endpoint_count_exceeded",
        detail: `${request.path} count=${count}`,
        index,
      });
    }
    if (typeof request.responseBytes === "number") {
      if (!Number.isFinite(request.responseBytes) || request.responseBytes < 0) {
        violations.push({
          code: "boot.response_bytes_invalid",
          detail: `${request.path} responseBytes=${request.responseBytes}`,
          index,
        });
      } else {
        totalResponseBytes += request.responseBytes;
        if (
          request.path === "/v1/graph/core" &&
          request.responseBytes > WORKSHOP_BOOT_BUDGET.graphCoreResponseBytesMax
        ) {
          violations.push({
            code: "boot.response_budget_exceeded",
            detail: `${request.path} ${request.responseBytes} > ${WORKSHOP_BOOT_BUDGET.graphCoreResponseBytesMax}`,
            index,
          });
        }
      }
    }
    if (request.path === "/v1/graph/core") {
      const scope = request.query?.["scope"];
      if (!scope || scope.trim().length === 0) {
        violations.push({ code: "boot.scope_missing", detail: request.path, index });
      }
      const rawLimit = request.query?.["limit"];
      const limit = rawLimit === undefined ? Number.NaN : Number(rawLimit);
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > WORKSHOP_BOOT_BUDGET.graphCoreLimitMax
      ) {
        violations.push({
          code: "boot.graph_limit_invalid",
          detail: `limit=${String(rawLimit)}`,
          index,
        });
      }
      if (
        request.elapsedMs !== undefined &&
        request.elapsedMs > WORKSHOP_BOOT_BUDGET.graphCoreLatencyMsMax
      ) {
        violations.push({
          code: "boot.latency_budget_exceeded",
          detail: `${request.path} ${request.elapsedMs}ms`,
          index,
        });
      }
    }
  });
  if (totalResponseBytes > WORKSHOP_BOOT_BUDGET.totalBootResponseBytesMax) {
    violations.push({
      code: "boot.total_response_budget_exceeded",
      detail: `${totalResponseBytes} > ${WORKSHOP_BOOT_BUDGET.totalBootResponseBytesMax}`,
    });
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Walkthrough event order and independent failures
// ---------------------------------------------------------------------------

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

/** Audit sequence written by the existing governed paths for a supersession. */
export const WORKSHOP_CORRECTION_AUDIT_ORDER = [
  "evidence.record",
  "belief.retract",
  "belief.assert",
  "belief.approve",
] as const;

export const WORKSHOP_INDEPENDENT_FAILURES = [
  {
    id: "register-unavailable",
    trigger: "decision register disabled, stale, partial sync or overflowed",
    expectedState: "partial",
    expectedReason: "incomplete_coverage",
    conclusionValue: null,
    personalizedFallback: false,
  },
  {
    id: "paused-worker-first-read",
    trigger: "background repair paused after correction with warm caches",
    expectedState: "supported",
    expectedReason: "authorized_grant",
    conclusionValue: "3",
    conclusionUnit: WORKSHOP_UNIT,
    staleGuidanceWithheld: "derived:trailhead-summary",
    preservedIndependent: "section:projector-loan",
    writesDuringRead: 0,
  },
  {
    id: "stale-submit",
    trigger: "affected revision, digest or version changes after preview",
    expectedCode: "impact.preview_stale",
    writes: 0,
  },
  {
    id: "cancelled-preview",
    trigger: "cancel before submit",
    expectedCode: "impact.preview_cancelled",
    writes: 0,
  },
  {
    id: "offline-peer",
    trigger: "peer disconnected around correction and permanent forget",
    expectedCopies: "verified local, acknowledged copies and unknown/offline copies shown separately",
    remoteErasureClaimed: false,
  },
  {
    id: "reopen-database",
    trigger: "restart with repair paused after correction",
    expected: "3 hours current; stale 4-hour guidance withheld; independent projector section present",
  },
  {
    id: "late-approval",
    trigger: "recorded clock before the grant approval",
    expectedState: "supported",
    expectedReason: "applicable_default",
    conclusionValue: "2",
  },
  {
    id: "contested-budget",
    trigger: "contested alternatives clipped by tiny output budget",
    expectedState: "partial",
    expectedReason: "budget",
    conclusionValue: null,
  },
  {
    id: "forget-sole-approval",
    trigger: "forget grant while request remains",
    expectedState: "partial",
    expectedReason: "missing_support",
    displayedContext: ["ev:handbook-v1", "ev:request-trailhead"],
  },
] as const;

export const WORKSHOP_ARTIFACT_MANIFEST = {
  schema: WORKSHOP_CONTRACT_SCHEMA,
  module: "packages/cli/test/workshop-contract.ts",
  stringsModule: "packages/cli/test/workshop-contract-strings.ts",
  localeKeys: WORKSHOP_LOCALE_KEYS,
  locales: WORKSHOP_LOCALES,
  domIds: WORKSHOP_DOM_IDS,
  tableColumns: WORKSHOP_TABLE_COLUMNS,
  mutationKinds: WORKSHOP_MUTATION_KINDS,
  shareCoordinates: {
    roles: ["default", "request", "grant", "deny", "revoke", "context"],
    schema: WORKSHOP_RESOLUTION_SCHEMA,
    utcMs: true,
  },
} as const;
