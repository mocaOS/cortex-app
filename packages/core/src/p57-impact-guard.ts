/**
 * Generic impact preview and confirmation guard.
 *
 * Ordinary impact preview/confirmation requests must carry the actual target,
 * subject, setting, value/unit where applicable and expected revision. Nothing
 * in this module supplies a domain or demonstration default for any required
 * coordinate: an omitted field fails closed with a typed error code before the
 * engine can fall back to another subject, setting, value, unit or query.
 *
 * The summary helper normalizes both the pure `p53-impact` projection and the
 * engine `impact` preview/first-read shape so a UI can show the exact scope,
 * affected beliefs/pages/skills, independently surviving neighbor support,
 * paused-repair stale flags and the honest remote-replica status.
 */

import type { CortexEngine } from "./engine.ts";
import {
  cancelImpactPreviewForEngine,
  confirmImpactForEngine,
  previewImpactForEngine,
  type ImpactCancelResult,
  type ImpactConfirmResult,
  type ImpactPreview,
  type ImpactPreviewRequest,
  type ImpactStaleRow,
  type ImpactSyncEffect,
  type ImpactSyncReceiptRecord,
} from "./impact.ts";
import { CortexError, type PrincipalKeypair } from "./types.ts";

// ---------------------------------------------------------------------------
// Public contracts
// ---------------------------------------------------------------------------

export const GENERIC_IMPACT_MUTATION_KINDS = [
  "correction",
  "revocation",
  "retraction",
  "expiry",
  "archiving",
  "forget",
  "permanent_forget",
] as const;

export type GenericImpactMutationKind = (typeof GENERIC_IMPACT_MUTATION_KINDS)[number];
export type GenericEngineImpactMutationKind =
  | "correction"
  | "revocation"
  | "expiry"
  | "archiving"
  | "forget";

export const GENERIC_IMPACT_ERROR_CODES = [
  "missing_target",
  "missing_subject",
  "missing_setting",
  "missing_value",
  "missing_expected_revision",
  "revision_conflict",
  "missing_scope",
  "missing_preview_id",
  "permission_revoked",
  "invalid_mutation_kind",
  "invalid_request",
] as const;

export type GenericImpactErrorCode = (typeof GENERIC_IMPACT_ERROR_CODES)[number];

export interface GenericImpactIssue {
  code: GenericImpactErrorCode;
  field: string;
  message: string;
  reason?: string;
}

export interface GenericImpactValidationContext {
  /** Live revision to compare against the request's explicit expectedRevision. */
  currentRevision?: string | null;
  /** Preview revision to compare against the confirmation's expectedRevision. */
  previewRevision?: string | null;
  previewDigest?: string | null;
  expectedDigest?: string | null;
  currentDigest?: string | null;
  preview?: Record<string, unknown> | null;
  actorPrincipalId?: string | null;
  authorizedPrincipalIds?: readonly string[] | ReadonlySet<string> | null;
  /** Correction defaults to requiring both value and unit; can opt out explicitly. */
  requireValue?: boolean;
  requireUnit?: boolean;
}

export interface NormalizedGenericImpactRequest {
  scopeId: string;
  scope: string;
  mutationKind: GenericEngineImpactMutationKind;
  requestedMutationKind: GenericImpactMutationKind;
  targetId: string;
  target: string;
  subject: string;
  setting: string;
  expectedRevision: string;
  revision: string;
  value?: string;
  unit?: string;
  actorId?: string;
  expectedDigest?: string;
  previewId?: string;
  retraction?: boolean;
  [key: string]: unknown;
}

export interface NormalizedGenericImpactConfirmRequest extends NormalizedGenericImpactRequest {
  previewId: string;
}

export interface GenericImpactValidationSuccess<T> {
  ok: true;
  valid: true;
  request: T;
  issues: [];
  errors: [];
}

export interface GenericImpactValidationFailure {
  ok: false;
  valid: false;
  code: GenericImpactErrorCode;
  message: string;
  reason?: string;
  issues: GenericImpactIssue[];
  errors: GenericImpactIssue[];
  fields: string[];
}

export type GenericImpactPreviewValidation =
  | GenericImpactValidationSuccess<NormalizedGenericImpactRequest>
  | GenericImpactValidationFailure;

export type GenericImpactConfirmValidation =
  | GenericImpactValidationSuccess<NormalizedGenericImpactConfirmRequest>
  | GenericImpactValidationFailure;

// ---------------------------------------------------------------------------
// Small pure helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyText(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return undefined;
}

function scalarText(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function pickText(...values: unknown[]): string | undefined {
  for (const value of values) {
    const text = scalarText(value);
    if (text !== undefined) return text;
  }
  return undefined;
}

function normalizeMutationKind(value: unknown): GenericImpactMutationKind | undefined {
  if (typeof value !== "string") return undefined;
  const raw = value.trim().toLowerCase();
  if (raw === "retract" || raw === "retraction") return "retraction";
  if (raw === "revoke" || raw === "revocation") return "revocation";
  if (raw === "correct" || raw === "correction" || raw === "edit") return "correction";
  if (raw === "expire" || raw === "expiry") return "expiry";
  if (raw === "archive" || raw === "archiving") return "archiving";
  if (raw === "forget" || raw === "permanent_forget") return "forget";
  return undefined;
}

function engineMutationKind(kind: GenericImpactMutationKind): GenericEngineImpactMutationKind {
  if (kind === "retraction") return "revocation";
  if (kind === "permanent_forget") return "forget";
  return kind;
}

function authorizationRevisionOf(input: Record<string, unknown>): string | undefined {
  const authorization = isRecord(input["authorization"]) ? input["authorization"] : {};
  return pickText(
    authorization["revision"],
    authorization["authorizationRevision"],
    input["authorizationRevision"],
  );
}

function issue(
  code: GenericImpactErrorCode,
  field: string,
  message: string,
  reason?: string,
): GenericImpactIssue {
  return { code, field, message, ...(reason ? { reason } : {}) };
}

function failureFromIssues(issues: GenericImpactIssue[]): GenericImpactValidationFailure {
  const first = issues[0] as GenericImpactIssue;
  return {
    ok: false,
    valid: false,
    code: first.code,
    message: first.message,
    ...(first.reason ? { reason: first.reason } : {}),
    issues,
    errors: issues,
    fields: [...new Set(issues.map((entry) => entry.field))],
  };
}

function authorizedPrincipalSet(
  value: readonly string[] | ReadonlySet<string> | null | undefined,
): Set<string> | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) {
    return new Set(
      (value as readonly unknown[])
        .map((entry) => nonEmptyText(entry))
        .filter((entry): entry is string => entry !== undefined),
    );
  }
  const out = new Set<string>();
  for (const entry of value as ReadonlySet<string>) {
    const normalized = nonEmptyText(entry);
    if (normalized !== undefined) out.add(normalized);
  }
  return out;
}

function actorOf(input: Record<string, unknown>, context: GenericImpactValidationContext): string | undefined {
  const authorization = isRecord(input["authorization"]) ? input["authorization"] : {};
  const submit = isRecord(input["submit"]) ? input["submit"] : {};
  return pickText(
    input["actorPrincipalId"],
    input["actorId"],
    input["actor_id"],
    input["actor"],
    authorization["actorId"],
    authorization["principalId"],
    submit["actorId"],
    context.actorPrincipalId,
  );
}

