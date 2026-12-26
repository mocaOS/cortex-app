/**
 * Canonical Pi recall proof projection and capture-consent evaluation.
 *
 * Projects recalled items plus their evidence proof (verified quotes,
 * clarification requests and living blocks) into a stable payload shape, and
 * decides whether session capture is allowed under Pi's tools-only and consent
 * options.
 */

export const P75_PI_PROOF_SCHEMA = "cortex/p75-pi-proof@1" as const;

export interface PiRecallProofPayload {
  status: string;
  scope: string;
  items: unknown[];
  stats: unknown;
  abstentionReason?: string | null;
  clarificationNeeded?: Record<string, unknown> | null;
  livingBlocks?: Record<string, unknown> | null;
  verifiedQuotes: Array<{
    evidenceId: string;
    quote: string;
    verifiedAt: string | null;
  }>;
}

export interface PiCaptureConsentDecision {
  allowed: boolean;
  mode: "tools_only" | "consented_capture" | "refused";
  reason: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function resolveClarificationNeeded(
  response: Readonly<Record<string, unknown>>,
): Record<string, unknown> | null {
  const topLevel = asRecord(response.clarificationNeeded);
  if (topLevel) return topLevel;
  const explanation = asRecord(response.explanation);
  return explanation ? asRecord(explanation.clarificationNeeded) : null;
}

function collectVerifiedQuotes(
  items: readonly unknown[],
): Array<{ evidenceId: string; quote: string; verifiedAt: string | null }> {
  const quotes: Array<{ evidenceId: string; quote: string; verifiedAt: string | null }> = [];
  for (const item of items) {
    const citationList = asRecord(item)?.citations;
    if (!Array.isArray(citationList)) continue;
    for (const citation of citationList) {
      const record = asRecord(citation);
      if (!record) continue;
      const evidenceId =
        asNonEmptyString(record.evidenceId) ?? asNonEmptyString(record.evidence_id);
      const quote = asNonEmptyString(record.quote);
      if (!evidenceId || !quote) continue;
      const verifiedAt =
        asNonEmptyString(record.verifiedAt) ??
        asNonEmptyString(record.verified_at) ??
        null;
      quotes.push({ evidenceId, quote, verifiedAt });
    }
  }
  return quotes;
}

export function formatPiRecallProofPayload(
  response: Readonly<Record<string, unknown>>,
  scopeId: string,
): PiRecallProofPayload {
  const items = Array.isArray(response.items) ? response.items : [];
  const statsRecord = asRecord(response.stats);

  return {
    status: typeof response.status === "string" ? response.status : "unknown",
    scope: scopeId,
    items,
    stats: statsRecord ?? null,
    abstentionReason:
      typeof response.abstentionReason === "string" ? response.abstentionReason : null,
    clarificationNeeded: resolveClarificationNeeded(response),
    livingBlocks: asRecord(response.livingBlocks),
    verifiedQuotes: collectVerifiedQuotes(items),
  };
}

export function evaluatePiCaptureConsent(options: {
  toolsOnly?: boolean;
  captureConsentGranted?: boolean;
  captureConsentRevoked?: boolean;
}): PiCaptureConsentDecision {
  if (options.toolsOnly === true) {
    return { allowed: false, mode: "tools_only", reason: "tools_only_mode" };
  }
  if (options.captureConsentRevoked === true) {
    return { allowed: false, mode: "refused", reason: "consent_revoked" };
  }
  if (options.captureConsentGranted === true) {
    return { allowed: true, mode: "consented_capture", reason: "explicit_consent" };
  }
  return { allowed: false, mode: "refused", reason: "consent_required" };
}
