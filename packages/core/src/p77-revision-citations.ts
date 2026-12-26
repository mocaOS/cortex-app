/**
 * Revision-aware citations and fielded-vs-extracted retrieval comparison.
 *
 * A revision citation is only valid when the evidence belongs to the active
 * revision, the source has not been withdrawn, any visual processing was
 * explicitly requested, and the quote is non-empty. Invalid citations never
 * expose a stale or withdrawn quote.
 */

export const P77_REVISION_CITATIONS_SCHEMA = "cortex/p77-revision-citations@1" as const;

export interface RevisionCitationInput {
  evidenceId: string;
  scopeId: string;
  sourceId: string;
  revisionHash: string;
  activeRevisionHash: string;
  withdrawn?: boolean;
  quote: string;
  coordinates: Record<string, unknown>;
  requestedVisualProcessing?: boolean;
  visualProcessingUsed?: boolean;
}

export interface RevisionCitationRecord {
  schema: typeof P77_REVISION_CITATIONS_SCHEMA;
  valid: boolean;
  staleCurrentDetected: boolean;
  unrequestedVisualBlocked: boolean;
  evidenceId: string;
  scopeId: string;
  sourceId: string;
  revisionHash: string;
  quote: string | null;
  coordinates: Record<string, unknown>;
  reasons: string[];
}

export interface FieldedVsExtractedReport {
  schema: typeof P77_REVISION_CITATIONS_SCHEMA;
  budgetTokens: number;
  fieldedRecallAt5: number;
  extractedTextRecallAt5: number;
  deltaRecallAt5: number;
  textOnlyDropPp: number;
  withinBudget: boolean;
  gatePassed: boolean;
}

export function buildVerifiedRevisionCitation(input: RevisionCitationInput): RevisionCitationRecord {
  const staleCurrentDetected = input.withdrawn === true || input.revisionHash !== input.activeRevisionHash;
  const unrequestedVisualBlocked =
    input.visualProcessingUsed === true && input.requestedVisualProcessing !== true;

  const reasons: string[] = [];
  if (input.withdrawn === true) reasons.push("source_withdrawn");
  if (input.revisionHash !== input.activeRevisionHash) reasons.push("stale_revision");
  if (unrequestedVisualBlocked) reasons.push("unrequested_visual_processing");
  if (!input.quote?.trim()) reasons.push("empty_quote");

  const valid = reasons.length === 0;

  return {
    schema: P77_REVISION_CITATIONS_SCHEMA,
    valid,
    staleCurrentDetected,
    unrequestedVisualBlocked,
    evidenceId: input.evidenceId,
    scopeId: input.scopeId,
    sourceId: input.sourceId,
    revisionHash: input.revisionHash,
    quote: valid ? input.quote : null,
    coordinates: input.coordinates,
    reasons,
  };
}

function meanHits(hits: readonly boolean[]): number {
  if (hits.length === 0) return 0;
  let count = 0;
  for (const hit of hits) {
    if (hit) count += 1;
  }
  return count / hits.length;
}

export function compareFieldedVsExtractedText(input: {
  budgetTokens: number;
  fieldedTokensUsed: number;
  extractedTokensUsed: number;
  fieldedHits: readonly boolean[];
  extractedHits: readonly boolean[];
  textOnlyBaselineRecall?: number;
  textOnlyCandidateRecall?: number;
}): FieldedVsExtractedReport {
  const fieldedRecallAt5 = meanHits(input.fieldedHits);
  const extractedTextRecallAt5 = meanHits(input.extractedHits);
  const deltaRecallAt5 = fieldedRecallAt5 - extractedTextRecallAt5;
  const baseline = input.textOnlyBaselineRecall ?? 1;
  const candidate = input.textOnlyCandidateRecall ?? input.textOnlyBaselineRecall ?? 1;
  const textOnlyDropPp = Math.max(0, (baseline - candidate) * 100);
  const withinBudget =
    input.fieldedTokensUsed <= input.budgetTokens && input.extractedTokensUsed <= input.budgetTokens;
  const gatePassed =
    withinBudget && fieldedRecallAt5 > 0.92 && deltaRecallAt5 > 0 && textOnlyDropPp <= 1.0;

  return {
    schema: P77_REVISION_CITATIONS_SCHEMA,
    budgetTokens: input.budgetTokens,
    fieldedRecallAt5,
    extractedTextRecallAt5,
    deltaRecallAt5,
    textOnlyDropPp,
    withinBudget,
    gatePassed,
  };
}