interface CommonCoordinates {
  scopeId?: string;
  targetId?: string;
  subject?: string;
  setting?: string;
  value?: string;
  unit?: string;
  expectedRevision?: string;
  explicitExpectedRevisionField?: string;
  expectedDigest?: string;
  previewId?: string;
  actorId?: string;
  kind?: GenericImpactMutationKind;
  requestedKind?: GenericImpactMutationKind;
}

function readCoordinates(input: Record<string, unknown>, mode: "preview" | "confirm"): CommonCoordinates {
  const mutation = isRecord(input["mutation"]) ? input["mutation"] : {};
  const metadata = isRecord(input["metadata"]) ? input["metadata"] : {};
  const authorization = isRecord(input["authorization"]) ? input["authorization"] : {};
  const submit = isRecord(input["submit"]) ? input["submit"] : {};
  const preview = isRecord(input["preview"]) ? input["preview"] : {};

  const explicitMutation = pickText(
    input["mutationKind"],
    input["kind"],
    mutation["mutationKind"],
    mutation["kind"],
  );
  const kindRaw =
    explicitMutation ??
    (mode === "confirm" ? pickText(preview["mutationKind"], submit["mutationKind"]) : undefined);
  // A missing mutation kind is normalized to the historical correction kind;
  // that choice adds no coordinates, so all required fields still fail closed.
  const requestedKind = kindRaw ? normalizeMutationKind(kindRaw) : "correction";

  const scopeId = pickText(
    input["scopeId"],
    input["scope"],
    authorization["scopeId"],
    submit["scopeId"],
    submit["scope"],
  );
  const targetId = pickText(
    input["targetId"],
    input["target_id"],
    input["target"],
    input["evidenceId"],
    input["beliefId"],
    input["supersedes"],
    mutation["targetId"],
    mutation["target_id"],
    mutation["target"],
    mutation["evidenceId"],
    mutation["beliefId"],
    mutation["supersedes"],
    submit["targetId"],
    submit["target"],
  );
  const subject = pickText(
    input["subject"],
    mutation["subject"],
    metadata["subject"],
    submit["subject"],
  );
  const setting = pickText(
    input["setting"],
    mutation["setting"],
    metadata["setting"],
    submit["setting"],
  );
  const value = pickText(input["value"], mutation["value"], submit["value"]);
  const unit = pickText(input["unit"], mutation["unit"], submit["unit"]);

  // Prefer the explicit expectedRevision spellings; `revision` is only the
  // legacy alias and never a fallback derived from a preview.
  const explicitExpected = pickText(
    input["expectedRevision"],
    input["expected_revision"],
    submit["expectedRevision"],
    submit["expected_revision"],
  );
  const legacyRevision = pickText(input["revision"]);
  const expectedRevision = explicitExpected ?? legacyRevision;
  const explicitExpectedRevisionField =
    pickText(input["expectedRevision"], input["expected_revision"], submit["expectedRevision"], submit["expected_revision"]) !== undefined
      ? "expectedRevision"
      : legacyRevision !== undefined
        ? "revision"
        : undefined;

  const expectedDigest = pickText(
    input["expectedDigest"],
    input["expected_digest"],
    submit["expectedDigest"],
    submit["expected_digest"],
  );
  const previewId = pickText(
    input["previewId"],
    input["preview_id"],
    preview["previewId"],
    submit["previewId"],
  );
  const actorId = actorOf(input, {});
  return {
    ...(scopeId ? { scopeId } : {}),
    ...(targetId ? { targetId } : {}),
    ...(subject ? { subject } : {}),
    ...(setting ? { setting } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(expectedRevision ? { expectedRevision } : {}),
    ...(explicitExpectedRevisionField ? { explicitExpectedRevisionField } : {}),
    ...(expectedDigest ? { expectedDigest } : {}),
    ...(previewId ? { previewId } : {}),
    ...(actorId ? { actorId } : {}),
    ...(requestedKind ? { requestedKind, kind: requestedKind } : {}),
  };
}

function validationIssues(
  input: Record<string, unknown>,
  mode: "preview" | "confirm",
  context: GenericImpactValidationContext,
): { issues: GenericImpactIssue[]; coordinates: CommonCoordinates } {
  const issues: GenericImpactIssue[] = [];
  const coordinates = readCoordinates(input, mode);
  const mutation = isRecord(input["mutation"]) ? input["mutation"] : {};
  const submit = isRecord(input["submit"]) ? input["submit"] : {};
  const preview = isRecord(input["preview"]) ? input["preview"] : {};

  // Required generic coordinates, ordered so an empty request reports the
  // target first and never silently invents a default.
  if (!coordinates.targetId) {
    issues.push(issue("missing_target", "targetId", "targetId is required"));
  }
  if (!coordinates.subject) {
    issues.push(issue("missing_subject", "subject", "subject is required"));
  }
  if (!coordinates.setting) {
    issues.push(issue("missing_setting", "setting", "setting is required"));
  }

  const explicitKindRaw = pickText(
    input["mutationKind"],
    input["kind"],
    mutation["mutationKind"],
    mutation["kind"],
    mode === "confirm" ? preview["mutationKind"] : undefined,
    mode === "confirm" ? submit["mutationKind"] : undefined,
  );
  if (explicitKindRaw !== undefined && !normalizeMutationKind(explicitKindRaw)) {
    issues.push(
      issue(
        "invalid_mutation_kind",
        "mutationKind",
        `unsupported mutation kind ${explicitKindRaw}`,
      ),
    );
  }
  const kind = coordinates.kind ?? "correction";
  const requiresValue = kind === "correction" && context.requireValue !== false;
  const requiresUnit = kind === "correction" && context.requireUnit !== false;
  if (requiresValue && coordinates.value === undefined) {
    issues.push(issue("missing_value", "value", "value is required for a correction"));
  }
  if (requiresUnit && coordinates.unit === undefined) {
    issues.push(issue("missing_value", "unit", "unit is required for a correction"));
  }

  if (!coordinates.expectedRevision) {
    issues.push(
      issue(
        "missing_expected_revision",
        "expectedRevision",
        "expectedRevision is required",
      ),
    );
  }

  if (!coordinates.scopeId) {
    issues.push(issue("missing_scope", "scopeId", "scopeId is required"));
  }

  if (mode === "confirm" && !coordinates.previewId) {
    issues.push(issue("missing_preview_id", "previewId", "previewId is required for confirmation"));
  }

  // Explicit alias conflict inside the same request.
  const explicitExpected = pickText(
    input["expectedRevision"],
    input["expected_revision"],
    submit["expectedRevision"],
    submit["expected_revision"],
  );
  const legacyRevision = pickText(input["revision"]);
  if (explicitExpected && legacyRevision && explicitExpected !== legacyRevision) {
    issues.push(
      issue(
        "revision_conflict",
        "expectedRevision",
        "expectedRevision and revision disagree",
        "revision_changed",
      ),
    );
  }

  // Revision conflict against caller-supplied current/preview revision.
  const expected = coordinates.expectedRevision;
  if (expected) {
    const comparisons: Array<{ field: string; value: string | undefined; reason: string; message: string }> = [
      {
        field: "currentRevision",
        value: nonEmptyText(context.currentRevision),
        reason: "revision_changed",
        message: "expectedRevision does not match the current revision",
      },
      {
        field: "previewRevision",
        value: nonEmptyText(context.previewRevision),
        reason: "revision_changed",
        message: "expectedRevision does not match the preview revision",
      },
      {
        field: "preview.revision",
        value: nonEmptyText(context.preview?.["revision"]),
        reason: "revision_changed",
        message: "expectedRevision does not match the preview revision",
      },
      ...(mode === "confirm"
        ? [
            {
              field: "preview.revision",
              value: nonEmptyText(preview["revision"]),
              reason: "revision_changed",
              message: "expectedRevision does not match the preview revision",
            },
          ]
        : []),
    ];
    for (const comparison of comparisons) {
      if (comparison.value !== undefined && comparison.value !== expected) {
        issues.push(
          issue("revision_conflict", comparison.field, comparison.message, comparison.reason),
        );
      }
    }

    const expectedDigest = coordinates.expectedDigest;
    if (expectedDigest) {
      const digestComparisons: Array<{ field: string; value: string | undefined; message: string }> = [
        {
          field: "previewDigest",
          value: nonEmptyText(context.previewDigest),
          message: "expectedDigest does not match the preview digest",
        },
        {
          field: "preview.digest",
          value: nonEmptyText(context.preview?.["digest"]),
          message: "expectedDigest does not match the preview digest",
        },
        {
          field: "currentDigest",
          value: nonEmptyText(context.currentDigest),
          message: "expectedDigest does not match the current digest",
        },
        ...(mode === "confirm"
          ? [
              {
                field: "preview.digest",
                value: nonEmptyText(preview["digest"]),
                message: "expectedDigest does not match the preview digest",
              },
            ]
          : []),
      ];
      for (const comparison of digestComparisons) {
        if (comparison.value !== undefined && comparison.value !== expectedDigest) {
          issues.push(
            issue("revision_conflict", comparison.field, comparison.message, "digest_changed"),
          );
        }
      }
    }
  }

  // Authorization state and racing permission revocation.
  const authorization = isRecord(input["authorization"]) ? input["authorization"] : {};
  const revoked =
    input["revoked"] === true ||
    authorization["revoked"] === true ||
    input["authorized"] === false ||
    authorization["authorized"] === false;
  if (revoked) {
    issues.push(
      issue("permission_revoked", "actorPrincipalId", "authorization was revoked", "revoked"),
    );
  }
  const allowed = authorizedPrincipalSet(
    context.authorizedPrincipalIds ?? (Array.isArray(input["authorizedPrincipalIds"])
      ? (input["authorizedPrincipalIds"] as unknown[]).filter((entry): entry is string => typeof entry === "string")
      : undefined),
  );
  if (allowed !== undefined) {
    const actor = coordinates.actorId ?? context.actorPrincipalId ?? undefined;
    if (!actor || !allowed.has(actor)) {
      issues.push(
        issue(
          "permission_revoked",
          "actorPrincipalId",
          "actor is not currently authorized",
          "actor_not_authorized",
        ),
      );
    }
  }

  const authorizationRevision = authorizationRevisionOf(input);
  const currentAuthorizationRevision = pickText(
    context.preview?.["authorizationRevision"],
    (isRecord(context.preview?.["authorization"])
      ? (context.preview?.["authorization"] as Record<string, unknown>)["revision"]
      : undefined),
  );
  if (
    authorizationRevision !== undefined &&
    currentAuthorizationRevision !== undefined &&
    authorizationRevision !== currentAuthorizationRevision
  ) {
    issues.push(
      issue(
        "permission_revoked",
        "authorization.revision",
        "authorization revision changed",
        "authorization_changed",
      ),
    );
  }

  return { issues, coordinates };
}

function normalizedRequest(
  input: Record<string, unknown>,
  coordinates: CommonCoordinates,
  mode: "preview" | "confirm",
): NormalizedGenericImpactRequest | NormalizedGenericImpactConfirmRequest {
  const kind = coordinates.kind ?? "correction";
  const engineKind = engineMutationKind(kind);
  const scopeId = coordinates.scopeId as string;
  const targetId = coordinates.targetId as string;
  const subject = coordinates.subject as string;
  const setting = coordinates.setting as string;
  const expectedRevision = coordinates.expectedRevision as string;
  const base: NormalizedGenericImpactRequest = {
    ...input,
    scopeId,
    scope: scopeId,
    mutationKind: engineKind,
    requestedMutationKind: kind,
    targetId,
    target: targetId,
    subject,
    setting,
    expectedRevision,
    revision: expectedRevision,
    ...(coordinates.value !== undefined ? { value: coordinates.value } : {}),
    ...(coordinates.unit !== undefined ? { unit: coordinates.unit } : {}),
    ...(coordinates.actorId ? { actorId: coordinates.actorId } : {}),
    ...(coordinates.expectedDigest ? { expectedDigest: coordinates.expectedDigest } : {}),
    ...(coordinates.previewId ? { previewId: coordinates.previewId } : {}),
    ...(kind === "retraction" ? { retraction: true } : {}),
  };
  if (mode === "confirm") {
    return { ...base, previewId: coordinates.previewId as string };
  }
  return base;
}

// ---------------------------------------------------------------------------
// 1. Generic preview/confirm request validation
// ---------------------------------------------------------------------------

/**
 * Validate an ordinary impact preview request without filling any coordinate
 * from a demonstration/domain default. Returns a normalized copy on success.
 */
export function validateGenericImpactPreviewRequest(
  request: unknown,
  context: GenericImpactValidationContext | string | null = {},
): GenericImpactPreviewValidation {
  const normalizedContext: GenericImpactValidationContext =
    typeof context === "string" ? { currentRevision: context } : (context ?? {});
  if (!isRecord(request)) {
    const issueEntry = issue("invalid_request", "request", "impact preview request must be an object");
    return failureFromIssues([issueEntry]);
  }
  const { issues, coordinates } = validationIssues(request, "preview", normalizedContext);
  if (issues.length > 0) return failureFromIssues(issues);
  return {
    ok: true,
    valid: true,
    request: normalizedRequest(request, coordinates, "preview"),
    issues: [],
    errors: [],
  };
}

/**
 * Validate an ordinary impact confirmation request. The confirmation must
 * repeat the actual coordinates and carry an explicit expectedRevision; it
 * never derives them from the preview or a domain default.
 */
export function validateGenericImpactConfirmRequest(
  request: unknown,
  context: GenericImpactValidationContext | string | null = {},
): GenericImpactConfirmValidation {
  const normalizedContext: GenericImpactValidationContext =
    typeof context === "string" ? { currentRevision: context } : (context ?? {});
  if (!isRecord(request)) {
    const issueEntry = issue("invalid_request", "request", "impact confirm request must be an object");
    return failureFromIssues([issueEntry]);
  }
  const { issues, coordinates } = validationIssues(request, "confirm", normalizedContext);
  if (issues.length > 0) return failureFromIssues(issues);
  return {
    ok: true,
    valid: true,
    request: normalizedRequest(request, coordinates, "confirm") as NormalizedGenericImpactConfirmRequest,
    issues: [],
    errors: [],
  };
}

// ---------------------------------------------------------------------------
// 2. Generic impact summary
// ---------------------------------------------------------------------------

export interface GenericImpactApprovalSummary {
  present: boolean;
  signerPrincipalId?: string;
  signerKind?: string;
  payloadHash?: string;
  auditHash?: string;
  approvedAt?: number;
}

export interface GenericImpactSurvivingSupportEntry {
  id: string;
  kind?: string;
  reason?: string;
  independentlySupported: boolean;
  description?: string;
}

export interface GenericImpactStaleFlagDetail {
  artifactId: string;
  reason: "stale_pending_repair";
  repairPaused: boolean;
}

export interface GenericImpactRemoteReplicaStatus {
  status: "local_store_only" | "acknowledged_peer_receipts";
  mode: "local_store_only" | "acknowledged_peer_receipts";
  localStoreOnly: boolean;
  acknowledgedPeerReceipts: Array<Record<string, unknown>>;
  acknowledgedPeers: string[];
  unknownOfflinePeers: string[];
  remoteErasureClaimed: boolean;
  localCertificateScope: "local_store_only";
}

export interface GenericImpactSummary {
  scopeId: string;
  scope: string;
  revision?: string;
  mutationKind?: string;
  subject?: string;
  setting?: string;
  targetId?: string;
  affected: {
    beliefs: string[];
    pages: string[];
    skills: string[];
    handoffs: string[];
    syncCopies: string[];
  };
  affectedBeliefs: string[];
  affectedPages: string[];
  affectedSkills: string[];
  affectedHandoffs: string[];
  affectedSyncCopies: string[];
  survivingSupport: string[];
  independentlySurvivingSupport: string[];
  survivingSupportDetails: GenericImpactSurvivingSupportEntry[];
  repairPaused: boolean;
  pausedRepair: boolean;
  pausedRepairStaleFlags: string[];
  pausedRepairStaleFlagDetails: GenericImpactStaleFlagDetail[];
  stalePendingRepair: string[];
  stalePendingRepairDetails: GenericImpactStaleFlagDetail[];
  remoteReplicaStatus: GenericImpactRemoteReplicaStatus;
  remoteReplicaMode: GenericImpactRemoteReplicaStatus["mode"];
  acknowledgedPeerReceipts: Array<Record<string, unknown>>;
  unknownOfflinePeers: string[];
  remoteErasureClaimed: boolean;
  localCertificateScope: "local_store_only";
  approval?: GenericImpactApprovalSummary;
}

export interface GenericImpactSummaryContext {
  repairPaused?: boolean;
  staleArtifacts?: unknown;
  stalePendingRepair?: unknown;
  pendingRepair?: unknown;
  coverageProof?: unknown;
}

function uniqueStrings(values: readonly unknown[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const text = nonEmptyText(value);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
}

function artifactIds(value: unknown): string[] {
  const out: string[] = [];
  for (const item of asArray(value)) {
    if (typeof item === "string") {
      const id = nonEmptyText(item);
      if (id) out.push(id);
      continue;
    }
    if (!isRecord(item)) continue;
    const id = pickText(
      item["id"],
      item["artifactId"],
      item["artifact_id"],
      item["beliefId"],
      item["claimKey"],
      item["label"],
      item["pageSlug"],
    );
    if (id) out.push(id);
  }
  return uniqueStrings(out);
}

function staleIdsFrom(value: unknown): string[] {
  const out: string[] = [];
  if (value === undefined || value === null) return out;
  if (typeof value === "string") {
    const id = nonEmptyText(value);
    return id ? [id] : [];
  }
  if (isRecord(value)) {
    // Either a single stale descriptor or a map id -> reason.
    const direct = pickText(value["artifactId"], value["id"], value["snippetId"], value["sourceId"]);
    if (direct) return [direct];
    if (isRecord(value["snippet"])) {
      const nested = pickText(value["snippet"]["id"]);
      if (nested) return [nested];
    }
    for (const [key, entry] of Object.entries(value)) {
      if (entry === false || entry === null || entry === undefined) continue;
      if (entry === "stale_pending_repair" || entry === true || isRecord(entry)) {
        const id = nonEmptyText(key);
        if (id) out.push(id);
      }
    }
    return uniqueStrings(out);
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        const id = nonEmptyText(item);
        if (id) out.push(id);
        continue;
      }
      if (!isRecord(item)) continue;
      const reason = pickText(item["reason"], item["status"], item["flag"]);
      if (reason && reason !== "stale_pending_repair" && item["stalePendingRepair"] !== true && item["stale"] !== true) {
        continue;
      }
      const nested = isRecord(item["snippet"]) ? item["snippet"] : {};
      const id = pickText(
        item["artifactId"],
        item["artifact_id"],
        item["id"],
        item["snippetId"],
        nested["id"],
        item["sourceId"],
        item["source_id"],
      );
      if (id) out.push(id);
    }
  }
  return uniqueStrings(out);
}

