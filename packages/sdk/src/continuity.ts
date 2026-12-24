/**
 * Client-side normalization for `cortex/continuity@1` HTTP responses.
 *
 * A legacy daemon that lacks the extension answers 404 or returns an old
 * capability payload. Both degrade to a typed `unsupported` outcome and can
 * never be mistaken for `ok`.
 */

import {
  CONTINUITY_SCHEMA,
  negotiateContinuityCapabilities,
  type ContinuityCapabilitiesOutcome,
  type ContinuityErrorCode,
  type ContinuityOutcome,
  type ContinuityUnsupportedReason,
} from "@mocaos/cortex-core";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeUnsupported(
  raw: Record<string, unknown>,
): Extract<ContinuityCapabilitiesOutcome, { status: "unsupported" }> {
  const rawReason = raw["reason"];
  const reason: ContinuityUnsupportedReason =
    rawReason === "older_daemon" ||
    rawReason === "schema_mismatch" ||
    rawReason === "missing_capability"
      ? rawReason
      : "older_daemon";
  const receivedSchema =
    typeof raw["receivedSchema"] === "string"
      ? raw["receivedSchema"]
      : typeof raw["schema"] === "string" && raw["schema"] !== CONTINUITY_SCHEMA
        ? raw["schema"]
        : undefined;
  return {
    status: "unsupported",
    reason,
    supportedSchema: CONTINUITY_SCHEMA,
    ...(receivedSchema !== undefined ? { receivedSchema } : {}),
  };
}

/** Negotiate one capabilities response, including `{status, capabilities}` envelopes. */
export function parseContinuityCapabilitiesResponse(
  raw: unknown,
): ContinuityCapabilitiesOutcome {
  if (!isRecord(raw)) return negotiateContinuityCapabilities(raw);
  if (raw["status"] === "unsupported") return normalizeUnsupported(raw);
  if (raw["status"] === "ok") {
    if (isRecord(raw["capabilities"])) {
      return negotiateContinuityCapabilities(raw["capabilities"]);
    }
    const { status: _status, success: _success, ...rest } = raw;
    return negotiateContinuityCapabilities(rest);
  }
  if (isRecord(raw["capabilities"])) {
    const negotiated = negotiateContinuityCapabilities(raw["capabilities"]);
    if (negotiated.status === "ok") return negotiated;
    return negotiated;
  }
  return negotiateContinuityCapabilities(raw);
}

/** Normalize one operation response (`{status:"ok",result}` or raw result). */
export function normalizeContinuityOutcome<T>(
  raw: unknown,
): ContinuityOutcome<T> {
  if (!isRecord(raw)) {
    if (raw === undefined || raw === null) {
      return {
        status: "unsupported",
        reason: "older_daemon",
        supportedSchema: CONTINUITY_SCHEMA,
      };
    }
    return { status: "ok", result: raw as T };
  }
  const status = raw["status"];
  if (status === "unsupported") return normalizeUnsupported(raw);
  if (status === "rejected") {
    const rawCode = raw["code"];
    const code = (
      typeof rawCode === "string" && rawCode.length > 0
        ? rawCode
        : "continuity.invalid_request"
    ) as ContinuityErrorCode;
    const message =
      typeof raw["message"] === "string" && raw["message"].length > 0
        ? raw["message"]
        : typeof raw["error"] === "string" && raw["error"].length > 0
          ? raw["error"]
          : "continuity request rejected";
    const retryable =
      typeof raw["retryable"] === "boolean"
        ? raw["retryable"]
        : code === "continuity.interrupted" || code === "continuity.not_delivered";
    const details = isRecord(raw["details"]) ? raw["details"] : undefined;
    return {
      status: "rejected",
      code,
      message,
      retryable,
      ...(details !== undefined ? { details } : {}),
    };
  }
  if (status === "ok") {
    if (Object.prototype.hasOwnProperty.call(raw, "result")) {
      return { status: "ok", result: raw["result"] as T };
    }
    const { status: _status, success: _success, ...rest } = raw;
    return { status: "ok", result: rest as T };
  }
  if (Object.prototype.hasOwnProperty.call(raw, "result")) {
    return { status: "ok", result: raw["result"] as T };
  }
  return { status: "ok", result: raw as T };
}

export function continuityUnsupportedOutcome<T>(
  reason: ContinuityUnsupportedReason = "older_daemon",
  receivedSchema?: string,
): ContinuityOutcome<T> {
  return {
    status: "unsupported",
    reason,
    supportedSchema: CONTINUITY_SCHEMA,
    ...(receivedSchema !== undefined ? { receivedSchema } : {}),
  };
}

export function continuityRejectedOutcome<T>(
  code: ContinuityErrorCode,
  message: string,
  retryable = false,
  details?: Record<string, unknown>,
): ContinuityOutcome<T> {
  return {
    status: "rejected",
    code,
    message,
    retryable,
    ...(details !== undefined ? { details } : {}),
  };
}
