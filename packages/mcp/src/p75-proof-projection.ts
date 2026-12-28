/**
 * Canonical MCP proof and refusal projection helpers.
 *
 * These pure helpers validate canonical scope identifiers and quote objects
 * and attach recall proof fields to structured content without mutating the
 * caller's input.
 */

export const P75_MCP_PROOF_SCHEMA = "cortex/p75-mcp-proof@1" as const;

export interface CanonicalRecallProofFields {
  clarification_needed?: Record<string, unknown> | null;
  living_blocks?: Record<string, unknown> | null;
  recall_restrictions?: Record<string, unknown> | null;
  time_interpretation?: Record<string, unknown> | null;
}

export interface CanonicalScopeCheck {
  ok: boolean;
  scopeId: string;
  code?: "invalid_scope_prefix" | "empty_scope";
  message?: string;
}

export function validateCanonicalScopeIdStrict(
  scopeId: unknown,
  options?: { allowWildcard?: boolean },
): CanonicalScopeCheck {
  const raw = typeof scopeId === "string" ? scopeId : "";
  if (raw.trim().length === 0) {
    return {
      ok: false,
      scopeId: raw,
      code: "empty_scope",
      message: "scope id must be a non-empty string",
    };
  }
  if (raw === "*") {
    if (options?.allowWildcard === true) {
      return { ok: true, scopeId: "*" };
    }
    return {
      ok: false,
      scopeId: raw,
      code: "invalid_scope_prefix",
      message: "wildcard scope requires allowWildcard",
    };
  }
  const canonical = /^(sc_[A-Za-z0-9]{8,32}|scope[:A-Za-z0-9_:-]{1,64})$/.test(
    raw,
  );
  if (!canonical) {
    return {
      ok: false,
      scopeId: raw,
      code: "invalid_scope_prefix",
      message:
        "scope id must be canonical (sc_<8-32 alnum> or scope:<1-64>)",
    };
  }
  return { ok: true, scopeId: raw };
}

export function validateCanonicalQuoteObjects(quotes: unknown): {
  ok: boolean;
  code?: "bare_string_quote_rejected" | "empty_quote" | "missing_evidence_id";
  message?: string;
} {
  if (quotes === undefined) {
    return { ok: true };
  }
  if (typeof quotes === "string") {
    return {
      ok: false,
      code: "bare_string_quote_rejected",
      message: "quotes must be objects with evidence_id and quote",
    };
  }
  if (!Array.isArray(quotes)) {
    return { ok: true };
  }
  if (quotes.length === 0) {
    return { ok: true };
  }
  for (const entry of quotes) {
    if (typeof entry === "string") {
      return {
        ok: false,
        code: "bare_string_quote_rejected",
        message: "bare string quote rejected; expected { evidence_id, quote }",
      };
    }
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      return {
        ok: false,
        code: "missing_evidence_id",
        message: "quote object requires a non-empty evidence_id",
      };
    }
    const record = entry as Record<string, unknown>;
    const evidenceId = record.evidence_id;
    if (typeof evidenceId !== "string" || evidenceId.trim().length === 0) {
      return {
        ok: false,
        code: "missing_evidence_id",
        message: "quote object requires a non-empty evidence_id",
      };
    }
    const quote = record.quote;
    if (typeof quote !== "string" || quote.trim().length === 0) {
      return {
        ok: false,
        code: "empty_quote",
        message: "quote object requires a non-empty quote",
      };
    }
  }
  return { ok: true };
}

export function attachCanonicalRecallProofFields(
  structuredContent: Record<string, unknown>,
  response: {
    clarificationNeeded?: unknown;
    livingBlocks?: unknown;
    explanation?: { clarificationNeeded?: unknown };
    recallRestrictions?: unknown;
    timeInterpretation?: unknown;
    recall_restrictions?: unknown;
    time_interpretation?: unknown;
  },
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...structuredContent };

  const clarificationNeeded =
    response?.clarificationNeeded ??
    response?.explanation?.clarificationNeeded;
  if (clarificationNeeded !== undefined) {
    next.clarification_needed = clarificationNeeded;
  }

  const livingBlocks = response?.livingBlocks;
  if (livingBlocks !== undefined) {
    next.living_blocks = livingBlocks;
  }

  const recallRestrictions =
    response?.recallRestrictions !== undefined
      ? response.recallRestrictions
      : response?.recall_restrictions;
  if (recallRestrictions !== undefined) {
    next.recall_restrictions = recallRestrictions;
  }

  const timeInterpretation =
    response?.timeInterpretation !== undefined
      ? response.timeInterpretation
      : response?.time_interpretation;
  if (timeInterpretation !== undefined) {
    next.time_interpretation = timeInterpretation;
  }

  return next;
}
