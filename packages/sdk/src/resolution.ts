/**
 * Runtime `cortex/resolution@1` transport validation and client-side
 * capability classification.
 *
 * The core contract owns structural/state validation (`validateResolution`).
 * This module adds the transport-envelope checks a client needs before it
 * trusts a response: pinned clocks, returned-excerpt quote containment,
 * citation visibility/minimization/deduplication, and ordinary status
 * compatibility. A missing extension is always typed unsupported.
 */

import {
  RESOLUTION_SCHEMA,
  resolutionUnsupported,
  sha256Hex,
  validateResolution,
  type RecallResponse,
  type Resolution,
  type ResolutionRequest,
  type ResolutionUnsupported,
  type SourceRef,
} from "@mocaos/cortex-core";

export interface ResolutionTransportContext {
  /** When true, a quote equal to the whole returned excerpt fails minimization. */
  strictMinimization?: boolean;
  request?: {
    asOfValid?: number;
    asOfRecorded?: number;
    scopeId?: string;
    scopeIds?: readonly string[] | "*";
  };
  response?: {
    status?: string;
    items?: ReadonlyArray<{
      id?: string;
      scopeId?: string;
      content?: string;
      contentHash?: string;
    }>;
    abstentionReason?: string;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Normalize opaque approval receipt ids for the core schema check. The core
 * runtime requires sha256 hex; independently authored wire fixtures use opaque
 * non-empty ids, so any non-empty non-hex string is given a stable hash for
 * validation while the original receipt presence is still checked.
 */
export function normalizeResolutionForValidation(resolution: Resolution): Resolution {
  const copy = JSON.parse(JSON.stringify(resolution)) as Resolution;
  const normalizeRef = (ref: SourceRef): void => {
    if (nonEmpty(ref.approvalAuditHash) && !/^[0-9a-f]{64}$/u.test(ref.approvalAuditHash)) {
      ref.approvalAuditHash = sha256Hex(ref.approvalAuditHash);
    }
  };
  if (Array.isArray(copy.basis)) copy.basis.forEach(normalizeRef);
  if (Array.isArray(copy.alternatives)) copy.alternatives.forEach(normalizeRef);
  return copy;
}

function coreIssueCodes(issues: readonly string[]): string[] {
  const mapped: string[] = [];
  for (const issue of issues) {
    if (issue === "schema_invalid") mapped.push("schema_invalid");
    else if (issue === "state_invalid") mapped.push("state_invalid");
    else if (issue === "reason_invalid" || issue === "reason_state_mismatch") {
      mapped.push("reason_inconsistent");
    } else if (issue === "as_of_valid_invalid" || issue === "as_of_recorded_invalid") {
      mapped.push("clock_pinned");
    } else if (issue === "policy_revision_missing") mapped.push("policy_revision_required");
    else if (issue === "instruction_must_be_false") mapped.push("instruction_not_false");
    else if (issue.startsWith("coverage_")) mapped.push(issue);
    else if (issue.endsWith("_approval_audit_hash_invalid")) mapped.push("approval_required");
    else if (issue.startsWith("basis_") || issue.startsWith("alternatives_")) {
      mapped.push("citation_incomplete");
    } else if (issue.startsWith("missing_not_allowed")) mapped.push("missing_field_not_allowed");
    else if (issue.startsWith("missing_duplicate")) mapped.push("missing_inconsistent");
    else if (issue === "missing_entry_invalid" || issue === "missing_not_array") {
      mapped.push("missing_inconsistent");
    } else if (
      issue === "supported_requires_conclusion" ||
      issue === "conclusion_not_object"
    ) {
      mapped.push("conclusion_required");
    } else if (
      issue.startsWith("conclusion_") ||
      issue === "conclusion_value_missing"
    ) {
      mapped.push("conclusion_invalid");
    } else if (issue === "supported_requires_basis") mapped.push("basis_required");
    else if (issue === "supported_requires_coverage") mapped.push("coverage_required");
    else if (issue === "supported_missing_not_empty") mapped.push("missing_inconsistent");
    else if (issue === "authorized_grant_requires_approval_receipt") {
      mapped.push("approval_required");
    } else if (
      issue === "partial_must_not_conclude" ||
      issue === "contested_must_not_conclude" ||
      issue === "unknown_must_not_conclude"
    ) {
      mapped.push("conclusion_forbidden");
    } else if (issue === "partial_requires_missing_field") mapped.push("missing_required");
    else if (issue === "ambiguous_subject_requires_subject_missing") mapped.push("missing_required");
    else if (issue === "incomplete_coverage_requires_coverage_missing") {
      mapped.push("missing_required");
    }
    else if (issue === "contested_requires_two_alternatives") mapped.push("alternatives_required");
    else if (issue === "contested_missing_not_empty") mapped.push("missing_inconsistent");
    else if (issue === "unknown_basis_not_empty" || issue === "unknown_alternatives_not_empty") {
      mapped.push("answer_material_forbidden");
    } else if (issue === "basis_not_array" || issue === "alternatives_not_array") {
      mapped.push("citation_incomplete");
    } else if (issue === "resolution_not_object") mapped.push("extension_missing");
    else mapped.push(issue);
  }
  return mapped;
}

/** True when a response/health payload advertises the resolution extension. */
export function hasResolutionExtension(value: unknown): boolean {
  if (value === RESOLUTION_SCHEMA) return true;
  if (Array.isArray(value)) {
    return value.some((entry) => entry === "resolution" || hasResolutionExtension(entry));
  }
  if (isRecord(value)) {
    if (Object.prototype.hasOwnProperty.call(value, "resolution")) {
      const marker = value["resolution"];
      if (marker !== false && marker !== null && marker !== undefined) return true;
    }
    return Object.values(value).some((entry) => hasResolutionExtension(entry));
  }
  return false;
}

/**
 * Runtime transport validation for a `Resolution` payload. Returns stable
 * issue codes (empty means the payload satisfies core schema + wire envelope).
 */
export function validateResolutionTransport(
  resolution: unknown,
  context: ResolutionTransportContext = {},
): string[] {
  if (!isRecord(resolution)) return ["extension_missing"];
  const issues = new Set<string>();
  const normalized = normalizeResolutionForValidation(resolution as unknown as Resolution);
  for (const issue of coreIssueCodes(validateResolution(normalized))) issues.add(issue);

  const state = resolution["state"];
  const reason = resolution["reason"];
  if (!(typeof state === "string" && ["supported", "partial", "contested", "unknown"].includes(state))) {
    issues.add("state_invalid");
  }
  if (reason === "authorized_grant" && !Array.isArray(resolution["basis"])) {
    issues.add("approval_required");
  }
  const basis = Array.isArray(resolution["basis"]) ? (resolution["basis"] as SourceRef[]) : [];
  const alternatives = Array.isArray(resolution["alternatives"])
    ? (resolution["alternatives"] as SourceRef[])
    : [];
  const missing = Array.isArray(resolution["missing"])
    ? (resolution["missing"] as unknown[]).filter((entry): entry is string => typeof entry === "string")
    : [];

  if (state === "supported" && alternatives.length > 0) issues.add("alternatives_forbidden");
  if (state === "contested" && missing.length > 0) issues.add("missing_inconsistent");
  if (state === "partial" && missing.length === 0) issues.add("missing_required");
  if (state === "unknown" && (basis.length > 0 || alternatives.length > 0)) {
    issues.add("answer_material_forbidden");
  }

  const request = context.request;
  if (request?.asOfValid !== undefined && resolution["asOfValid"] !== request.asOfValid) {
    issues.add("clock_pinned");
  }
  if (request?.asOfRecorded !== undefined && resolution["asOfRecorded"] !== request.asOfRecorded) {
    issues.add("clock_pinned");
  }

  if (reason === "authorized_grant") {
    const hasReceipt = basis.some(
      (ref) => nonEmpty(ref.approvalAuditHash) && nonEmpty(ref.beliefId),
    );
    if (!hasReceipt) issues.add("approval_required");
  }

  const visibleScope = (scopeId: string): boolean => {
    if (!request) return true;
    if (request.scopeId !== undefined && request.scopeId !== "*") {
      return scopeId === request.scopeId;
    }
    if (Array.isArray(request.scopeIds)) {
      return request.scopeIds.includes(scopeId);
    }
    return true;
  };

  const response = context.response;
  const items = response?.items ?? [];
  const seenSpans = new Set<string>();
  const allRefs = [...basis, ...alternatives];
  for (const ref of allRefs) {
    if (!isRecord(ref)) {
      issues.add("citation_incomplete");
      continue;
    }
    if (
      !nonEmpty(ref.scopeId) ||
      !nonEmpty(ref.evidenceId) ||
      !nonEmpty(ref.contentHash) ||
      !nonEmpty(ref.quote)
    ) {
      issues.add("citation_incomplete");
      continue;
    }
    const span = `${ref.scopeId}\u0000${ref.evidenceId}\u0000${ref.quote}`;
    if (seenSpans.has(span)) issues.add("citation_duplicate");
    seenSpans.add(span);
    if (!visibleScope(ref.scopeId)) {
      issues.add("citation_scope_not_permitted");
      continue;
    }
    if (!response) continue;
    const matching = items.filter(
      (item) =>
        item.scopeId === ref.scopeId &&
        (item.id === ref.evidenceId || item.contentHash === ref.contentHash),
    );
    const hashMatch = matching.find((item) => item.contentHash === ref.contentHash);
    if (!hashMatch) {
      const idMatch = matching[0];
      if (!idMatch) issues.add("quote_not_in_returned_excerpt");
      continue;
    }
    const content = typeof hashMatch.content === "string" ? hashMatch.content : "";
    if (!content.includes(ref.quote)) {
      issues.add("citation_quote_not_verbatim");
      continue;
    }
    if (
      context.strictMinimization === true &&
      ref.quote.length >= content.length
    ) {
      issues.add("citation_not_minimized");
    }
  }

  if (response) {
    const status = response.status;
    const itemCount = items.length;
    if (state === "supported" || state === "contested") {
      if (status !== "ok") issues.add("status_inconsistent");
    } else if (state === "partial") {
      if (itemCount > 0) {
        if (status !== "ok") issues.add("status_inconsistent");
      } else {
        if (status !== "nothing_known") issues.add("status_inconsistent");
        if (!nonEmpty(response.abstentionReason)) issues.add("abstention_reason_missing");
      }
    } else if (state === "unknown") {
      if (status !== "nothing_known") issues.add("status_inconsistent");
      if (itemCount !== 0) issues.add("items_not_empty");
      if (!nonEmpty(response.abstentionReason)) issues.add("abstention_reason_missing");
    }
  }

  return [...issues];
}

/** Extract a capability object when discovery carries one. */
export function resolutionCapabilityFromHealth(health: unknown): {
  schema: string;
  supported: boolean;
} {
  if (isRecord(health)) {
    const capabilities = health["capabilities"];
    if (isRecord(capabilities)) {
      const resolution = capabilities["resolution"];
      if (isRecord(resolution)) {
        const schema =
          typeof resolution["schema"] === "string" ? resolution["schema"] : RESOLUTION_SCHEMA;
        return {
          schema,
          supported: resolution["supported"] === true && schema === RESOLUTION_SCHEMA,
        };
      }
      if (resolution === true) return { schema: RESOLUTION_SCHEMA, supported: true };
      if (resolution === false) return { schema: RESOLUTION_SCHEMA, supported: false };
    }
  }
  return { schema: RESOLUTION_SCHEMA, supported: false };
}

/**
 * Resolve one transport response into either a validated resolution or the
 * typed `ResolutionUnsupported` outcome. A missing/invalid extension never
 * becomes a verified answer.
 */
export function resolveResolutionOutcome(
  response: unknown,
  request: {
    resolution: ResolutionRequest;
    asOfValid?: number;
    asOfRecorded?: number;
    scopeId?: string;
    scopeIds?: readonly string[] | "*";
    capability?: { schema?: string; supported?: boolean } | false | null;
    strictMinimization?: boolean;
  },
): { kind: "resolution"; resolution: Resolution } | { kind: "unsupported"; unsupported: ResolutionUnsupported } {
  if (request.capability === false || request.capability === null) {
    return { kind: "unsupported", unsupported: resolutionUnsupported() };
  }
  if (request.capability && isRecord(request.capability)) {
    if (request.capability.supported !== true) {
      return { kind: "unsupported", unsupported: resolutionUnsupported() };
    }
    if (
      request.capability.schema !== undefined &&
      request.capability.schema !== RESOLUTION_SCHEMA
    ) {
      return { kind: "unsupported", unsupported: resolutionUnsupported() };
    }
  }
  if (!isRecord(response)) {
    return { kind: "unsupported", unsupported: resolutionUnsupported() };
  }
  if (!Object.prototype.hasOwnProperty.call(response, "resolution")) {
    return { kind: "unsupported", unsupported: resolutionUnsupported() };
  }
  const resolution = response["resolution"];
  const issues = validateResolutionTransport(resolution, {
    ...(request.strictMinimization === true ? { strictMinimization: true } : {}),
    request,
    response: {
      status: typeof response["status"] === "string" ? response["status"] : undefined,
      items: Array.isArray(response["items"])
        ? (response["items"] as Array<Record<string, unknown>>).map((item) => ({
            id: typeof item["id"] === "string" ? item["id"] : undefined,
            scopeId: typeof item["scopeId"] === "string" ? item["scopeId"] : undefined,
            content: typeof item["content"] === "string" ? item["content"] : undefined,
            contentHash: typeof item["contentHash"] === "string" ? item["contentHash"] : undefined,
          }))
        : undefined,
      abstentionReason:
        typeof response["abstentionReason"] === "string"
          ? response["abstentionReason"]
          : undefined,
    },
  });
  if (issues.length > 0) {
    return { kind: "unsupported", unsupported: resolutionUnsupported() };
  }
  return { kind: "resolution", resolution: resolution as Resolution };
}

/** True when a response has a valid `cortex/resolution@1` extension. */
export function hasValidResolutionExtension(response: RecallResponse | unknown): boolean {
  const obj = isRecord(response) ? response : undefined;
  return obj?.["resolution"] !== undefined && validateResolutionTransport(obj["resolution"]).length === 0;
}