function stableRecord(record: Record<string, unknown>): Record<string, unknown> {
  return { ...record };
}

function normalizeSyncCopyEntries(value: unknown): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const item of asArray(value)) {
    if (typeof item === "string") {
      const replicaId = nonEmptyText(item);
      if (!replicaId) continue;
      const key = replicaId;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ replicaId });
      continue;
    }
    if (!isRecord(item)) continue;
    const replicaId = pickText(item["replicaId"], item["replica_id"], item["id"], item["peerId"]);
    if (!replicaId) continue;
    const receiptId = pickText(item["receiptId"], item["receipt_id"]);
    const key = `${replicaId}\u0000${receiptId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      ...stableRecord(item),
      replicaId,
      ...(receiptId ? { receiptId } : {}),
    });
  }
  return out;
}

/**
 * Build a deterministic, domain-agnostic summary of an impact projection or
 * engine preview. Never mutates the input.
 */
export function buildGenericImpactSummary(
  projection: unknown,
  context: GenericImpactSummaryContext = {},
): GenericImpactSummary {
  const p = isRecord(projection) ? projection : {};
  const affectedRaw = isRecord(p["affected"]) ? p["affected"] : {};
  const mutation = isRecord(p["mutation"]) ? p["mutation"] : {};
  const sections = isRecord(p["sections"]) ? p["sections"] : {};
  const skills = isRecord(p["skills"]) ? p["skills"] : {};
  const handoffProjection = isRecord(p["handoffs"]) ? p["handoffs"] : {};
  const effects = isRecord(p["effects"]) ? p["effects"] : {};
  const copies = isRecord(p["copies"]) ? p["copies"] : {};
  const deletion = isRecord(p["deletion"]) ? p["deletion"] : {};
  const firstRead = isRecord(p["firstRead"]) ? p["firstRead"] : {};
  const approvalRaw =
    (isRecord(p["approval"]) ? p["approval"] : undefined) ??
    (isRecord(p["approvalInfo"]) ? p["approvalInfo"] : undefined);

  const scopeId = pickText(p["scopeId"], p["scope"]) ?? "";
  const revision = pickText(p["revision"], p["currentRevision"]);
  const mutationKind = pickText(p["mutationKind"], mutation["kind"], p["kind"]);
  const subject = pickText(p["subject"], mutation["subject"]);
  const setting = pickText(p["setting"], mutation["setting"]);
  const targetId = pickText(p["targetId"], p["target_id"], mutation["targetId"]);

  // Affected beliefs/pages/skills from both engine preview and pure projection.
  const withdrawnSections = asArray(sections["withdrawn"]).filter(isRecord);
  const withdrawnRules = asArray(skills["withdrawn"]).filter(isRecord);
  const staleSkillArtifacts = asArray(skills["artifacts"])
    .filter(isRecord)
    .filter((artifact) => artifact["stale"] === true);

  const affectedBeliefs = uniqueStrings([
    ...artifactIds(affectedRaw["derivations"]),
    ...withdrawnSections.flatMap((section) => [
      ...(nonEmptyText(section["beliefId"]) ? [nonEmptyText(section["beliefId"])] : []),
      ...(nonEmptyText(section["id"]) ? [nonEmptyText(section["id"])] : []),
    ]),
    ...withdrawnRules.flatMap((rule) => [
      ...(nonEmptyText(rule["beliefId"]) ? [nonEmptyText(rule["beliefId"])] : []),
      ...(nonEmptyText(`${pickText(rule["slug"]) ?? ""}:${pickText(rule["beliefId"]) ?? ""}`) &&
      (nonEmptyText(rule["slug"]) || nonEmptyText(rule["beliefId"]))
        ? [`${pickText(rule["slug"]) ?? ""}:${pickText(rule["beliefId"]) ?? ""}`]
        : []),
    ]),
    ...asArray(mutation["withdrawnIds"]),
    ...asArray(mutation["directWithdrawnIds"]),
    ...artifactIds(affectedRaw["beliefs"]),
  ]);

  const affectedPages = uniqueStrings([
    ...artifactIds(affectedRaw["pageFreshness"]),
    ...withdrawnSections.flatMap((section) => {
      const pageSlug = pickText(section["pageSlug"]);
      const sectionKey = pickText(section["sectionKey"]);
      const combined = pageSlug && sectionKey ? `${pageSlug}#${sectionKey}` : pageSlug ?? sectionKey;
      return [
        ...(combined ? [combined] : []),
        // Keep the page slug visible as well when a section identifies it.
        ...(pageSlug ? [pageSlug] : []),
      ];
    }),
    ...artifactIds(affectedRaw["pages"]),
  ]);

  const affectedSkills = uniqueStrings([
    ...artifactIds(affectedRaw["skillChecks"]),
    ...withdrawnRules.flatMap((rule) => {
      const slug = pickText(rule["slug"]);
      const beliefId = pickText(rule["beliefId"]);
      const claimKey = pickText(rule["claimKey"]);
      return [
        ...(slug && beliefId ? [`${slug}:${beliefId}`] : []),
        ...(claimKey ? [`${slug ?? "skill"}:${claimKey}`] : []),
        ...(slug ? [slug] : []),
      ];
    }),
    ...staleSkillArtifacts.flatMap((artifact) => {
      const slug = pickText(artifact["slug"]);
      return slug ? [slug] : [];
    }),
    ...artifactIds(affectedRaw["skills"]),
  ]);

  const affectedHandoffs = uniqueStrings([
    ...artifactIds(affectedRaw["handoffs"]),
    ...artifactIds(handoffProjection["needsRevalidation"] ?? handoffProjection["needs_revalidation"]),
  ]);
  const affectedSyncCopies = uniqueStrings([
    ...artifactIds(affectedRaw["syncCopies"]),
    ...artifactIds(affectedRaw["copies"]),
  ]);

  // Surviving neighboring support from engine `preserved` and pure retained
  // sections/rules.
  const survivingDetails: GenericImpactSurvivingSupportEntry[] = [];
  const addSurviving = (entry: GenericImpactSurvivingSupportEntry): void => {
    if (!entry.id) return;
    if (survivingDetails.some((existing) => existing.id === entry.id)) return;
    survivingDetails.push(entry);
  };

  for (const item of asArray(p["preservedIndependentIds"])) {
    const id = nonEmptyText(item);
    if (id) {
      addSurviving({ id, independentlySupported: true, reason: "independent_support" });
    }
  }
  for (const item of asArray(p["preserved"])) {
    if (typeof item === "string") {
      const id = nonEmptyText(item);
      if (id) {
        addSurviving({ id, independentlySupported: true, reason: "independent_support" });
      }
      continue;
    }
    if (!isRecord(item)) continue;
    const id = pickText(item["id"], item["artifactId"], item["beliefId"], item["label"]);
    if (!id) continue;
    addSurviving({
      id,
      ...(pickText(item["kind"]) ? { kind: pickText(item["kind"]) } : {}),
      ...(pickText(item["description"]) ? { description: pickText(item["description"]) } : {}),
      reason: "independent_support",
      independentlySupported: item["independentlySupported"] !== false,
    });
  }
  for (const item of asArray(sections["retained"])) {
    if (!isRecord(item)) continue;
    const pageSlug = pickText(item["pageSlug"]);
    const sectionKey = pickText(item["sectionKey"]);
    const id = pageSlug && sectionKey ? `${pageSlug}#${sectionKey}` : pickText(item["beliefId"], item["id"]);
    if (!id) continue;
    const reason = pickText(item["reason"]);
    addSurviving({
      id,
      kind: "page_section",
      ...(reason ? { reason } : {}),
      independentlySupported:
        item["independentlySupported"] === true || reason === "independent_support",
      ...(pickText(item["beliefId"]) ? { description: pickText(item["beliefId"]) } : {}),
    });
  }
  for (const item of asArray(skills["retained"])) {
    if (!isRecord(item)) continue;
    const slug = pickText(item["slug"]);
    const beliefId = pickText(item["beliefId"]);
    const id = slug && beliefId ? `${slug}:${beliefId}` : beliefId ?? slug;
    if (!id) continue;
    const reason = pickText(item["reason"]);
    addSurviving({
      id,
      kind: "compiled_skill",
      ...(reason ? { reason } : {}),
      independentlySupported:
        item["independentlySupported"] === true || reason === "independent_support",
    });
  }

  const survivingSupport = uniqueStrings(survivingDetails.map((entry) => entry.id));
  const independentlySurvivingSupport = uniqueStrings(
    survivingDetails
      .filter((entry) => entry.independentlySupported)
      .map((entry) => entry.id),
  );

  // Paused-repair stale flags.
  const repairPaused =
    p["repairPaused"] === true ||
    p["pausedRepair"] === true ||
    firstRead["repairPaused"] === true ||
    context.repairPaused === true;
  const withheldSnippets = [
    ...asArray(p["withheldSnippets"]),
    ...asArray(firstRead["withheldSnippets"]),
  ].filter(isRecord);
  const staleWithheld = withheldSnippets
    .filter((snippet) => snippet["reason"] === "stale_pending_repair")
    .flatMap((snippet) => {
      const nested = isRecord(snippet["snippet"]) ? snippet["snippet"] : {};
      const id = pickText(snippet["id"], snippet["artifactId"], nested["id"]);
      return id ? [id] : [];
    });
  const stalePendingRepair = uniqueStrings([
    ...staleIdsFrom(p["stalePendingRepair"]),
    ...staleIdsFrom(p["pausedRepairStaleFlags"]),
    ...staleIdsFrom(p["staleArtifacts"]),
    ...staleIdsFrom(p["staleFlags"]),
    ...staleIdsFrom(p["staleArtifactIds"]),
    ...staleIdsFrom(p["pendingRepair"]),
    ...staleIdsFrom(firstRead["pendingRepair"]),
    ...staleWithheld,
    ...staleIdsFrom(context.stalePendingRepair),
    ...staleIdsFrom(context.pendingRepair),
    ...staleIdsFrom(context.staleArtifacts),
  ]);
  const stalePendingRepairDetails: GenericImpactStaleFlagDetail[] = stalePendingRepair.map(
    (artifactId) => ({
      artifactId,
      reason: "stale_pending_repair",
      repairPaused,
    }),
  );

  // Remote replica status: never infer remote erasure from local-only facts.
  const acknowledgedPeerReceipts = normalizeSyncCopyEntries([
    ...asArray(effects["acknowledgedCopies"]),
    ...asArray(copies["acknowledged"]),
    ...asArray(p["acknowledgedPeerReceipts"]),
  ]);
  const unknownOfflineEntries = normalizeSyncCopyEntries([
    ...asArray(effects["unknownOfflineCopies"]),
    ...asArray(copies["unknown"]),
    ...asArray(copies["offline"]),
    ...asArray(p["unknownOfflineCopies"]),
  ]);
  const acknowledgedPeers = uniqueStrings(acknowledgedPeerReceipts.map((entry) => entry["replicaId"]));
  const unknownOfflinePeers = uniqueStrings(unknownOfflineEntries.map((entry) => entry["replicaId"]));
  const remoteMode: GenericImpactRemoteReplicaStatus["mode"] =
    acknowledgedPeerReceipts.length > 0 ? "acknowledged_peer_receipts" : "local_store_only";
  const remoteErasureClaimed =
    effects["remoteErasureClaimed"] === true || deletion["remoteErasureClaimed"] === true;
  const localCertificateScope: "local_store_only" = "local_store_only";
  const remoteReplicaStatus: GenericImpactRemoteReplicaStatus = {
    status: remoteMode,
    mode: remoteMode,
    localStoreOnly: remoteMode === "local_store_only",
    acknowledgedPeerReceipts,
    acknowledgedPeers,
    unknownOfflinePeers,
    remoteErasureClaimed,
    localCertificateScope,
  };

  const approval: GenericImpactApprovalSummary | undefined = (() => {
    if (!approvalRaw) return undefined;
    const signerRaw = isRecord(approvalRaw["signer"]) ? approvalRaw["signer"] : {};
    const signerPrincipalId = pickText(
      approvalRaw["approverId"],
      approvalRaw["approver_id"],
      approvalRaw["approvedBy"],
      approvalRaw["actorId"],
      signerRaw["principalId"],
      signerRaw["id"],
    );
    const signerKind = pickText(
      approvalRaw["approverKind"],
      approvalRaw["approver_kind"],
      signerRaw["kind"],
    );
    const payloadHash = pickText(approvalRaw["payloadHash"], approvalRaw["payload_hash"]);
    const auditHash = pickText(approvalRaw["auditHash"], approvalRaw["audit_hash"]);
    const approvedAt =
      typeof approvalRaw["approvedAt"] === "number" && Number.isFinite(approvalRaw["approvedAt"])
        ? (approvalRaw["approvedAt"] as number)
        : typeof approvalRaw["approved_at"] === "number" && Number.isFinite(approvalRaw["approved_at"])
          ? (approvalRaw["approved_at"] as number)
          : undefined;
    return {
      present: true,
      ...(signerPrincipalId ? { signerPrincipalId } : {}),
      ...(signerKind ? { signerKind } : {}),
      ...(payloadHash ? { payloadHash } : {}),
      ...(auditHash ? { auditHash } : {}),
      ...(approvedAt !== undefined ? { approvedAt } : {}),
    };
  })();

  return {
    scopeId,
    scope: scopeId,
    ...(revision ? { revision } : {}),
    ...(mutationKind ? { mutationKind } : {}),
    ...(subject ? { subject } : {}),
    ...(setting ? { setting } : {}),
    ...(targetId ? { targetId } : {}),
    affected: {
      beliefs: affectedBeliefs,
      pages: affectedPages,
      skills: affectedSkills,
      handoffs: affectedHandoffs,
      syncCopies: affectedSyncCopies,
    },
    affectedBeliefs,
    affectedPages,
    affectedSkills,
    affectedHandoffs,
    affectedSyncCopies,
    survivingSupport,
    independentlySurvivingSupport,
    survivingSupportDetails: survivingDetails,
    repairPaused,
    pausedRepair: repairPaused,
    pausedRepairStaleFlags: stalePendingRepair,
    pausedRepairStaleFlagDetails: stalePendingRepairDetails,
    stalePendingRepair,
    stalePendingRepairDetails,
    remoteReplicaStatus,
    remoteReplicaMode: remoteMode,
    acknowledgedPeerReceipts,
    unknownOfflinePeers,
    remoteErasureClaimed,
    localCertificateScope,
    ...(approval ? { approval } : {}),
  };
}

