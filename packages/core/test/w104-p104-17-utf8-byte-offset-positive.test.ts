import { describe, expect, test } from "bun:test";

import { isEventActiveAt, isEventKnownAt, resolveDecisionAt, type ClockEvent } from "../src/p52-clocks.ts";
import { checkExcerptCoverage, findQuoteSpans } from "../src/p52-spans.ts";
import {
  P77_REVISION_CITATIONS_SCHEMA,
  buildVerifiedRevisionCitation,
} from "../src/p77-revision-citations.ts";

describe("w104 p104-17 decisive citation with nonzero UTF-8 byte offset", () => {
  test("re-slices the exact multibyte-shifted quote and binds identity, authorized revision, and clocks", () => {
    const prefix = "Prüfvermerk für die Geschäftsstelle: 東京支店 😀 — ";
    const quote = "Die Freigabe erfolgt am 14. März 2026 für 4 Stunden.";
    const suffix = " ✅";
    const parentEvidence = {
      scopeId: "scope:w104-p104-17",
      evidenceId: "ev-w104-p104-17-utf8-offset",
      contentHash: "a".repeat(64),
      content: `${prefix}${quote}${suffix}`,
    };
    const authorizedRevisionHash = "rev-w104-p104-17-authorized";
    const sourceId = "source:w104-p104-17";

    const contentBytes = Buffer.from(parentEvidence.content, "utf8");
    const quoteBytes = Buffer.from(quote, "utf8");
    const expectedByteStart = Buffer.byteLength(prefix, "utf8");
    const expectedByteEnd = expectedByteStart + quoteBytes.length;
    expect(expectedByteStart).toBeGreaterThan(0);
    expect(expectedByteStart).toBeGreaterThan(prefix.length);
    expect(contentBytes.indexOf(quoteBytes)).toBe(expectedByteStart);

    const spans = findQuoteSpans(parentEvidence.content, quote);
    expect(spans).toHaveLength(1);
    const span = spans[0];
    if (!span) throw new Error("missing quote span");
    expect(span.occurrence).toBe(0);
    expect(span.utf8ByteStart).toBe(expectedByteStart);
    expect(span.utf8ByteEnd).toBe(expectedByteEnd);
    expect(span.utf16Start).toBe(prefix.length);
    expect(parentEvidence.content.slice(span.utf16Start, span.utf16End)).toBe(quote);

    const independentlySliced = Buffer.from(parentEvidence.content, "utf8")
      .subarray(span.utf8ByteStart, span.utf8ByteEnd)
      .toString("utf8");
    expect(independentlySliced).toBe(quote);
    expect(Buffer.from(independentlySliced, "utf8").equals(quoteBytes)).toBe(true);

    const coverage = checkExcerptCoverage({
      requiredQuotes: [
        {
          id: "decisive-utf8-offset",
          quote,
          scopeId: parentEvidence.scopeId,
          evidenceId: parentEvidence.evidenceId,
          contentHash: parentEvidence.contentHash,
          sourceContent: parentEvidence.content,
        },
      ],
      excerpts: [
        {
          id: parentEvidence.evidenceId,
          evidenceId: parentEvidence.evidenceId,
          scopeId: parentEvidence.scopeId,
          contentHash: parentEvidence.contentHash,
          content: parentEvidence.content,
        },
      ],
    });
    expect(coverage.ok).toBe(true);
    expect(coverage.demote).toBe(false);
    expect(coverage.coveredCount).toBe(1);
    expect(coverage.missing).toEqual([]);
    expect(coverage.reason).toBeUndefined();
    const requirement = coverage.requirements[0];
    expect(requirement?.covered).toBe(true);
    expect(requirement?.groundedInSource).toBe(true);
    expect(requirement?.valueUnitMatched).toBe(true);
    const match = requirement?.match;
    if (!match) throw new Error("missing coverage match");
    expect(match.evidenceId).toBe(parentEvidence.evidenceId);
    expect(match.scopeId).toBe(parentEvidence.scopeId);
    expect(match.contentHash).toBe(parentEvidence.contentHash);
    expect(match.utf8ByteStart).toBe(expectedByteStart);
    expect(match.utf8ByteStart).toBeGreaterThan(0);
    expect(match.utf8ByteEnd).toBe(expectedByteEnd);
    expect(
      Buffer.from(parentEvidence.content, "utf8")
        .subarray(match.utf8ByteStart, match.utf8ByteEnd)
        .toString("utf8"),
    ).toBe(quote);

    const coordinates = {
      unit: "utf8_byte" as const,
      byteStart: match.utf8ByteStart,
      byteEnd: match.utf8ByteEnd,
    };
    const citation = buildVerifiedRevisionCitation({
      evidenceId: parentEvidence.evidenceId,
      scopeId: parentEvidence.scopeId,
      sourceId,
      revisionHash: authorizedRevisionHash,
      activeRevisionHash: authorizedRevisionHash,
      withdrawn: false,
      quote,
      coordinates,
      requestedVisualProcessing: false,
      visualProcessingUsed: false,
    });
    expect(citation.schema).toBe(P77_REVISION_CITATIONS_SCHEMA);
    expect(citation.valid).toBe(true);
    expect(citation.staleCurrentDetected).toBe(false);
    expect(citation.unrequestedVisualBlocked).toBe(false);
    expect(citation.reasons).toEqual([]);
    expect(citation.evidenceId).toBe(parentEvidence.evidenceId);
    expect(citation.scopeId).toBe(parentEvidence.scopeId);
    expect(citation.sourceId).toBe(sourceId);
    expect(citation.revisionHash).toBe(authorizedRevisionHash);
    expect(citation.quote).toBe(quote);
    expect(citation.coordinates).toEqual(coordinates);
    const citationCoordinate = citation.coordinates as {
      unit: "utf8_byte";
      byteStart: number;
      byteEnd: number;
    };
    expect(citationCoordinate.byteStart).toBeGreaterThan(0);
    expect(
      Buffer.from(parentEvidence.content, "utf8")
        .subarray(citationCoordinate.byteStart, citationCoordinate.byteEnd)
        .toString("utf8"),
    ).toBe(citation.quote as string);

    const validAt = Date.parse("2026-03-14T08:00:00Z");
    const invalidAt = Date.parse("2026-06-01T00:00:00Z");
    const recordedAt = Date.parse("2026-03-14T08:05:00Z");
    const approvedAt = Date.parse("2026-03-14T08:10:00Z");
    const asOfValid = Date.parse("2026-03-15T12:00:00Z");
    const asOfRecorded = Date.parse("2026-03-15T12:00:00Z");
    const grant: ClockEvent = {
      id: "evt-w104-p104-17-grant",
      role: "grant",
      subject: "freigabe.zeitfenster",
      setting: "hours",
      ref: "grant:w104-p104-17",
      value: "4",
      unit: "hours",
      validAt,
      invalidAt,
      recordedAt,
      approvedAt,
      approver: "human:w104-p104-17-approver",
    };
    expect(approvedAt).toBeGreaterThan(recordedAt);
    expect(asOfValid).toBeGreaterThan(approvedAt);
    expect(asOfValid).toBeLessThan(invalidAt);
    expect(asOfRecorded).toBeGreaterThanOrEqual(approvedAt);
    expect(isEventActiveAt(grant, asOfValid)).toBe(true);
    expect(isEventKnownAt(grant, asOfRecorded)).toBe(true);
    expect(isEventActiveAt(grant, invalidAt)).toBe(false);
    expect(isEventKnownAt(grant, approvedAt - 1)).toBe(false);

    const decision = resolveDecisionAt([grant], {
      subject: grant.subject,
      setting: grant.setting,
      asOfValid,
      asOfRecorded,
    });
    expect(decision.state).toBe("supported");
    if (decision.state !== "supported") throw new Error("expected supported decision");
    expect(decision.role).toBe("grant");
    expect(decision.value).toBe("4");
    expect(decision.unit).toBe("hours");
    expect(decision.basis.map((entry) => entry.id)).toEqual([grant.id]);
    expect(decision.basis[0]?.approvedAt).toBe(approvedAt);
    expect(decision.basis[0]?.validAt).toBe(validAt);
    expect(decision.basis[0]?.recordedAt).toBe(recordedAt);
  });
});
