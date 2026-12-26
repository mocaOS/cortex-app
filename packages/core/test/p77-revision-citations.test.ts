import { describe, expect, test } from "bun:test";

import {
  P77_REVISION_CITATIONS_SCHEMA,
  buildVerifiedRevisionCitation,
  compareFieldedVsExtractedText,
  type FieldedVsExtractedReport,
  type RevisionCitationInput,
  type RevisionCitationRecord,
} from "../src/p77-revision-citations.ts";

function baseInput(overrides: Partial<RevisionCitationInput> = {}): RevisionCitationInput {
  return {
    evidenceId: "ev-1",
    scopeId: "scope-1",
    sourceId: "source-1",
    revisionHash: "rev-current",
    activeRevisionHash: "rev-current",
    quote: "The exact quoted sentence.",
    coordinates: { page: 3, line: 12 },
    ...overrides,
  };
}

describe("buildVerifiedRevisionCitation", () => {
  test("accepts a fresh, non-withdrawn, requested citation verbatim", () => {
    const input = baseInput({
      requestedVisualProcessing: true,
      visualProcessingUsed: true,
    });
    const record: RevisionCitationRecord = buildVerifiedRevisionCitation(input);

    expect(record.schema).toBe(P77_REVISION_CITATIONS_SCHEMA);
    expect(record.valid).toBe(true);
    expect(record.staleCurrentDetected).toBe(false);
    expect(record.unrequestedVisualBlocked).toBe(false);
    expect(record.quote).toBe("The exact quoted sentence.");
    expect(record.evidenceId).toBe("ev-1");
    expect(record.scopeId).toBe("scope-1");
    expect(record.sourceId).toBe("source-1");
    expect(record.revisionHash).toBe("rev-current");
    expect(record.coordinates).toEqual({ page: 3, line: 12 });
    expect(record.reasons).toEqual([]);
  });

  test("preserves surrounding whitespace in a valid quote", () => {
    const input = baseInput({ quote: "  padded quote  " });
    const record = buildVerifiedRevisionCitation(input);

    expect(record.valid).toBe(true);
    expect(record.quote).toBe("  padded quote  ");
  });

  test("flags and clears a withdrawn source quote", () => {
    const record = buildVerifiedRevisionCitation(baseInput({ withdrawn: true }));

    expect(record.valid).toBe(false);
    expect(record.staleCurrentDetected).toBe(true);
    expect(record.quote).toBeNull();
    expect(record.reasons).toEqual(["source_withdrawn"]);
  });

  test("flags a stale revision and never returns its quote", () => {
    const record = buildVerifiedRevisionCitation(
      baseInput({ revisionHash: "rev-old", activeRevisionHash: "rev-new" }),
    );

    expect(record.valid).toBe(false);
    expect(record.staleCurrentDetected).toBe(true);
    expect(record.revisionHash).toBe("rev-old");
    expect(record.quote).toBeNull();
    expect(record.reasons).toEqual(["stale_revision"]);
  });

  test("blocks visual processing that was not requested", () => {
    const record = buildVerifiedRevisionCitation(
      baseInput({ visualProcessingUsed: true, requestedVisualProcessing: false }),
    );

    expect(record.valid).toBe(false);
    expect(record.staleCurrentDetected).toBe(false);
    expect(record.unrequestedVisualBlocked).toBe(true);
    expect(record.quote).toBeNull();
    expect(record.reasons).toEqual(["unrequested_visual_processing"]);
  });

  test("blocks visual processing when request flag is omitted", () => {
    const record = buildVerifiedRevisionCitation(baseInput({ visualProcessingUsed: true }));

    expect(record.unrequestedVisualBlocked).toBe(true);
    expect(record.valid).toBe(false);
    expect(record.quote).toBeNull();
    expect(record.reasons).toContain("unrequested_visual_processing");
  });

  test("allows requested visual processing", () => {
    const record = buildVerifiedRevisionCitation(
      baseInput({ requestedVisualProcessing: true, visualProcessingUsed: true }),
    );

    expect(record.unrequestedVisualBlocked).toBe(false);
    expect(record.valid).toBe(true);
    expect(record.quote).toBe("The exact quoted sentence.");
  });

  test("does not block when visual processing was requested but unused", () => {
    const record = buildVerifiedRevisionCitation(
      baseInput({ requestedVisualProcessing: true, visualProcessingUsed: false }),
    );

    expect(record.unrequestedVisualBlocked).toBe(false);
    expect(record.valid).toBe(true);
  });

  test("rejects empty and whitespace-only quotes", () => {
    const empty = buildVerifiedRevisionCitation(baseInput({ quote: "" }));
    const blank = buildVerifiedRevisionCitation(baseInput({ quote: "   \n\t " }));

    expect(empty.valid).toBe(false);
    expect(empty.quote).toBeNull();
    expect(empty.reasons).toEqual(["empty_quote"]);
    expect(blank.valid).toBe(false);
    expect(blank.quote).toBeNull();
    expect(blank.reasons).toEqual(["empty_quote"]);
  });

  test("collects all applicable failure reasons in stable order", () => {
    const record = buildVerifiedRevisionCitation({
      evidenceId: "ev-2",
      scopeId: "scope-1",
      sourceId: "source-1",
      revisionHash: "rev-old",
      activeRevisionHash: "rev-new",
      withdrawn: true,
      quote: "   ",
      coordinates: { page: 1 },
      visualProcessingUsed: true,
      requestedVisualProcessing: false,
    });

    expect(record.valid).toBe(false);
    expect(record.staleCurrentDetected).toBe(true);
    expect(record.unrequestedVisualBlocked).toBe(true);
    expect(record.quote).toBeNull();
    expect(record.reasons).toEqual([
      "source_withdrawn",
      "stale_revision",
      "unrequested_visual_processing",
      "empty_quote",
    ]);
  });

  test("withdrawn and stale produce both reasons without duplicating others", () => {
    const record = buildVerifiedRevisionCitation(
      baseInput({ withdrawn: true, revisionHash: "rev-old", activeRevisionHash: "rev-new" }),
    );

    expect(record.reasons).toEqual(["source_withdrawn", "stale_revision"]);
    expect(record.quote).toBeNull();
  });
});