// ---------------------------------------------------------------------------
// 3. Confirm preconditions (stale preview + racing permission/revision)
// ---------------------------------------------------------------------------

export interface ConfirmPreconditionsInput {
  expectedRevision?: string | null;
  currentRevision?: string | null;
  actorPrincipalId?: string | null;
  authorizedPrincipalIds?: readonly string[] | ReadonlySet<string> | null;
  expectedDigest?: string | null;
  currentDigest?: string | null;
  previewRevision?: string | null;
  previewDigest?: string | null;
  authorizationRevision?: string | null;
  currentAuthorizationRevision?: string | null;
}

export interface ConfirmPreconditionsSuccess {
  ok: true;
  valid: true;
}

export interface ConfirmPreconditionsFailure {
  ok: false;
  valid: false;
  code: GenericImpactErrorCode;
  reason: string;
  message: string;
  issues: GenericImpactIssue[];
  errors: GenericImpactIssue[];
}

export type ConfirmPreconditionsResult =
  | ConfirmPreconditionsSuccess
  | ConfirmPreconditionsFailure;

/**
 * Check, before commit, that the explicit expected revision still matches the
 * current revision and that the actor's permission was not revoked by a racing
 * authorization change. Permission is checked before staleness so a revoked
 * actor is blocked even when the preview is also stale.
 */
