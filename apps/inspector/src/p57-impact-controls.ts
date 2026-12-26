/**
 * Pure view-model and form-validation helpers for generic Inspector impact
 * controls (correction, revocation and retraction).
 *
 * No domain or demonstration strings are baked into requests or labels. A
 * form must supply its own scope, target, subject, setting, value/unit (where
 * applicable) and expected revision; omissions fail closed. The view model
 * exposes the full approval signer principal, the full payload hash, coverage
 * proof status, surviving independent support and the honest remote-replica
 * status for display.
 */

import {
  buildGenericImpactSummary,
  checkConfirmPreconditions,
  validateGenericImpactConfirmRequest,
  validateGenericImpactPreviewRequest,
  type GenericImpactConfirmValidation,
  type GenericImpactIssue,
  type GenericImpactPreviewValidation,
  type GenericImpactSummary,
  type GenericImpactValidationContext,
} from "@mocaos/cortex-core";

export type InspectorImpactMutationKind =
  | "correction"
  | "revocation"
  | "retraction"
  | "expiry"
  | "archiving"
  | "forget";

export interface GenericImpactFormInput {
  scopeId?: string;
  scope?: string;
  mutationKind?: InspectorImpactMutationKind | string;
  kind?: string;
  action?: string;
  previewId?: string;
  preview_id?: string;
  targetId?: string;
  target_id?: string;
  target?: string;
  evidenceId?: string;
  beliefId?: string;
  subject?: string;
  setting?: string;
  value?: string | number;
  unit?: string;
  expectedRevision?: string;
  expected_revision?: string;
  revision?: string;
  expectedDigest?: string;
  actorId?: string;
  actor?: string;
  authorization?: Record<string, unknown>;
  authorizedPrincipalIds?: readonly string[];
  reason?: string;
  validAt?: number;
  invalidAt?: number;
  [key: string]: unknown;
}

export type GenericImpactFormValidation =
  | (Extract<GenericImpactPreviewValidation, { ok: true }> & {
      formMutationKind: InspectorImpactMutationKind;
      mutationKind: string;
      issues: [];
      errors: [];
    })
  | (Extract<GenericImpactPreviewValidation, { ok: false }> & {
      formMutationKind: InspectorImpactMutationKind;
      mutationKind: string;
    });

export interface GenericImpactFormValidationOptions {
  mode?: "preview" | "confirm";
  currentRevision?: string;
  previewRevision?: string;
  previewDigest?: string;
  authorizedPrincipalIds?: readonly string[];
  actorPrincipalId?: string;
  requireValue?: boolean;
  requireUnit?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}

function pickText(...values: unknown[]): string | undefined {
  for (const value of values) {
    const found = text(value);
    if (found !== undefined) return found;
  }
  return undefined;
}

function inspectorMutationKind(value: unknown): InspectorImpactMutationKind {
  const raw = pickText(value)?.toLowerCase();
  if (raw === "retract" || raw === "retraction") return "retraction";
  if (raw === "revoke" || raw === "revocation") return "revocation";
  if (raw === "expire" || raw === "expiry") return "expiry";
  if (raw === "archive" || raw === "archiving") return "archiving";
  if (raw === "forget" || raw === "permanent_forget") return "forget";
  return "correction";
}

function formMutationKindOf(form: Record<string, unknown>): InspectorImpactMutationKind {
  return inspectorMutationKind(
    pickText(form["mutationKind"], form["kind"], form["action"]),
  );
}