describe("compareFieldedVsExtractedText", () => {
  test("reports means, delta, drop in percentage points, and gate pass", () => {
    const report: FieldedVsExtractedReport = compareFieldedVsExtractedText({
      budgetTokens: 1000,
      fieldedTokensUsed: 800,
      extractedTokensUsed: 900,
      fieldedHits: [true, true, true, true, true, true, true, true, true, true],
      extractedHits: [true, true, true, true, true, true, true, true, false, false],
      textOnlyBaselineRecall: 0.9,
      textOnlyCandidateRecall: 0.895,
    });

    expect(report.schema).toBe(P77_REVISION_CITATIONS_SCHEMA);
    expect(report.budgetTokens).toBe(1000);
    expect(report.fieldedRecallAt5).toBe(1);
    expect(report.extractedTextRecallAt5).toBeCloseTo(0.8, 10);
    expect(report.deltaRecallAt5).toBeCloseTo(0.2, 10);
    expect(report.textOnlyDropPp).toBeCloseTo(0.5, 10);
    expect(report.withinBudget).toBe(true);
    expect(report.gatePassed).toBe(true);
  });

  test("defaults text-only baseline and candidate to 1 (zero drop)", () => {
    const report = compareFieldedVsExtractedText({
      budgetTokens: 100,
      fieldedTokensUsed: 100,
      extractedTokensUsed: 100,
      fieldedHits: [true, true, true, true, true],
      extractedHits: [true, true, true, true, false],
    });

    expect(report.textOnlyDropPp).toBe(0);
    expect(report.withinBudget).toBe(true);
    expect(report.gatePassed).toBe(true);
  });

  test("defaults only the candidate recall to the baseline when omitted", () => {
    const report = compareFieldedVsExtractedText({
      budgetTokens: 100,
      fieldedTokensUsed: 100,
      extractedTokensUsed: 100,
      fieldedHits: [true, true, true, true, true],
      extractedHits: [true, true, true, true, false],
      textOnlyBaselineRecall: 0.85,
    });

    expect(report.textOnlyDropPp).toBe(0);
    expect(report.gatePassed).toBe(true);
  });

  test("clamps negative text-only drop to zero", () => {
    const report = compareFieldedVsExtractedText({
      budgetTokens: 100,
      fieldedTokensUsed: 100,
      extractedTokensUsed: 100,
      fieldedHits: [true, true, true, true, true],
      extractedHits: [true, true, true, true, false],
      textOnlyBaselineRecall: 0.8,
      textOnlyCandidateRecall: 0.9,
    });

    expect(report.textOnlyDropPp).toBe(0);
    expect(report.gatePassed).toBe(true);
  });

  test("fails the gate when text-only drop exceeds one percentage point", () => {
    const report = compareFieldedVsExtractedText({
      budgetTokens: 100,
      fieldedTokensUsed: 100,
      extractedTokensUsed: 100,
      fieldedHits: [true, true, true, true, true],
      extractedHits: [true, true, true, true, false],
      textOnlyBaselineRecall: 0.9,
      textOnlyCandidateRecall: 0.889,
    });

    expect(report.textOnlyDropPp).toBeCloseTo(1.1, 10);
    expect(report.withinBudget).toBe(true);
    expect(report.gatePassed).toBe(false);
  });

  test("fails the gate when fielded recall is not strictly above 0.92", () => {
    const report = compareFieldedVsExtractedText({
      budgetTokens: 100,
      fieldedTokensUsed: 100,
      extractedTokensUsed: 100,
      fieldedHits: [true, true, true, true, true, true, true, true, true, true, true, true, false],
      extractedHits: [true, true, true, true, true, true, true, true, true, true, false, false, false],
    });

    // 12/13 ~= 0.923 passes; now check exact boundary at 23/25 = 0.92.
    expect(report.fieldedRecallAt5).toBeGreaterThan(0.92);
    expect(report.gatePassed).toBe(true);

    const boundary = compareFieldedVsExtractedText({
      budgetTokens: 100,
      fieldedTokensUsed: 100,
      extractedTokensUsed: 100,
      fieldedHits: Array.from({ length: 25 }, (_, index) => index < 23),
      extractedHits: Array.from({ length: 25 }, (_, index) => index < 22),
    });

    expect(boundary.fieldedRecallAt5).toBeCloseTo(0.92, 10);
    expect(boundary.gatePassed).toBe(false);
  });

  test("fails the gate when delta recall is zero or negative", () => {
    const zeroDelta = compareFieldedVsExtractedText({
      budgetTokens: 100,
      fieldedTokensUsed: 100,
      extractedTokensUsed: 100,
      fieldedHits: [true, true, true, true, true],
      extractedHits: [true, true, true, true, true],
    });
    const negativeDelta = compareFieldedVsExtractedText({
      budgetTokens: 100,
      fieldedTokensUsed: 100,
      extractedTokensUsed: 100,
      fieldedHits: [true, true, true, true, false],
      extractedHits: [true, true, true, true, true],
    });

    expect(zeroDelta.deltaRecallAt5).toBe(0);
    expect(zeroDelta.gatePassed).toBe(false);
    expect(negativeDelta.deltaRecallAt5).toBeLessThan(0);
    expect(negativeDelta.gatePassed).toBe(false);
  });

  test("fails the gate when either representation exceeds the token budget", () => {
    const fieldedOver = compareFieldedVsExtractedText({
      budgetTokens: 100,
      fieldedTokensUsed: 101,
      extractedTokensUsed: 90,
      fieldedHits: [true, true, true, true, true],
      extractedHits: [true, true, true, true, false],
    });
    const extractedOver = compareFieldedVsExtractedText({
      budgetTokens: 100,
      fieldedTokensUsed: 90,
      extractedTokensUsed: 101,
      fieldedHits: [true, true, true, true, true],
      extractedHits: [true, true, true, true, false],
    });

    expect(fieldedOver.withinBudget).toBe(false);
    expect(fieldedOver.gatePassed).toBe(false);
    expect(extractedOver.withinBudget).toBe(false);
    expect(extractedOver.gatePassed).toBe(false);
  });

  test("handles empty hit arrays without producing NaN", () => {
    const report = compareFieldedVsExtractedText({
      budgetTokens: 0,
      fieldedTokensUsed: 0,
      extractedTokensUsed: 0,
      fieldedHits: [],
      extractedHits: [],
    });

    expect(report.fieldedRecallAt5).toBe(0);
    expect(report.extractedTextRecallAt5).toBe(0);
    expect(report.deltaRecallAt5).toBe(0);
    expect(Number.isNaN(report.deltaRecallAt5)).toBe(false);
    expect(report.withinBudget).toBe(true);
    expect(report.gatePassed).toBe(false);
  });
});