export function checkConfirmPreconditions(
  input: ConfirmPreconditionsInput,
): ConfirmPreconditionsResult {
  const issues: GenericImpactIssue[] = [];
  const expectedRevision = nonEmptyText(input.expectedRevision);
  const currentRevision = nonEmptyText(input.currentRevision);
  const actorPrincipalId = nonEmptyText(input.actorPrincipalId);
  const allowed = authorizedPrincipalSet(input.authorizedPrincipalIds);

  if (!expectedRevision) {
    issues.push(
      issue("missing_expected_revision", "expectedRevision", "expectedRevision is required"),
    );
  }

  if (!actorPrincipalId || !allowed || !allowed.has(actorPrincipalId)) {
    issues.push(
      issue(
        "permission_revoked",
        "actorPrincipalId",
        "actor is no longer authorized for this confirmation",
        !allowed ? "authorization_missing" : "actor_not_authorized",
      ),
    );
  }

  if (
    input.authorizationRevision !== undefined &&
    input.currentAuthorizationRevision !== undefined &&
    nonEmptyText(input.authorizationRevision) !== nonEmptyText(input.currentAuthorizationRevision)
  ) {
    issues.push(
      issue(
        "permission_revoked",
        "authorizationRevision",
        "authorization revision changed before commit",
        "authorization_changed",
      ),
    );
  }

  if (expectedRevision !== undefined) {
    if (!currentRevision) {
      issues.push(
        issue(
          "revision_conflict",
          "currentRevision",
          "current revision is missing before commit",
          "revision_missing",
        ),
      );
    } else if (expectedRevision !== currentRevision) {
      issues.push(
        issue(
          "revision_conflict",
          "currentRevision",
          "preview is stale: expectedRevision differs from currentRevision",
          "revision_changed",
        ),
      );
    }
    const previewRevision = nonEmptyText(input.previewRevision);
    if (previewRevision && previewRevision !== expectedRevision) {
      issues.push(
        issue(
          "revision_conflict",
          "previewRevision",
          "expectedRevision differs from the preview revision",
          "preview_stale",
        ),
      );
    }
    const expectedDigest = nonEmptyText(input.expectedDigest);
    if (expectedDigest) {
      const currentDigest = nonEmptyText(input.currentDigest);
      if (currentDigest && currentDigest !== expectedDigest) {
        issues.push(
          issue(
            "revision_conflict",
            "currentDigest",
            "expectedDigest differs from the current digest",
            "digest_changed",
          ),
        );
      }
      const previewDigest = nonEmptyText(input.previewDigest);
      if (previewDigest && previewDigest !== expectedDigest) {
        issues.push(
          issue(
            "revision_conflict",
            "previewDigest",
            "expectedDigest differs from the preview digest",
            "digest_changed",
          ),
        );
      }
    }
  }

  if (issues.length > 0) {
    const first = issues[0] as GenericImpactIssue;
    return {
      ok: false,
      valid: false,
      code: first.code,
      reason: first.reason ?? first.code,
      message: first.message,
      issues,
      errors: issues,
    };
  }
  return { ok: true, valid: true };
}

