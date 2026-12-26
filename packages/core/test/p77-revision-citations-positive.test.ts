import { describe, expect, test } from "bun:test";

import {
  P77_REVISION_CITATIONS_SCHEMA,
  buildVerifiedRevisionCitation,
  compareFieldedVsExtractedText,
} from "../src/p77-revision-citations.ts";

describe("revision citations independent positive control", () => {
  test("verifies an active-revision citation with exact verbatim quote and coordinates", () => {
    const quote = "The quarterly filing was amended on 14 March 2026 to restate operating margin.";
    const coordinates = {
      page: 12,
      section: "Financial Review",
      paragraph: 3,
      charStart: 418,
      charEnd: 418 + quote.length,
    };

    const result = buildVerifiedRevisionCitation({
      evidenceId: "ev-p77-positive",
      scopeId: "scope:p77-positive",
      sourceId: "source:quarterly-filing",
      revisionHash: "revision-active-2026-03-14",
      activeRevisionHash: "revision-active-2026-03-14",
      withdrawn: false,
      quote,
      coordinates,
      requestedVisualProcessing: false,
      visualProcessingUsed: false,
    });

    expect(result.schema).toBe(P77_REVISION_CITATIONS_SCHEMA);
    expect(result.valid).toBe(true);
    expect(result.staleCurrentDetected).toBe(false);
    expect(result.unrequestedVisualBlocked).toBe(false);
    expect(result.evidenceId).toBe("ev-p77-positive");
    expect(result.scopeId).toBe("scope:p77-positive");
    expect(result.sourceId).toBe("source:quarterly-filing");
    expect(result.revisionHash).toBe("revision-active-2026-03-14");
    expect(result.quote).toBe(quote);
    expect(result.coordinates).toEqual(coordinates);
  });

  test("passes fielded-vs-extracted comparison when recall, delta, budget and text-only drop gates hold", () => {
    const fieldedHits = Array.from({ length: 20 }, (_, index) => index < 19);
    const extractedHits = Array.from({ length: 20 }, (_, index) => index < 18);

    const report = compareFieldedVsExtractedText({
      budgetTokens: 100,
      fieldedTokensUsed: 80,
      extractedTokensUsed: 90,
      fieldedHits,
      extractedHits,
      textOnlyBaselineRecall: 0.8,
      textOnlyCandidateRecall: 0.8,
    });

    expect(report.schema).toBe(P77_REVISION_CITATIONS_SCHEMA);
    expect(report.budgetTokens).toBe(100);
    expect(report.fieldedRecallAt5).toBeGreaterThan(0.92);
    expect(report.fieldedRecallAt5).toBeCloseTo(0.95, 10);
    expect(report.extractedTextRecallAt5).toBeCloseTo(0.9, 10);
    expect(report.deltaRecallAt5).toBeGreaterThan(0);
    expect(report.deltaRecallAt5).toBeCloseTo(0.05, 10);
    expect(report.withinBudget).toBe(true);
    expect(report.textOnlyDropPp).toBeLessThanOrEqual(1.0);
    expect(report.gatePassed).toBe(true);
  });
});