function requestFromForm(
  form: Record<string, unknown>,
  kind: InspectorImpactMutationKind,
): Record<string, unknown> {
  const authorized = isRecord(form["authorization"]) ? form["authorization"] : undefined;
  const actorId = pickText(
    form["actorId"],
    form["actor"],
    authorized?.["actorId"],
    authorized?.["principalId"],
  );
  const targetId = pickText(
    form["targetId"],
    form["target_id"],
    form["target"],
    form["evidenceId"],
    form["beliefId"],
  );
  const value = text(form["value"]);
  const unit = text(form["unit"]);
  return {
    ...form,
    mutationKind: kind,
    ...(targetId ? { targetId, target: targetId } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(unit !== undefined ? { unit } : {}),
    ...(actorId ? { actorId } : {}),
  };
}

/** Validate a generic Inspector correction/revocation/retraction form. */
export function validateGenericImpactForm(
  input: unknown,
  options: GenericImpactFormValidationOptions = {},
): GenericImpactFormValidation {
  const form = isRecord(input)
    ? isRecord(input["form"])
      ? (input["form"] as Record<string, unknown>)
      : input
    : {};
  const formKind = formMutationKindOf(form);
  const request = requestFromForm(form, formKind);
  const mode = options.mode ?? (pickText(form["previewId"], form["preview_id"]) ? "confirm" : "preview");
  const context: GenericImpactValidationContext = {
    ...(options.currentRevision ? { currentRevision: options.currentRevision } : {}),
    ...(options.previewRevision ? { previewRevision: options.previewRevision } : {}),
    ...(options.previewDigest ? { previewDigest: options.previewDigest } : {}),
    ...(options.actorPrincipalId ? { actorPrincipalId: options.actorPrincipalId } : {}),
    ...(options.authorizedPrincipalIds !== undefined
      ? { authorizedPrincipalIds: options.authorizedPrincipalIds }
      : Array.isArray(form["authorizedPrincipalIds"])
        ? {
            authorizedPrincipalIds: (form["authorizedPrincipalIds"] as unknown[]).filter(
              (entry): entry is string => typeof entry === "string",
            ),
          }
        : {}),
    ...(options.requireValue !== undefined ? { requireValue: options.requireValue } : {}),
    ...(options.requireUnit !== undefined ? { requireUnit: options.requireUnit } : {}),
  };
  const result: GenericImpactPreviewValidation | GenericImpactConfirmValidation =
    mode === "confirm"
      ? validateGenericImpactConfirmRequest(request, context)
      : validateGenericImpactPreviewRequest(request, context);
  return {
    ...result,
    formMutationKind: formKind,
    mutationKind: formKind === "retraction" ? "revocation" : formKind,
  } as GenericImpactFormValidation;
}

/** Build the explicit preview wire payload from a form (no defaults added). */
export function buildGenericImpactPreviewPayload(form: unknown): Record<string, unknown> {
  const raw = isRecord(form) ? form : {};
  const formKind = formMutationKindOf(raw);
  const request = requestFromForm(raw, formKind);
  const validation = validateGenericImpactPreviewRequest(request);
  if (!validation.ok) {
    return {
      ...request,
      scopeId: pickText(request["scopeId"], request["scope"]),
      scope: pickText(request["scope"], request["scopeId"]),
      previewId: pickText(request["previewId"], request["preview_id"]),
      preview_id: pickText(request["preview_id"], request["previewId"]),
      expectedRevision: pickText(request["expectedRevision"], request["expected_revision"], request["revision"]),
      expectedDigest: pickText(request["expectedDigest"], request["expected_digest"]),
    };
  }
  return {
    ...validation.request,
    requestKind: formKind,
    previewId: pickText(raw["previewId"], raw["preview_id"]),
    preview_id: pickText(raw["preview_id"], raw["previewId"]),
  };
}

/** Build the explicit confirmation payload from a form plus optional preview. */
export function buildGenericImpactConfirmPayload(
  form: unknown,
  preview?: Record<string, unknown> | null,
): Record<string, unknown> {
  const raw = isRecord(form) ? form : {};
  const formKind = formMutationKindOf(raw);
  const request = requestFromForm(raw, formKind);
  const previewId = pickText(
    raw["previewId"],
    raw["preview_id"],
    isRecord(preview) ? preview["previewId"] : undefined,
  );
  return {
    ...request,
    ...(previewId ? { previewId, preview_id: previewId } : {}),
    requestKind: formKind,
    expectedRevision: pickText(raw["expectedRevision"], raw["expected_revision"], raw["revision"]),
    expectedDigest: pickText(
      raw["expectedDigest"],
      raw["expected_digest"],
      isRecord(preview) ? preview["digest"] : undefined,
    ),
  };
}

export interface GenericImpactCoverageProofInput {
  status?: string;
  state?: string;
  verified?: boolean;
  complete?: boolean;
  method?: string;
  revision?: string;
  missing?: readonly string[];
  authorized?: boolean;
  [key: string]: unknown;
}

export type GenericCoverageProofStatus =
  | "verified"
  | "partial"
  | "missing"
  | "stale"
  | "unverified";

export interface GenericCoverageProofView {
  status: GenericCoverageProofStatus;
  verified: boolean;
  method: string;
  revision: string;
  missing: string[];
  detail: string;
}

export interface GenericApprovalView {
  present: boolean;
  signerPrincipalId: string;
  signerKind: string;
  payloadHash: string;
  auditHash: string;
  approvedAt?: number;
  verified: boolean;
}

export interface GenericImpactControlInput {
  form?: GenericImpactFormInput;
  projection?: unknown;
  preview?: unknown;
  approval?: Record<string, unknown> | GenericApprovalView | null;
  coverageProof?: GenericImpactCoverageProofInput | Record<string, unknown> | null;
  resolution?: Record<string, unknown> | null;
  repairPaused?: boolean;
  staleArtifacts?: unknown;
  stalePendingRepair?: unknown;
  pendingRepair?: unknown;
  authorizedPrincipalIds?: readonly string[];
  currentRevision?: string;
  previewRevision?: string;
  previewDigest?: string;
  actorPrincipalId?: string;
  mode?: "preview" | "confirm";
  survivingSupport?: readonly string[];
  [key: string]: unknown;
}

export interface GenericImpactControlViewModel {
  scopeId: string;
  mutationKind: InspectorImpactMutationKind;
  requestMutationKind: string;
  previewId?: string;
  targetId: string;
  subject: string;
  setting: string;
  value: string;
  unit: string;
  valueWithUnit: string;
  expectedRevision: string;
  expectedDigest?: string;
  formValid: boolean;
  canSubmit: boolean;
  confirmEnabled: boolean;
  cancelEnabled: boolean;
  code?: GenericImpactIssue["code"];
  errors: GenericImpactIssue[];
  issues: GenericImpactIssue[];
  approval: GenericApprovalView;
  approvalSigner: string;
  approvalSignerKind: string;
  payloadHash: string;
  auditHash: string;
  coverageProof: GenericCoverageProofView;
  coverageProofStatus: GenericCoverageProofStatus;
  summary: GenericImpactSummary;
  survivingSupport: string[];
  independentlySurvivingSupport: string[];
  affectedBeliefs: string[];
  affectedPages: string[];
  affectedSkills: string[];
  repairPaused: boolean;
  pausedRepairStaleFlags: string[];
  stalePendingRepair: string[];
  remoteReplicaStatus: GenericImpactSummary["remoteReplicaStatus"];
  remoteReplicaMode: GenericImpactSummary["remoteReplicaMode"];
  acknowledgedPeerReceipts: Array<Record<string, unknown>>;
  lines: string[];
}

function normalizeCoverageStatus(
  raw: Record<string, unknown> | null,
  resolution: Record<string, unknown> | null,
): GenericCoverageProofStatus {
  if (raw) {
    const explicit = pickText(
      raw["status"],
      raw["proofStatus"],
      raw["proof_status"],
      raw["state"],
    )?.toLowerCase();
    const explicitVerified = raw["verified"] === true;
    const explicitComplete = raw["complete"] === true;
    const authorized = raw["authorized"];
    const missing = Array.isArray(raw["missing"]) ? raw["missing"] : [];
    if (explicit) {
      if (
        explicit === "verified" ||
        explicit === "complete" ||
        explicit === "complete_register" ||
        explicit === "supported" ||
        explicit === "valid" ||
        explicit === "ok"
      ) {
        return authorized === false || missing.length > 0 ? "partial" : "verified";
      }
      if (explicit === "partial" || explicit === "incomplete" || explicit === "degraded") {
        return "partial";
      }
      if (explicit === "stale" || explicit === "expired") return "stale";
      if (
        explicit === "missing" ||
        explicit === "none" ||
        explicit === "absent" ||
        explicit === "unsupported" ||
        explicit === "unavailable"
      ) {
        return "missing";
      }
    }
    if (explicitVerified || explicitComplete) {
      if (authorized === false || missing.length > 0) return "partial";
      return "verified";
    }
    if (authorized === false) return "missing";
    if (pickText(raw["method"]) && pickText(raw["revision"])) {
      return missing.length > 0 ? "partial" : "verified";
    }
    if (missing.length > 0) return "partial";
  }
  if (resolution) {
    const state = pickText(resolution["state"], resolution["status"])?.toLowerCase();
    const coverage = isRecord(resolution["coverage"]) ? resolution["coverage"] : null;
    if (state === "supported") {
      return coverage && pickText(coverage["method"]) && pickText(coverage["revision"])
        ? "verified"
        : "unverified";
    }
    if (state === "partial" || state === "contested" || state === "conflict") return "partial";
    if (
      state === "incomplete_coverage" ||
      state === "missing_support" ||
      state === "missing" ||
      state === "unsupported"
    ) {
      return "missing";
    }
    if (coverage) {
      return pickText(coverage["method"]) && pickText(coverage["revision"])
        ? "verified"
        : "partial";
    }
  }
  return "unverified";
}

function coverageProofView(
  rawInput: Record<string, unknown> | null,
  resolutionInput: Record<string, unknown> | null,
): GenericCoverageProofView {
  const raw = rawInput
    ? isRecord(rawInput["coverageProof"])
      ? (rawInput["coverageProof"] as Record<string, unknown>)
      : rawInput
    : null;
  const resolution = resolutionInput
    ? isRecord(resolutionInput["resolution"])
      ? (resolutionInput["resolution"] as Record<string, unknown>)
      : resolutionInput
    : null;
  const coverageNode =
    (raw && isRecord(raw["coverage"]) ? raw["coverage"] : null) ??
    (resolution && isRecord(resolution["coverage"]) ? resolution["coverage"] : null);
  const status = normalizeCoverageStatus(raw, resolution);
  const method =
    pickText(raw?.["method"], coverageNode?.["method"]) ?? "";
  const revision =
    pickText(raw?.["revision"], coverageNode?.["revision"], resolution?.["policyRevision"]) ?? "";
  const missing = [
    ...(Array.isArray(raw?.["missing"]) ? (raw?.["missing"] as unknown[]) : []),
    ...(Array.isArray(resolution?.["missing"]) ? (resolution?.["missing"] as unknown[]) : []),
  ]
    .map((entry) => text(entry))
    .filter((entry): entry is string => entry !== undefined);
  const uniqueMissing = [...new Set(missing)];
  const detailParts: string[] = [status];
  if (method) detailParts.push(method);
  if (revision) detailParts.push(revision);
  if (uniqueMissing.length > 0) detailParts.push(`missing:${uniqueMissing.join(",")}`);
  return {
    status,
    verified: status === "verified",
    method,
    revision,
    missing: uniqueMissing,
    detail: detailParts.join(" "),
  };
}

function approvalView(
  inputRecord: Record<string, unknown>,
  projection: Record<string, unknown>,
  form: Record<string, unknown>,
): GenericApprovalView {
  const explicit = inputRecord["approval"];
  const candidate =
    (isRecord(explicit) ? explicit : undefined) ??
    (isRecord(projection["approval"]) ? projection["approval"] : undefined) ??
    (isRecord(projection["approvalInfo"]) ? projection["approvalInfo"] : undefined) ??
    (isRecord(form["approval"]) ? form["approval"] : undefined);
  const signer = candidate && isRecord(candidate["signer"]) ? candidate["signer"] : {};
  const signerPrincipalId =
    pickText(
      candidate?.["approverId"],
      candidate?.["approver_id"],
      candidate?.["approvedBy"],
      candidate?.["actorId"],
      signer["principalId"],
      signer["id"],
      inputRecord["approvalSigner"],
      form["approverId"],
      projection["approverId"],
    ) ?? "";
  const signerKind =
    pickText(
      candidate?.["approverKind"],
      candidate?.["approver_kind"],
      signer["kind"],
      inputRecord["approvalSignerKind"],
      form["approverKind"],
    ) ?? "";
  const payloadHash =
    pickText(
      candidate?.["payloadHash"],
      candidate?.["payload_hash"],
      inputRecord["payloadHash"],
      form["payloadHash"],
      projection["payloadHash"],
    ) ?? "";
  const auditHash =
    pickText(
      candidate?.["auditHash"],
      candidate?.["audit_hash"],
      inputRecord["auditHash"],
      form["auditHash"],
      projection["auditHash"],
    ) ?? "";
  const approvedAtRaw =
    candidate?.["approvedAt"] !== undefined
      ? candidate?.["approvedAt"]
      : candidate?.["approved_at"] !== undefined
        ? candidate?.["approved_at"]
        : inputRecord["approvedAt"];
  const approvedAt =
    typeof approvedAtRaw === "number" && Number.isFinite(approvedAtRaw)
      ? approvedAtRaw
      : undefined;
  const verified =
    (candidate && candidate["verified"] === true) ||
    (candidate && candidate["fromAudit"] === true) ||
    Boolean(payloadHash && auditHash) ||
    Boolean(explicit && signerPrincipalId);
  return {
    present: Boolean(candidate) || Boolean(signerPrincipalId),
    signerPrincipalId,
    signerKind,
    payloadHash,
    auditHash,
    ...(approvedAt !== undefined ? { approvedAt } : {}),
    verified,
  };
}

/**
 * Build a generic Inspector impact view model from a form plus optional
 * preview/projection. Pure: the inputs are never mutated.
 */
export function buildGenericImpactFormViewModel(
  input: GenericImpactControlInput | GenericImpactFormInput,
  projectionOverride?: unknown,
  options: {
    mode?: "preview" | "confirm";
    currentRevision?: string;
    previewRevision?: string;
    previewDigest?: string;
    authorizedPrincipalIds?: readonly string[];
    actorPrincipalId?: string;
    coverageProof?: Record<string, unknown> | null;
    repairPaused?: boolean;
    staleArtifacts?: unknown;
  } = {},
): GenericImpactControlViewModel {
  const inputRecord = isRecord(input) ? input : {};
  const formRecord = isRecord(inputRecord["form"])
    ? (inputRecord["form"] as Record<string, unknown>)
    : inputRecord;
  const formKind = formMutationKindOf(formRecord);
  const projectionInput =
    projectionOverride ??
    inputRecord["projection"] ??
    inputRecord["preview"] ??
    null;
  const projectionRecord = isRecord(projectionInput) ? projectionInput : {};
  const resolutionRecord = isRecord(inputRecord["resolution"])
    ? (inputRecord["resolution"] as Record<string, unknown>)
    : isRecord(projectionRecord["resolution"])
      ? (projectionRecord["resolution"] as Record<string, unknown>)
      : null;
  const coverageRaw = isRecord(inputRecord["coverageProof"])
    ? (inputRecord["coverageProof"] as Record<string, unknown>)
    : isRecord(options.coverageProof)
      ? options.coverageProof
      : isRecord(projectionRecord["coverageProof"])
        ? (projectionRecord["coverageProof"] as Record<string, unknown>)
        : resolutionRecord;

  const inputMode =
    inputRecord["mode"] === "confirm"
      ? "confirm"
      : inputRecord["mode"] === "preview"
        ? "preview"
        : undefined;
  const formValidation = validateGenericImpactForm(formRecord, {
    mode:
      options.mode ??
      inputMode ??
      (pickText(formRecord["previewId"], formRecord["preview_id"]) ? "confirm" : "preview"),
    currentRevision:
      options.currentRevision ??
      pickText(inputRecord["currentRevision"]) ??
      pickText(inputRecord["previewRevision"]),
    previewRevision:
      options.previewRevision ??
      pickText(projectionRecord["revision"], inputRecord["previewRevision"]),
    previewDigest:
      options.previewDigest ??
      pickText(projectionRecord["digest"], inputRecord["previewDigest"]),
    authorizedPrincipalIds:
      options.authorizedPrincipalIds ??
      (Array.isArray(inputRecord["authorizedPrincipalIds"])
        ? (inputRecord["authorizedPrincipalIds"] as string[])
        : undefined),
    actorPrincipalId:
      options.actorPrincipalId ?? pickText(inputRecord["actorPrincipalId"]),
    ...(inputRecord["requireValue"] === false ? { requireValue: false } : {}),
    ...(inputRecord["requireUnit"] === false ? { requireUnit: false } : {}),
  });

  const repairPaused =
    options.repairPaused === true ||
    inputRecord["repairPaused"] === true ||
    projectionRecord["repairPaused"] === true;
  const staleArtifacts = options.staleArtifacts ?? inputRecord["staleArtifacts"];
  const summary = buildGenericImpactSummary(projectionRecord, {
    repairPaused,
    ...(staleArtifacts !== undefined ? { staleArtifacts } : {}),
    ...(inputRecord["stalePendingRepair"] !== undefined
      ? { stalePendingRepair: inputRecord["stalePendingRepair"] }
      : {}),
    ...(inputRecord["pendingRepair"] !== undefined
      ? { pendingRepair: inputRecord["pendingRepair"] }
      : {}),
    ...(coverageRaw ? { coverageProof: coverageRaw } : {}),
  });

  const explicitSurviving = Array.isArray(inputRecord["survivingSupport"])
    ? (inputRecord["survivingSupport"] as unknown[])
        .map((entry) => text(entry))
        .filter((entry): entry is string => entry !== undefined)
    : [];
  const survivingSupport = [
    ...new Set([...summary.survivingSupport, ...explicitSurviving]),
  ];
  const independentlySurvivingSupport = [
    ...new Set([...summary.independentlySurvivingSupport, ...explicitSurviving]),
  ];

  const approval = approvalView(inputRecord, projectionRecord, formRecord);
  const coverageProof = coverageProofView(coverageRaw ?? null, resolutionRecord);
  const scopeId = pickText(
    formRecord["scopeId"],
    formRecord["scope"],
    isRecord(formRecord["authorization"]) ? formRecord["authorization"]["scopeId"] : undefined,
    projectionRecord["scopeId"],
  ) ?? "";
  const targetId = pickText(
    formRecord["targetId"],
    formRecord["target_id"],
    formRecord["target"],
    formRecord["evidenceId"],
    formRecord["beliefId"],
    projectionRecord["targetId"],
  ) ?? "";
  const subject = pickText(formRecord["subject"], projectionRecord["subject"]) ?? "";
  const setting = pickText(formRecord["setting"], projectionRecord["setting"]) ?? "";
  const value = text(formRecord["value"]) ?? "";
  const unit = text(formRecord["unit"]) ?? "";
  const valueWithUnit = value && unit ? `${value} ${unit}` : value || unit;
  const expectedRevision =
    pickText(
      formRecord["expectedRevision"],
      formRecord["expected_revision"],
      formRecord["revision"],
      projectionRecord["revision"],
    ) ?? "";
  const expectedDigest = pickText(
    formRecord["expectedDigest"],
    formRecord["expected_digest"],
    projectionRecord["digest"],
  );
  const previewId = pickText(
    formRecord["previewId"],
    formRecord["preview_id"],
    projectionRecord["previewId"],
  );

  const requestMutationKind = formKind === "retraction" ? "revocation" : formKind;
  const signerLine = approval.signerPrincipalId
    ? `${approval.signerPrincipalId}${approval.signerKind ? ` (${approval.signerKind})` : ""}`
    : "(none)";
  const hashLine = approval.payloadHash || "(missing)";
  const survivingLine = survivingSupport.length > 0 ? survivingSupport.join(", ") : "(none)";
  const remoteMode = summary.remoteReplicaMode;
  const lines = [
    `Scope: ${scopeId || "(missing)"}`,
    `Target: ${targetId || "(missing)"}`,
    `Subject: ${subject || "(missing)"}`,
    `Setting: ${setting || "(missing)"}`,
    ...(requestMutationKind === "correction"
      ? [`Value: ${valueWithUnit || "(missing)"}`]
      : []),
    `Expected revision: ${expectedRevision || "(missing)"}`,
    `Approval signer: ${signerLine}`,
    `Payload hash: ${hashLine}`,
    `Coverage proof: ${coverageProof.detail}`,
    `Surviving support: ${survivingLine}`,
    `Remote replica: ${remoteMode}`,
    ...(summary.pausedRepairStaleFlags.length > 0
      ? [`Paused repair stale: ${summary.pausedRepairStaleFlags.join(", ")}`]
      : []),
  ];

  return {
    scopeId,
    mutationKind: formKind,
    requestMutationKind,
    ...(previewId ? { previewId } : {}),
    targetId,
    subject,
    setting,
    value,
    unit,
    valueWithUnit,
    expectedRevision,
    ...(expectedDigest ? { expectedDigest } : {}),
    formValid: formValidation.ok,
    canSubmit: formValidation.ok,
    confirmEnabled: formValidation.ok,
    cancelEnabled: true,
    ...(formValidation.ok ? {} : { code: formValidation.code }),
    errors: formValidation.errors,
    issues: formValidation.issues,
    approval,
    approvalSigner: approval.signerPrincipalId,
    approvalSignerKind: approval.signerKind,
    payloadHash: approval.payloadHash,
    auditHash: approval.auditHash,
    coverageProof,
    coverageProofStatus: coverageProof.status,
    summary,
    survivingSupport,
    independentlySurvivingSupport,
    affectedBeliefs: summary.affectedBeliefs,
    affectedPages: summary.affectedPages,
    affectedSkills: summary.affectedSkills,
    repairPaused: summary.repairPaused,
    pausedRepairStaleFlags: summary.pausedRepairStaleFlags,
    stalePendingRepair: summary.stalePendingRepair,
    remoteReplicaStatus: summary.remoteReplicaStatus,
    remoteReplicaMode: summary.remoteReplicaMode,
    acknowledgedPeerReceipts: summary.acknowledgedPeerReceipts,
    lines,
  };
}

/** Alias for consumers that name the seam after controls. */
export const buildGenericImpactControlViewModel = buildGenericImpactFormViewModel;
export const buildGenericImpactViewModel = buildGenericImpactFormViewModel;
export const buildImpactFormViewModel = buildGenericImpactFormViewModel;
export const validateImpactForm = validateGenericImpactForm;
export const buildImpactPreviewPayload = buildGenericImpactPreviewPayload;
export const buildImpactConfirmPayload = buildGenericImpactConfirmPayload;

/** Check confirmation preconditions using the same pure core guard. */
export const checkGenericImpactConfirmPreconditions = checkConfirmPreconditions;

/** Re-exported summary types/helpers for Inspector consumers. */
export type {
  GenericImpactIssue,
  GenericImpactSummary,
} from "@mocaos/cortex-core";
