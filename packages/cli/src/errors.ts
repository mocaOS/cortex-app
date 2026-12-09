/**
 * Uniform machine-readable failures for the CLI and the HTTP daemon.
 *
 * Every failure carries a stable `code`, a single-line `error` message and an
 * optional `details` object. The HTTP layer maps codes onto status codes in
 * one place so the CLI and the daemon can never disagree.
 */

import { CortexError } from "@mocaos/cortex-core";

export interface ErrorEnvelope {
  success: false;
  error: string;
  code: string;
  details?: Record<string, unknown>;
}

/** Caller error (bad flags, unknown subcommand). Exit code 2 on the CLI. */
export class UsageError extends Error {
  readonly code = "invalid_request";

  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

function isCortexError(error: unknown): error is CortexError {
  return error instanceof CortexError;
}

export function errorCode(error: unknown): string {
  if (isCortexError(error)) return error.code;
  if (error instanceof UsageError) return error.code;
  const candidate = (error as { code?: unknown } | null)?.code;
  if (typeof candidate === "string" && candidate.length > 0) return candidate;
  return "internal_error";
}

export function errorMessage(error: unknown): string {
  if (isCortexError(error)) {
    const prefix = `${error.code}: `;
    return error.message.startsWith(prefix) ? error.message.slice(prefix.length) : error.message;
  }
  if (error instanceof Error) return error.message;
  return String(error);
}

export function errorDetails(error: unknown): Record<string, unknown> | undefined {
  return isCortexError(error) ? error.details : undefined;
}

export function toErrorEnvelope(error: unknown): ErrorEnvelope {
  const details = errorDetails(error);
  return {
    success: false,
    error: errorMessage(error),
    code: errorCode(error),
    ...(details ? { details } : {}),
  };
}

/** Deterministic Cortex code → HTTP status mapping. */
export function httpStatusForCode(code: string): number {
  if (code === "unauthorized" || code === "invalid_api_key") return 401;
  if (code === "forbidden" || code === "insufficient_role" || code === "scope_forbidden") {
    return 403;
  }
  if (code === "payload_too_large") return 413;
  if (code === "method_not_allowed") return 405;
  if (code === "not_found") return 404;
  if (code === "internal_error") return 500;
  if (/^(invalid_|invalid_request$|invalid_json$)/u.test(code)) return 400;
  if (/\.(invalid|invalid_[a-z_]+|empty|empty_[a-z_]+|no_target|no_scope|invalid_name)$/u.test(code)) {
    return 400;
  }
  if (/^(approval\.|gateway\.|principal\.)/u.test(code)) return 403;
  if (/\.not_found$/u.test(code) || code === "quote_not_found") return 404;
  if (
    /^(tombstone_blocked|work_order\.already_claimed|work_order\.not_lease_owner|supersede\.|sync\.invalid_signature)/u.test(
      code,
    )
  ) {
    return 409;
  }
  return 422;
}