export interface ResolveImpactAuthorizedPrincipalsOptions {
  scopeId?: string | null;
  setting?: string | null;
  /** Local curator/owner principal ids always considered authorized. */
  curatorPrincipalIds?: readonly string[];
  /** Extra principal ids considered only when no matching setting policy exists. */
  fallbackPrincipalIds?: readonly string[];
  /** Fall back to registered human/curator principals when no matching policy setting exists. */
  registeredFallback?: boolean;
}

/**
 * Resolve the principal ids allowed to confirm an impact for a scope/setting.
 *
 * Precedence:
 *  1. the scope's persisted authority policy `decisionMakerPrincipalIds`
 *     (and optional `allowedSigners`), excluding any policy-revoked ids;
 *  2. explicitly supplied local curator/owner principal ids;
 *  3. when no matching setting policy exists, registered human/curator
 *     principals (never agents/services).
 */
export function resolveImpactAuthorizedPrincipalIds(
  engine: CortexEngine,
  options: ResolveImpactAuthorizedPrincipalsOptions = {},
): string[] {
  const out = new Set<string>();
  const revoked = new Set<string>();
  const scopeIdRaw = nonEmptyText(options.scopeId);
  let scope = scopeIdRaw !== undefined ? engine.getScope(scopeIdRaw) : undefined;
  if (!scope && scopeIdRaw !== undefined) {
    if (!scopeIdRaw.startsWith("scope:")) scope = engine.getScope(`scope:${scopeIdRaw}`);
    else scope = engine.getScope(scopeIdRaw.slice("scope:".length));
    if (!scope) scope = engine.getScope(scopeIdRaw);
  }
  const requestedSetting = nonEmptyText(options.setting);
  const now = engine.now();
  let settingPolicyFound = false;

  const noteRevoked = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    for (const entry of value) {
      const id = nonEmptyText(entry);
      if (id !== undefined) revoked.add(id);
    }
  };
  const noteAllowed = (value: unknown): void => {
    if (!Array.isArray(value)) return;
    for (const entry of value) {
      if (typeof entry === "string") {
        const id = nonEmptyText(entry);
        if (id !== undefined) out.add(id);
      } else if (isRecord(entry)) {
        const id = nonEmptyText(entry["principalId"]);
        if (id !== undefined) out.add(id);
      }
    }
  };

  for (const policy of scope?.resolutionPolicies ?? []) {
    if (!isRecord(policy)) continue;
    const effectiveFrom =
      typeof policy["effectiveFrom"] === "number" ? policy["effectiveFrom"] : undefined;
    const effectiveTo =
      typeof policy["effectiveTo"] === "number" ? policy["effectiveTo"] : undefined;
    if (effectiveFrom !== undefined && now < effectiveFrom) continue;
    if (effectiveTo !== undefined && now >= effectiveTo) continue;
    noteRevoked(policy["revokedSignerPrincipalIds"]);
    const rawSettings = Array.isArray(policy["settings"]) ? policy["settings"] : [];
    for (const rawRule of rawSettings) {
      if (!isRecord(rawRule)) continue;
      const ruleSetting = nonEmptyText(rawRule["setting"]);
      if (requestedSetting !== undefined && ruleSetting !== requestedSetting) continue;
      settingPolicyFound = true;
      noteRevoked(rawRule["revokedSignerPrincipalIds"]);
      noteRevoked(rawRule["revokedPrincipalIds"]);
      const makers = rawRule["decisionMakerPrincipalIds"];
      if (Array.isArray(makers)) {
        for (const maker of makers) {
          const id = nonEmptyText(maker);
          if (id !== undefined) out.add(id);
        }
      }
      noteAllowed(rawRule["allowedSigners"]);
      noteAllowed(rawRule["allowedSignerPrincipalIds"]);
    }
  }

  for (const id of options.curatorPrincipalIds ?? []) {
    const normalized = nonEmptyText(id);
    if (normalized !== undefined) out.add(normalized);
  }
  if (!settingPolicyFound) {
    for (const id of options.fallbackPrincipalIds ?? []) {
      const normalized = nonEmptyText(id);
      if (normalized !== undefined) out.add(normalized);
    }
    if (options.registeredFallback !== false) {
      for (const principal of engine.listPrincipals()) {
        if (principal.kind === "human" || principal.kind === "curator") {
          out.add(principal.principalId);
        }
      }
    }
  }
  for (const id of revoked) out.delete(id);
  return [...out];
}

