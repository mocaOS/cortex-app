/**
 * Spec 28 §3A learning bindings shared by the embedded and HTTP SDK clients.
 *
 * Core owns validation, policy and revisions; REST exposes the same
 * operations. Both clients return the same normalized result shapes and raise
 * a typed `learning.unsupported` error when an older responder ignores the
 * operations or returns a payload without learning receipts.
 */

import {
  CortexError,
  validateLearningBatch,
  validateLearningProfile,
  type LearningAppendResult,
  type LearningBatch,
  type LearningProfile,
  type LearningPromotionInput,
  type LearningPromotionResult,
  type LearningReceipt,
  type ScopeRecord,
} from "@mocaos/cortex-core";

export interface ConfigureLearningOptions {
  /** Preview with zero writes; canonical Core option name. */
  dryRun?: boolean;
  /** Convenience alias for `dryRun`; conflicting values reject. */
  preview?: boolean;
  /** Compare-and-set guard on the current canonical profile revision. */
  expectedRevision?: string;
}

export interface ConfigureLearningResult {
  profile: LearningProfile;
  revision: string;
  changed: boolean;
  dryRun: boolean;
  scope?: ScopeRecord;
}

export function learningUnsupported(
  operation: string,
  details: Record<string, unknown> = {},
): CortexError {
  return new CortexError(
    "learning.unsupported",
    `learning extension is missing or unsupported for ${operation}`,
    { feature: "learning", reason: "missing_extension", operation, ...details },
  );
}

