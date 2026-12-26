/**
 * Independent negative/failure controls for revision-aware citations.
 *
 * Imports only the frozen contract from "../src/p77-revision-citations.ts":
 *   - citing a superseded or withdrawn revision clears the quote;
 *   - unrequested visual processing is blocked and clears the quote;
 *   - fielded-vs-extracted comparison fails when text-only recall drops by more
 *     than one percentage point or the fielded representation exceeds budget.
 */

import { describe, expect, test } from "bun:test";

import {
  P77_REVISION_CITATIONS_SCHEMA,
  buildVerifiedRevisionCitation,
  compareFieldedVsExtractedText,
  type FieldedVsExtractedReport,
  type RevisionCitationInput,
  type RevisionCitationRecord,
} from "../src/p77-revision-citations.ts";

const ACTIVE_REVISION = "rev-active-2026-12";
const SUPERSEDED_REVISION = "rev-superseded-2026-09";
const QUOTE = "The deadline for written objection is thirty calendar days.";

function makeCitationInput(
  overrides: Partial<RevisionCitationInput> = {},
): RevisionCitationInput {
  return {
    evidenceId: "ev-p77-negative",
    scopeId: "scope:p77-negative",
    sourceId: "source:p77-negative",
    revisionHash: ACTIVE_REVISION,
    activeRevisionHash: ACTIVE_REVISION,
    quote: QUOTE,
    coordinates: { page: 4, section: "Terms", paragraph: 2 },
    ...overrides,
  };
}

function assertRejectedCitation(
  record: RevisionCitationRecord,
  expected: {
    staleCurrentDetected: boolean;
    unrequestedVisualBlocked: boolean;
  },
): void {
  expect(record.schema).toBe(P77_REVISION_CITATIONS_SCHEMA);
  expect(record.valid).toBe(false);
  expect(record.staleCurrentDetected).toBe(expected.staleCurrentDetected);
  expect(record.unrequestedVisualBlocked).toBe(expected.unrequestedVisualBlocked);
  expect(record.quote).toBeNull();
  expect(record.reasons.length).toBeGreaterThan(0);
}

describe("p77 revision citations independent negative controls", () => {
  test("active revision baseline is valid so rejections are not vacuous", () => {
    const record = buildVerifiedRevisionCitation(makeCitationInput());

    expect(record.schema).toBe(P77_REVISION_CITATIONS_SCHEMA);
    expect(record.valid).toBe(true);
    expect(record.staleCurrentDetected).toBe(false);
    expect(record.unrequestedVisualBlocked).toBe(false);
    expect(record.quote).toBe(QUOTE);
  });

  test("citing a superseded revision sets invalid, staleCurrentDetected and quote null", () => {
    const record = buildVerifiedRevisionCitation(
      makeCitationInput({
        revisionHash: SUPERSEDED_REVISION,
        activeRevisionHash: ACTIVE_REVISION,
        withdrawn: false,
      }),
    );

    assertRejectedCitation(record, {
      staleCurrentDetected: true,
      unrequestedVisualBlocked: false,
    });
  });

  test("citing a withdrawn revision sets invalid, staleCurrentDetected and quote null", () => {
    const record = buildVerifiedRevisionCitation(
      makeCitationInput({ withdrawn: true }),
    );

    assertRejectedCitation(record, {
      staleCurrentDetected: true,
      unrequestedVisualBlocked: false,
    });
  });

  test("visual processing used without requestedVisualProcessing sets valid false, unrequestedVisualBlocked and quote null", () => {
    const omitted = buildVerifiedRevisionCitation(
      makeCitationInput({ visualProcessingUsed: true }),
    );
    const explicitFalse = buildVerifiedRevisionCitation(
      makeCitationInput({
        requestedVisualProcessing: false,
        visualProcessingUsed: true,
      }),
    );

    assertRejectedCitation(omitted, {
      staleCurrentDetected: false,
      unrequestedVisualBlocked: true,
    });
    assertRejectedCitation(explicitFalse, {
      staleCurrentDetected: false,
      unrequestedVisualBlocked: true,
    });
  });

  test("compareFieldedVsExtractedText fails gatePassed when text-only drops more than one percentage point", () => {
    const report: FieldedVsExtractedReport = compareFieldedVsExtractedText({
      budgetTokens: 500,
      fieldedTokensUsed: 400,
      extractedTokensUsed: 420,
      fieldedHits: Array.from({ length: 20 }, () => true),
      extractedHits: Array.from({ length: 20 }, (_, index) => index < 18),
      textOnlyBaselineRecall: 0.9,
      textOnlyCandidateRecall: 0.879,
    });

    expect(report.schema).toBe(P77_REVISION_CITATIONS_SCHEMA);
    expect(report.withinBudget).toBe(true);
    expect(report.textOnlyDropPp).toBeGreaterThan(1);
    expect(report.gatePassed).toBe(false);
  });

  test("compareFieldedVsExtractedText fails gatePassed when fielded exceeds the token budget", () => {
    const report = compareFieldedVsExtractedText({
      budgetTokens: 500,
      fieldedTokensUsed: 501,
      extractedTokensUsed: 420,
      fieldedHits: Array.from({ length: 20 }, () => true),
      extractedHits: Array.from({ length: 20 }, (_, index) => index < 18),
      textOnlyBaselineRecall: 0.9,
      textOnlyCandidateRecall: 0.9,
    });

    expect(report.schema).toBe(P77_REVISION_CITATIONS_SCHEMA);
    expect(report.budgetTokens).toBe(500);
    expect(report.textOnlyDropPp).toBeLessThanOrEqual(1);
    expect(report.withinBudget).toBe(false);
    expect(report.gatePassed).toBe(false);
  });
});