// ---------------------------------------------------------------------------
// Engine wiring (strict generic preflight before preview/confirm)
// ---------------------------------------------------------------------------

export interface GenericImpactGuardFailure {
  ok: false;
  wrote: false;
  code: GenericImpactErrorCode | string;
  message: string;
  reason?: string;
  issues: GenericImpactIssue[];
  errors: GenericImpactIssue[];
  details?: Record<string, string>;
}

export interface GenericImpactPreviewGuardSuccess {
  ok: true;
  wrote: false;
  request: NormalizedGenericImpactRequest;
  preview: ImpactPreview;
  summary: GenericImpactSummary;
}

export type GenericImpactPreviewGuardResult =
  | GenericImpactPreviewGuardSuccess
  | GenericImpactGuardFailure;

export interface GenericImpactConfirmGuardOptions
  extends Omit<GenericImpactValidationContext, "preview"> {
  preview?: ImpactPreview | Record<string, unknown> | null;
  authorizedPrincipalIds?: readonly string[] | ReadonlySet<string> | null;
  currentRevision?: string | null;
  summaryContext?: GenericImpactSummaryContext;
}

export interface GenericImpactConfirmGuardSuccess {
  ok: true;
  wrote: true;
  request: NormalizedGenericImpactConfirmRequest;
  preview: ImpactPreview;
  summary: GenericImpactSummary;
  result: Extract<ImpactConfirmResult, { ok: true }>;
}

export type GenericImpactConfirmGuardResult =
  | GenericImpactConfirmGuardSuccess
  | GenericImpactGuardFailure;

/** Current revision expression matching the engine's impact preview revision. */
export function currentImpactRevisionForEngine(engine: CortexEngine, scopeId: string): string {
  try {
    const row = engine.writeGateway.get<{ maxSeq: number | null }>(
      `SELECT MAX(seq) AS maxSeq FROM (
         SELECT COALESCE(MAX(seq), 0) AS seq FROM evidence WHERE scope_id = ?
         UNION ALL SELECT COALESCE(MAX(seq), 0) FROM beliefs WHERE scope_id = ?
         UNION ALL SELECT COALESCE(MAX(seq), 0) FROM tombstones WHERE scope_id = ?
         UNION ALL SELECT COALESCE(MAX(seq), 0) FROM audit_log WHERE scope_id = ?
       )`,
      [scopeId, scopeId, scopeId, scopeId],
    );
    return `scope:${scopeId}@${Math.max(1, row?.maxSeq ?? 0)}`;
  } catch {
    return `scope:${scopeId}@1`;
  }
}

