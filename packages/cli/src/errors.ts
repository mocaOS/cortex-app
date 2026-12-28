/**
 * Uniform machine-readable failures for the CLI and the HTTP daemon.
 *
 * Every failure carries a stable `code`, a single-line `error` message and an
 * optional `details` object. The HTTP layer maps codes onto status codes in
 * one place so the CLI and the daemon can never disagree.
 */

import { CortexError } from "@mocaos/cortex-core";
import { GitForgeError } from "@mocaos/cortex-feeders";

/** Plain-language forge diagnosis attached to a failure (`explainGitError`). */
export interface ExplainedError {
  title: string;
  fix: string;
  raw: string;
}

export interface ErrorEnvelope {
  success: false;
  error: string;
  code: string;
  details?: Record<string, unknown>;
  /**
   * Present when the failure came from a git forge (or carried a pre-computed
   * diagnosis): a one-line title, a concrete fix and the scrubbed raw detail.
   */
  explained?: ExplainedError;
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

function isExplained(value: unknown): value is ExplainedError {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<ExplainedError>;
  return (
    typeof candidate.title === "string" &&
    typeof candidate.fix === "string" &&
    typeof candidate.raw === "string"
  );
}

/**
 * Remove every credential shape a forge diagnosis could echo: `Authorization`
 * headers, bare bearer/token credentials, query-string tokens and URL userinfo.
 */
function scrubExplainedText(text: string): string {
  return String(text ?? "")
    .replace(/(authorization:\s*(?:basic|bearer|token)\s+)[^\s"',;]+/gi, "$1***")
    .replace(/(\bbearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1***")
    .replace(/(\btoken\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1***")
    .replace(/([?&](?:access_)?token=)[^&\s]+/gi, "$1***")
    .replace(/(https?:\/\/)[^/@\s]+@/gi, "$1");
}

function sanitizeExplained(explained: ExplainedError): ExplainedError {
  return {
    title: scrubExplainedText(explained.title),
    fix: scrubExplainedText(explained.fix),
    raw: scrubExplainedText(explained.raw),
  };
}

/**
 * The forge diagnosis carried by a failure, if any.
 *
 * A `GitForgeError` always carries one; a plain error may carry it directly or
 * inside `details.explained` (for example a scrubbed `git_sync_failed` that the
 * daemon re-raises). The text is scrubbed again here so no token can travel
 * through an envelope.
 */
export function explainedError(error: unknown): ExplainedError | undefined {
  if (error instanceof GitForgeError) return sanitizeExplained(error.explained);
  const direct = (error as { explained?: unknown } | null | undefined)?.explained;
  if (isExplained(direct)) return sanitizeExplained(direct);
  const fromDetails = errorDetails(error)?.["explained"];
  if (isExplained(fromDetails)) return sanitizeExplained(fromDetails);
  return undefined;
}

export function toErrorEnvelope(error: unknown): ErrorEnvelope {
  const details = errorDetails(error);
  const explained = explainedError(error);
  return {
    success: false,
    error: errorMessage(error),
    code: errorCode(error),
    ...(details ? { details } : {}),
    ...(explained ? { explained } : {}),
  };
}

/** Deterministic Cortex code → HTTP status mapping. */
export function httpStatusForCode(code: string): number {
  if (code === "unauthorized" || code === "invalid_api_key") return 401;
  if (code === "forbidden" || code === "insufficient_role" || code === "scope_forbidden") {
    return 403;
  }
  // A rejected upstream forge PAT is a *credential* failure, never a session
  // logout: the browser/session caller keeps the 403 and re-enters the token.
  if (code === "forge_auth_failed") return 403;
  if (code === "payload_too_large") return 413;
  // The bytes were understood by nobody: a plain `.zip`, a legacy binary
  // `.doc`/`.xls` or a renamed non-raster. `415` is the honest answer (the
  // media type is unsupported), never a `422` that blames the payload.
  if (code === "unsupported_format") return 415;
  // Vision is an optional role: `503` says "configure/enable it", never "your
  // request was wrong" (that would be `422`). `vision_unavailable` is the
  // provider's own verdict, `vision_unconfigured` the operator's missing role.
  if (code === "vision_unconfigured" || code === "vision_unavailable") return 503;
  // A PDF the runtime understood but could not read: scanned, CID-garbled or
  // otherwise text-free is a caller-visible `422` (the payload is real, its text
  // is not), while a crashed `pdftotext` extractor is an upstream `502`. Both
  // codes are typed by the parser, so ingest reports them instead of a bare
  // `evidence.empty`.
  if (code === "pdf.no_extractable_text") return 422;
  if (code === "pdf.pdftotext_failed") return 502;
  if (code === "method_not_allowed") return 405;
  if (code === "not_found") return 404;
  if (code === "scope.ambiguous_private") return 409;
  if (code === "internal_error") return 500;
  // Upstream forges/connectors answered, but with a server-side failure.
  if (
    code === "git_sync_failed" ||
    code === "connector_sync_failed" ||
    code === "forge_unreachable"
  ) {
    return 502;
  }
  if (code === "conflict" || code === "git_sync_conflict" || code === "aborted") return 409;
  // Wave 53 impact preview / governed submit typed errors.
  if (code === "impact.preview_stale" || code === "impact.preview_cancelled" || code === "impact.preview_already_submitted") {
    return 409;
  }
  if (code === "impact.preview_forbidden" || code === "impact.preview_scope_mismatch") return 403;
  if (code === "impact.register_unavailable") return 503;
  // Wave 54 continuity lifecycle outcomes.
  if (code === "continuity.unauthorized" || code === "continuity.wrong_recipient") return 403;
  if (
    code === "continuity.payload_conflict" ||
    code === "continuity.sequence_conflict" ||
    code === "continuity.unknown_revision" ||
    code === "continuity.unknown_checkpoint" ||
    code === "continuity.not_delivered" ||
    code === "continuity.capture_expired"
  ) {
    return 409;
  }
  if (code === "continuity.interrupted") return 503;
  if (code.startsWith("continuity.")) return 400;
  if (
    code === "scope.revision_conflict" ||
    code === "learning.revision_conflict" ||
    code === "learning.expired" ||
    code === "learning.promotion_stale" ||
    code === "learning.forgotten" ||
    code === "learning.source_missing" ||
    code === "learning.source_unavailable"
  ) {
    return 409;
  }
  if (code === "learning.event_not_found") return 404;
  if (
    /^(learning\.(consent_required|grant_required|grant_missing|purpose_denied|identity_required|identity_unregistered|capture_denied|human_signer_required|unauthorized)|scope\.forbidden)$/u.test(
      code,
    )
  ) {
    return 403;
  }
  if (code.startsWith("learning.")) return 400;
  if (
    code === "impact.invalid_request" ||
    code === "impact.mutation_unsupported" ||
    code === "impact.consent_required"
  ) {
    return 400;
  }
  // Knowledge-page and compiled-skill contract violations are caller errors.
  if (
    code === "page.cyclic_or_nested_page" ||
    code === "page.invalid_slug" ||
    code === "page.invalid_section" ||
    code === "page.empty_sections" ||
    code === "skill.invalid_name" ||
    code === "skill.invalid_version" ||
    code === "skill.invalid_description" ||
    code === "skill.invalid_category"
  ) {
    return 400;
  }
  if (code === "page.not_found" || code === "skill.scope_not_found") return 404;
  if (code === "question.not_found") return 404;
  if (
    code === "question.stale_preview" ||
    code === "question.base_conflict" ||
    code === "question.definition_conflict" ||
    code === "question.definition_mismatch"
  ) {
    return 409;
  }
  if (
    /^question\.(owner_required|signer_required|human_signer_required|signer_unregistered|signer_key_mismatch)$/u.test(
      code,
    )
  ) {
    return 403;
  }
  if (code.startsWith("question.")) return 400;
  // Conflict resolution: an unknown claim is a 404, every malformed or losing
  // resolution input is a caller error.
  if (code === "conflict.not_found") return 404;
  if (
    code === "conflict.invalid_action" ||
    code === "conflict.invalid_reason" ||
    code === "conflict.invalid_winner" ||
    code === "conflict.winner_required" ||
    code === "conflict.winner_not_in_conflict" ||
    code === "conflict.winner_retracted"
  ) {
    return 400;
  }
  if (/^(invalid_|invalid_request$|invalid_json$)/u.test(code)) return 400;
  if (/\.(invalid|invalid_[a-z_]+|empty|empty_[a-z_]+|no_target|no_scope|invalid_name)$/u.test(code)) {
    return 400;
  }
  if (/^(approval\.|gateway\.|principal\.)/u.test(code)) return 403;
  if (
    code === "decision.evidence_not_found" ||
    code === "decision.grant_not_found"
  ) {
    return 404;
  }
  if (
    code.startsWith("decision.") ||
    code.startsWith("register.") ||
    code.startsWith("policy.")
  ) {
    return 400;
  }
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
