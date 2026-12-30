/**
 * Revision-aware citations and fielded-vs-extracted retrieval comparison.
 *
 * A revision citation is only valid when the evidence belongs to the active
 * revision, the source has not been withdrawn, any visual processing was
 * explicitly requested, and the quote is non-empty. Invalid citations never
 * expose a stale or withdrawn quote.
 */

import { sha256Hex } from "./crypto.ts";
import {
  UTF8_BYTE_LOCATOR_UNIT,
  encodeUtf8,
  readUtf8ByteSpan,
  verifyUtf8ByteSpan,
} from "./utf8-spans.ts";
import { findQuoteSpans } from "./p52-spans.ts";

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
  parentContent?: string;
  revisionContent?: string;
  authorizedParentContent?: string;
  contentHash?: string;
  activeContentHash?: string;
  parentRevisionHash?: string;
  parentContentHash?: string;
  byteStart?: number;
  byteEnd?: number;
  locator?: Record<string, unknown>;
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
  contentHash?: string;
  byteStart: number | null;
  byteEnd: number | null;
  sliceVerified: boolean;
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

function isHexDigest64(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

function readDeclaredByteRange(input: RevisionCitationInput): {
  range?: { start: number; end: number };
  invalidReason?: string;
} {
  const coordinates =
    input.coordinates !== null && typeof input.coordinates === "object" && !Array.isArray(input.coordinates)
      ? input.coordinates
      : {};
  const locator =
    input.locator !== undefined && input.locator !== null && typeof input.locator === "object" && !Array.isArray(input.locator)
      ? input.locator
      : undefined;
  const unit = coordinates["unit"] ?? locator?.["unit"];
  if (unit !== undefined && unit !== UTF8_BYTE_LOCATOR_UNIT) {
    return { invalidReason: "locator_unit_invalid" };
  }
  const pick = (keys: string[], records: Array<Record<string, unknown> | undefined>): unknown => {
    for (const record of records) {
      if (record === undefined) continue;
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(record, key) && record[key] !== undefined) {
          return record[key];
        }
      }
    }
    return undefined;
  };
  let rawStart = input.byteStart;
  let rawEnd = input.byteEnd;
  if (rawStart === undefined || rawEnd === undefined) {
    const coordsStart = pick(["byteStart", "start"], [coordinates]);
    const coordsEnd = pick(["byteEnd", "end"], [coordinates]);
    if (coordsStart !== undefined || coordsEnd !== undefined) {
      rawStart = coordsStart as number | undefined;
      rawEnd = coordsEnd as number | undefined;
    } else {
      const utfStart = pick(["utf8ByteStart", "byte_start"], [coordinates, locator]);
      const utfEnd = pick(["utf8ByteEnd", "byte_end"], [coordinates, locator]);
      if (utfStart !== undefined || utfEnd !== undefined) {
        rawStart = utfStart as number | undefined;
        rawEnd = utfEnd as number | undefined;
      }
    }
  }
  if (rawStart === undefined && rawEnd === undefined) return {};
  const span = readUtf8ByteSpan({
    unit: UTF8_BYTE_LOCATOR_UNIT,
    start: rawStart,
    end: rawEnd,
  });
  if (!span.ok || span.byteStart === undefined || span.byteEnd === undefined) {
    return { invalidReason: "locator_invalid" };
  }
  return { range: { start: span.byteStart, end: span.byteEnd } };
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

  if (typeof input.evidenceId !== "string" || input.evidenceId.trim().length === 0) {
    reasons.push("invalid_evidence_id");
  }
  if (typeof input.scopeId !== "string" || input.scopeId.trim().length === 0) {
    reasons.push("invalid_scope_id");
  }
  if (typeof input.sourceId !== "string" || input.sourceId.trim().length === 0) {
    reasons.push("invalid_source_id");
  }
  if (
    input.contentHash !== undefined &&
    input.activeContentHash !== undefined &&
    input.contentHash !== input.activeContentHash
  ) {
    if (!reasons.includes("stale_revision")) reasons.push("stale_revision");
  }
  if (
    input.parentRevisionHash !== undefined &&
    input.parentRevisionHash !== input.revisionHash
  ) {
    if (!reasons.includes("stale_parent_revision")) reasons.push("stale_parent_revision");
  }
  if (
    input.parentContentHash !== undefined &&
    input.contentHash !== undefined &&
    input.parentContentHash !== input.contentHash
  ) {
    if (!reasons.includes("stale_parent_revision")) reasons.push("stale_parent_revision");
  }

  const parentContent =
    input.parentContent ?? input.revisionContent ?? input.authorizedParentContent;
  const hasParentContent = typeof parentContent === "string";
  const quote = typeof input.quote === "string" ? input.quote : "";
  const quoteByteLength = encodeUtf8(quote).length;
  const declared = readDeclaredByteRange(input);
  let declaredStart: number | null = null;
  let declaredEnd: number | null = null;
  let sliceVerified = false;

  if (declared.invalidReason !== undefined) {
    reasons.push(declared.invalidReason);
  } else if (declared.range !== undefined) {
    declaredStart = declared.range.start;
    declaredEnd = declared.range.end;
    if (declaredEnd - declaredStart !== quoteByteLength) {
      reasons.push("byte_range_mismatch");
    } else if (hasParentContent) {
      const verification = verifyUtf8ByteSpan(
        parentContent,
        { unit: UTF8_BYTE_LOCATOR_UNIT, start: declaredStart, end: declaredEnd },
        quote,
      );
      if (verification.ok) {
        sliceVerified = true;
      } else if (verification.reason === "split_code_point" || verification.reason === "invalid_utf8") {
        reasons.push("locator_split_code_point");
      } else if (verification.reason === "out_of_range" || verification.reason === "invalid_offsets") {
        reasons.push("locator_invalid");
      } else {
        reasons.push("byte_range_mismatch");
      }
    }
  }

  if (hasParentContent) {
    const parentDigest = sha256Hex(parentContent);
    const digestToCheck =
      input.parentContentHash !== undefined
        ? input.parentContentHash
        : isHexDigest64(input.contentHash)
          ? input.contentHash
          : isHexDigest64(input.revisionHash) && input.revisionHash !== input.activeRevisionHash
            ? input.revisionHash
            : undefined;
    if (digestToCheck !== undefined && parentDigest.toLowerCase() !== digestToCheck.toLowerCase()) {
      if (!reasons.includes("content_hash_mismatch")) reasons.push("content_hash_mismatch");
    }
    if (
      input.contentHash !== undefined &&
      isHexDigest64(input.contentHash) &&
      parentDigest.toLowerCase() !== input.contentHash.toLowerCase()
    ) {
      if (!reasons.includes("content_hash_mismatch")) reasons.push("content_hash_mismatch");
    }
    if (declared.range === undefined && quote.trim().length > 0) {
      const spans = findQuoteSpans(parentContent, quote);
      if (spans.length === 0) {
        if (!reasons.includes("quote_not_verbatim")) reasons.push("quote_not_verbatim");
      } else if (spans.length > 1) {
        if (!reasons.includes("locator_ambiguous")) reasons.push("locator_ambiguous");
      } else {
        const span = spans[0]!;
        declaredStart = span.utf8ByteStart;
        declaredEnd = span.utf8ByteEnd;
        sliceVerified = true;
      }
    }
  }

  const stale =
    staleCurrentDetected ||
    reasons.includes("stale_parent_revision") ||
    reasons.includes("content_hash_mismatch");
  const valid = reasons.length === 0;
  const record: RevisionCitationRecord = {
    schema: P77_REVISION_CITATIONS_SCHEMA,
    valid,
    staleCurrentDetected: stale,
    unrequestedVisualBlocked,
    evidenceId: input.evidenceId,
    scopeId: input.scopeId,
    sourceId: input.sourceId,
    revisionHash: input.revisionHash,
    quote: valid ? input.quote : null,
    coordinates: input.coordinates,
    reasons,
    byteStart: valid ? declaredStart : declaredStart,
    byteEnd: valid ? declaredEnd : declaredEnd,
    sliceVerified: valid && sliceVerified,
  };
  if (input.contentHash !== undefined) record.contentHash = input.contentHash;
  return record;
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