function invalidLearningResponse(operation: string, reason: string): CortexError {
  return new CortexError(
    "learning.invalid_response",
    `learning response is malformed for ${operation}: ${reason}`,
    { feature: "learning", operation, reason },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function normalizeConfigureLearningOptions(
  options: ConfigureLearningOptions | undefined,
): { dryRun?: boolean; expectedRevision?: string } {
  if (options === undefined) return {};
  if (!isRecord(options)) {
    throw new CortexError("invalid_request", "configureLearning options must be an object");
  }
  for (const key of Object.keys(options)) {
    if (key !== "dryRun" && key !== "preview" && key !== "expectedRevision") {
      throw new CortexError("invalid_request", `configureLearning has unknown option '${key}'`, {
        field: key,
      });
    }
  }
  if (options.dryRun !== undefined && typeof options.dryRun !== "boolean") {
    throw new CortexError("invalid_request", "configureLearning dryRun must be a boolean");
  }
  if (options.preview !== undefined && typeof options.preview !== "boolean") {
    throw new CortexError("invalid_request", "configureLearning preview must be a boolean");
  }
  if (options.dryRun !== undefined && options.preview !== undefined && options.dryRun !== options.preview) {
    throw new CortexError("invalid_request", "configureLearning dryRun and preview disagree");
  }
  if (options.expectedRevision !== undefined && typeof options.expectedRevision !== "string") {
    throw new CortexError("invalid_request", "configureLearning expectedRevision must be a string");
  }
  const dryRun = options.dryRun ?? options.preview;
  return {
    ...(dryRun !== undefined ? { dryRun } : {}),
    ...(options.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
  };
}

/** Local validate before sending; Core would reject these anyway. */
export function normalizeLearningProfile(profile: LearningProfile): LearningProfile {
  return validateLearningProfile(profile);
}

export function normalizeLearningBatch(batch: LearningBatch): LearningBatch {
  try {
    return validateLearningBatch(batch);
  } catch (error) {
    if (error instanceof CortexError) throw error;
    throw new CortexError("learning.invalid_envelope", "learning batch is invalid");
  }
}

export function normalizeLearningPromotion(input: LearningPromotionInput): LearningPromotionInput {
  if (!isRecord(input)) {
    throw new CortexError("learning.invalid", "promotion requires scopeId, sessionId, eventId, revision and consent");
  }
  return input;
}

export function parseConfigureLearningPayload(
  payload: unknown,
  operation: string,
  requestedDryRun: boolean,
): ConfigureLearningResult {
  const record = isRecord(payload) ? payload : undefined;
  const learning = record !== undefined && isRecord(record["learning"]) ? record["learning"] : undefined;
  const profileCandidate =
    (record !== undefined && record["profile"] !== undefined ? record["profile"] : undefined) ??
    (learning !== undefined ? learning["profile"] : undefined);
  const revisionCandidate =
    (record !== undefined && typeof record["revision"] === "string" ? record["revision"] : undefined) ??
    (learning !== undefined && typeof learning["revision"] === "string" ? learning["revision"] : undefined);
  const changedCandidate =
    (record !== undefined && typeof record["changed"] === "boolean" ? record["changed"] : undefined) ??
    (learning !== undefined && typeof learning["changed"] === "boolean" ? learning["changed"] : undefined);
  if (profileCandidate === undefined || revisionCandidate === undefined || changedCandidate === undefined) {
    throw learningUnsupported(operation, {
      missing: "learning_preview",
      ...(record !== undefined && isRecord(record["scope"]) ? { legacyScope: true } : {}),
    });
  }
  const profile = validateLearningProfile(profileCandidate);
  const rawDryRun =
    record?.["dry_run"] ?? record?.["dryRun"] ?? learning?.["dryRun"] ?? learning?.["dry_run"];
  const dryRun =
    typeof rawDryRun === "boolean" ? rawDryRun : requestedDryRun;
  const scope =
    record !== undefined && isRecord(record["scope"])
      ? (record["scope"] as unknown as ScopeRecord)
      : undefined;
  return {
    profile,
    revision: revisionCandidate,
    changed: changedCandidate,
    dryRun,
    ...(scope !== undefined ? { scope } : {}),
  };
}

export function parseAppendLearningPayload(payload: unknown): LearningAppendResult {
  const record = isRecord(payload) ? payload : undefined;
  const nested = record !== undefined && isRecord(record["result"]) ? record["result"] : undefined;
  const cursor =
    record !== undefined && typeof record["cursor"] === "number" ? record["cursor"] : nested?.["cursor"];
  const receipts =
    record !== undefined && Array.isArray(record["receipts"])
      ? record["receipts"]
      : nested !== undefined && Array.isArray(nested["receipts"])
        ? nested["receipts"]
        : undefined;
  if (
    typeof cursor !== "number" ||
    !Number.isSafeInteger(cursor) ||
    cursor < 0 ||
    !Array.isArray(receipts)
  ) {
    throw learningUnsupported("appendLearningEvents", { missing: "learning_append" });
  }
  const parsed: LearningReceipt[] = [];
  for (const receipt of receipts) {
    if (!isRecord(receipt) || typeof receipt["eventId"] !== "string" || typeof receipt["status"] !== "string") {
      throw invalidLearningResponse("appendLearningEvents", "receipts");
    }
    parsed.push({ ...(receipt as unknown as LearningReceipt) });
  }
  return { cursor, receipts: parsed };
}

export function parsePromoteLearningPayload(payload: unknown): LearningPromotionResult {
  const record = isRecord(payload) ? payload : undefined;
  const nested = record !== undefined && isRecord(record["result"]) ? record["result"] : undefined;
  const evidenceId =
    record !== undefined && typeof record["evidenceId"] === "string"
      ? record["evidenceId"]
      : nested?.["evidenceId"];
  const workOrderId =
    record !== undefined && typeof record["workOrderId"] === "string"
      ? record["workOrderId"]
      : nested?.["workOrderId"];
  const duplicate =
    record !== undefined && typeof record["duplicate"] === "boolean"
      ? record["duplicate"]
      : nested?.["duplicate"];
  if (
    typeof evidenceId !== "string" ||
    evidenceId.length === 0 ||
    typeof workOrderId !== "string" ||
    workOrderId.length === 0 ||
    typeof duplicate !== "boolean"
  ) {
    throw learningUnsupported("promoteLearningEvent", { missing: "learning_promotion" });
  }
  return { evidenceId, workOrderId, duplicate };
}

export function learningRequestBody(batch: LearningBatch): Record<string, unknown> {
  const normalized = normalizeLearningBatch(batch);
  return {
    scopeId: normalized.scopeId,
    sessionId: normalized.sessionId,
    consent: normalized.consent,
    purpose: "stage",
    events: normalized.events,
  };
}

export function learningPromoteBody(input: LearningPromotionInput): Record<string, unknown> {
  const normalized = normalizeLearningPromotion(input);
  return {
    scopeId: normalized.scopeId,
    sessionId: normalized.sessionId,
    eventId: normalized.eventId,
    revision: normalized.revision,
    consent: normalized.consent,
  };
}
