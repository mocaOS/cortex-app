/**
 * Typed tool failures.
 *
 * A Cortex tool error always carries a stable machine `code`, a human `reason`,
 * a `retryable` flag and structured `details`. Protocol-level failures are a
 * different layer; this module only normalises engine `CortexError`s onto the
 * published wire error union.
 */

import { CortexError } from "@mocaos/cortex-core";

export type ToolErrorCode =
  | "tombstone_blocked"
  | "citations_unresolved"
  | "cross_scope_parent"
  | "scope_unknown"
  | "scope_violation"
  | "scope_forbidden"
  | "authority_violation"
  | "integrity_downgrade_refused"
  | "claim_conflict"
  | "lease_expired"
  | "not_found"
  | "invalid_argument"
  | "conflict_unresolved"
  | "budget_exceeded"
  | "embedder_mismatch"
  | "equivocation"
  | "unsupported_action"
  | "internal_error";

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly reason: string;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;

  constructor(
    code: ToolErrorCode,
    reason: string,
    options: { retryable?: boolean; details?: Record<string, unknown> } = {},
  ) {
    super(`${code}: ${reason}`);
    this.name = "ToolError";
    this.code = code;
    this.reason = reason;
    this.retryable = options.retryable ?? false;
    this.details = options.details ?? {};
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      reason: this.reason,
      retryable: this.retryable,
      details: this.details,
    };
  }
}

/**
 * Citation-conformance cause taxonomy (docs/v2/22 §3, docs/v2/04 §3.7).
 * Every member maps to the single wire code `citations_unresolved` while
 * preserving the precise cause in `details.cause`.
 */
export const CITATION_CAUSE_CODES: readonly string[] = [
  "quote_not_found",
  "quote_not_verbatim",
  "parent_missing",
  "parent_cross_scope",
  "parent_retracted",
  "parent_mismatch",
];

const CITATION_CAUSE_SET: ReadonlySet<string> = new Set(CITATION_CAUSE_CODES);

function causeForCitationCode(code: string): string | undefined {
  if (CITATION_CAUSE_SET.has(code)) return code;
  if (code === "quote.not_found") return "quote_not_found";
  if (code === "derivation.unknown_parent" || code === "derivation.missing_parent") {
    return "parent_missing";
  }
  if (code === "derivation.parent_retracted" || code === "derivation.retracted_parent") {
    return "parent_retracted";
  }
  if (code === "derivation.cross_scope") return "parent_cross_scope";
  return undefined;
}

const CODE_MAP: Record<string, ToolErrorCode> = {
  tombstone_blocked: "tombstone_blocked",
  "scope.not_found": "scope_unknown",
  "scope_forbidden": "scope_forbidden",
  "scope.invalid_name": "invalid_argument",
  "scope.model_not_allowed": "scope_violation",
  "scope.endpoint_not_allowed": "scope_violation",
  "gateway.model_cannot_claim_human_authority": "authority_violation",
  "belief.missing_derivation": "invalid_argument",
  "belief.empty_claim_key": "invalid_argument",
  "belief.empty_content": "invalid_argument",
  "evidence.empty": "invalid_argument",
  "evidence.invalid_metadata": "invalid_argument",
  "forget.no_target": "invalid_argument",
  "forget.no_scope": "invalid_argument",
  "forget.evidence_not_found": "not_found",
  "forget.belief_not_found": "not_found",
  "forget.scope_mismatch": "scope_violation",
  "work_order.not_found": "not_found",
  "work_order.already_claimed": "claim_conflict",
  "work_order.not_lease_owner": "lease_expired",
  "work_order.stale_lease": "lease_expired",
  "work_order.not_creator": "authority_violation",
  "work_order.effect_conflict": "claim_conflict",
  "supersede.no_target": "invalid_argument",
  "supersede.not_later": "invalid_argument",
  "intent.invalid": "invalid_argument",
  "intent.invalid_ttl": "invalid_argument",
  "principal.invalid": "invalid_argument",
  "quote.not_found": "citations_unresolved",
  quote_not_found: "citations_unresolved",
  quote_not_verbatim: "citations_unresolved",
  parent_missing: "citations_unresolved",
  parent_cross_scope: "citations_unresolved",
  parent_retracted: "citations_unresolved",
  parent_mismatch: "citations_unresolved",
  "derivation.missing_parent": "citations_unresolved",
  "derivation.unknown_parent": "citations_unresolved",
  "derivation.cross_scope": "cross_scope_parent",
  "derivation.retracted_parent": "citations_unresolved",
  "derivation.parent_retracted": "citations_unresolved",
  "integrity.downgrade": "integrity_downgrade_refused",
  "conflict.unresolved": "conflict_unresolved",
};

export function toToolError(error: unknown): ToolError {
  if (error instanceof ToolError) return error;
  if (error instanceof CortexError) {
    const mapped = CODE_MAP[error.code];
    if (mapped) {
      const cause = causeForCitationCode(error.code);
      const details: Record<string, unknown> = {
        cortex_code: error.code,
        ...(cause !== undefined ? { cause } : {}),
        ...(error.details ?? {}),
      };
      if (mapped === "citations_unresolved" && typeof details["cause"] !== "string") {
        details["cause"] = cause ?? "quote_not_found";
      }
      return new ToolError(mapped, error.message.replace(/^[a-z_.]+:\s*/, ""), {
        details,
      });
    }
    if (error.code.startsWith("work_order.")) {
      return new ToolError("invalid_argument", error.message, {
        details: { cortex_code: error.code, ...(error.details ?? {}) },
      });
    }
    return new ToolError("invalid_argument", error.message, {
      details: { cortex_code: error.code, ...(error.details ?? {}) },
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  return new ToolError("internal_error", message, { retryable: true });
}