function validationFailureToGuardFailure(
  validation: GenericImpactValidationFailure,
): GenericImpactGuardFailure {
  return {
    ok: false,
    wrote: false,
    code: validation.code,
    message: validation.message,
    ...(validation.reason ? { reason: validation.reason } : {}),
    issues: validation.issues,
    errors: validation.errors,
    details: {
      reason: validation.reason ?? validation.code,
      fields: validation.fields.join(","),
    },
  };
}

function preconditionFailureToGuardFailure(
  failure: ConfirmPreconditionsFailure,
): GenericImpactGuardFailure {
  return {
    ok: false,
    wrote: false,
    code: failure.code,
    message: failure.message,
    reason: failure.reason,
    issues: failure.issues,
    errors: failure.errors,
    details: { reason: failure.reason },
  };
}

/**
 * Strict generic preview: validates all coordinates and the expected revision
 * against the live engine revision before invoking the engine preview.
 */
export function previewGenericImpactForEngine(
  engine: CortexEngine,
  input: unknown,
  signer?: PrincipalKeypair,
  context: GenericImpactValidationContext = {},
): GenericImpactPreviewGuardResult {
  const validation = validateGenericImpactPreviewRequest(input, context);
  if (!validation.ok) return validationFailureToGuardFailure(validation);
  const scopeId = validation.request.scopeId;
  const currentRevision = context.currentRevision ?? currentImpactRevisionForEngine(engine, scopeId);
  if (validation.request.expectedRevision !== currentRevision) {
    return {
      ok: false,
      wrote: false,
      code: "revision_conflict",
      reason: "revision_changed",
      message: "expectedRevision does not match the current engine revision",
      issues: [
        issue(
          "revision_conflict",
          "expectedRevision",
          "expectedRevision does not match the current engine revision",
          "revision_changed",
        ),
      ],
      errors: [
        issue(
          "revision_conflict",
          "expectedRevision",
          "expectedRevision does not match the current engine revision",
          "revision_changed",
        ),
      ],
      details: { reason: "revision_changed" },
    };
  }
  try {
    const preview = previewImpactForEngine(
      engine,
      validation.request as unknown as ImpactPreviewRequest,
      signer,
    );
    return {
      ok: true,
      wrote: false,
      request: validation.request,
      preview,
      summary: buildGenericImpactSummary(preview),
    };
  } catch (error) {
    if (error instanceof CortexError) {
      return {
        ok: false,
        wrote: false,
        code: error.code,
        message: error.message,
        issues: [issue("invalid_request", "request", error.message, error.code)],
        errors: [issue("invalid_request", "request", error.message, error.code)],
        details: { reason: error.code },
      };
    }
    throw error;
  }
}

/**
 * Strict generic confirmation: re-validates coordinates + expected revision,
 * checks permission/revision preconditions against the live engine revision
 * and delegates the governed commit to the engine only when both pass.
 */
export function confirmGenericImpactForEngine(
  engine: CortexEngine,
  input: unknown,
  signer?: PrincipalKeypair,
  options: GenericImpactConfirmGuardOptions = {},
): GenericImpactConfirmGuardResult {
  const record = isRecord(input) ? input : {};
  const { preview: optionPreview, ...optionContext } = options;
  const previewCandidate =
    optionPreview ??
    (isRecord(record["preview"]) ? (record["preview"] as Record<string, unknown>) : null);
  const previewRevision =
    options.previewRevision ??
    (isRecord(previewCandidate) ? nonEmptyText(previewCandidate["revision"]) : undefined);
  const previewDigest =
    options.previewDigest ??
    (isRecord(previewCandidate) ? nonEmptyText(previewCandidate["digest"]) : undefined);
  const validationContext: GenericImpactValidationContext = {
    ...optionContext,
    ...(previewCandidate ? { preview: previewCandidate as Record<string, unknown> } : {}),
    ...(previewRevision ? { previewRevision } : {}),
    ...(previewDigest ? { previewDigest } : {}),
  };
  const validation = validateGenericImpactConfirmRequest(input, validationContext);
  if (!validation.ok) return validationFailureToGuardFailure(validation);

  const request = validation.request;
  const currentRevision = options.currentRevision ?? currentImpactRevisionForEngine(engine, request.scopeId);
  const actorPrincipalId =
    options.actorPrincipalId ??
    request.actorId ??
    signer?.principalId ??
    null;
  const authorizedPrincipalIds =
    options.authorizedPrincipalIds ??
    (Array.isArray(request["authorizedPrincipalIds"])
      ? (request["authorizedPrincipalIds"] as unknown[]).filter(
          (entry): entry is string => typeof entry === "string",
        )
      : undefined);
  const preconditions = checkConfirmPreconditions({
    expectedRevision: request.expectedRevision,
    currentRevision,
    actorPrincipalId,
    authorizedPrincipalIds,
    ...(previewRevision ? { previewRevision } : {}),
    ...(previewDigest ? { previewDigest } : {}),
    ...(request.expectedDigest ? { expectedDigest: request.expectedDigest } : {}),
  });
  if (!preconditions.ok) return preconditionFailureToGuardFailure(preconditions);

  try {
    const result = confirmImpactForEngine(
      engine,
      request as unknown as ImpactPreviewRequest,
      signer,
    );
    if (!result.ok) {
      const stale = result.code === "impact.preview_stale";
      const code = stale ? "revision_conflict" : result.code;
      const reason = result.details?.["reason"] ?? (stale ? "revision_changed" : result.code);
      const guardIssues: GenericImpactIssue[] = [
        stale
          ? issue("revision_conflict", "expectedRevision", "preview is stale", reason)
          : issue("revision_conflict", "confirm", result.messageKey ?? result.code, result.code),
      ];
      return {
        ok: false,
        wrote: false,
        code,
        message: result.messageKey ?? result.code,
        reason,
        issues: guardIssues,
        errors: guardIssues,
        details: result.details,
      };
    }
    return {
      ok: true,
      wrote: true,
      request,
      preview: result.preview,
      summary: buildGenericImpactSummary(result.preview, options.summaryContext),
      result,
    };
  } catch (error) {
    if (error instanceof CortexError) {
      return {
        ok: false,
        wrote: false,
        code: error.code,
        message: error.message,
        issues: [issue("invalid_request", "confirm", error.message, error.code)],
        errors: [issue("invalid_request", "confirm", error.message, error.code)],
        details: { reason: error.code },
      };
    }
    throw error;
  }
}

/** Generic cancellation passthrough; cancellation never writes records. */
export function cancelGenericImpactForEngine(
  engine: CortexEngine,
  first: unknown,
  second?: unknown,
  third?: unknown,
): ImpactCancelResult {
  return cancelImpactPreviewForEngine(engine, first, second, third);
}

/** Convenience: summarize stale artifact rows returned by the engine. */
export function staleFlagIdsFromRows(rows: readonly ImpactStaleRow[]): string[] {
  return uniqueStrings(rows.map((row) => row.artifactId));
}

/** Convenience: summarize acknowledged receipt rows returned by the engine. */
export function acknowledgedReceiptsFromRows(
  rows: readonly ImpactSyncReceiptRecord[],
): Record<string, unknown>[] {
  return rows.map((row) => ({ ...row }));
}

/** Convenience: normalize a sync effect list to plain records. */
export function syncEffectsToRecords(
  effects: readonly ImpactSyncEffect[],
): Record<string, unknown>[] {
  return effects.map((effect) => ({ ...effect }));
}
