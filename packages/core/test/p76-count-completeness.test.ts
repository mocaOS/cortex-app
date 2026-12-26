import { describe, expect, test } from "bun:test";

import {
  P76_COUNT_COMPLETENESS_SCHEMA,
  evaluateCountSetCompleteness,
  type CountMemberSpan,
} from "../src/p76-count-completeness.ts";

const span = (
  id: string,
  sessionId: string,
  memberKey: string,
  extra: Partial<CountMemberSpan> = {},
): CountMemberSpan => ({
  id,
  sessionId,
  memberKey,
  text: `member ${memberKey}`,
  ...extra,
});

describe("p76 count completeness", () => {
  test("empty spans are an empty set", () => {
    const report = evaluateCountSetCompleteness([]);
    expect(report.schema).toBe(P76_COUNT_COMPLETENESS_SCHEMA);
    expect(report.complete).toBe(false);
    expect(report.uniqueMemberCount).toBe(0);
    expect(report.uniqueMembers).toEqual([]);
    expect(report.distinctSessionCount).toBe(0);
    expect(report.rawSpanCount).toBe(0);
    expect(report.expectedDenominator).toBeNull();
    expect(report.missingCount).toBe(0);
    expect(report.reason).toBe("empty_set");
  });

  test("empty spans honor an explicit expected denominator", () => {
    const report = evaluateCountSetCompleteness([], { expectedDenominator: 3 });
    expect(report.complete).toBe(false);
    expect(report.expectedDenominator).toBe(3);
    expect(report.missingCount).toBe(3);
    expect(report.reason).toBe("empty_set");
  });

  test("trims member keys without case folding and deduplicates exact keys", () => {
    const spans = [
      span("s1", "sess-a", "  Alpha "),
      span("s2", "sess-a", "alpha"),
      span("s3", "sess-b", "ALPHA "),
      span("s4", "sess-b", "beta"),
      span("s5", "sess-b", " alpha "),
    ];
    const report = evaluateCountSetCompleteness(spans);
    expect(report.complete).toBe(false);
    expect(report.uniqueMemberCount).toBe(4);
    expect(report.uniqueMembers).toEqual(["ALPHA", "Alpha", "alpha", "beta"]);
    expect(report.distinctSessionCount).toBe(2);
    expect(report.rawSpanCount).toBe(5);
    expect(report.expectedDenominator).toBeNull();
    expect(report.missingCount).toBe(0);
    expect(report.reason).toBe("incomplete_set_coverage");
  });

  test("recovers the same total from independent sessions", () => {
    const declared = 3;
    const spans = [
      span("s1", "sess-a", "one", { declaredTotal: declared }),
      span("s2", "sess-a", "two", { declaredTotal: declared }),
      span("s3", "sess-a", "three", { declaredTotal: declared }),
      span("s4", "sess-b", "one", { declaredTotal: declared }),
      span("s5", "sess-b", "two", { declaredTotal: declared }),
      span("s6", "sess-b", " three", { declaredTotal: declared }),
    ];
    const report = evaluateCountSetCompleteness(spans);
    expect(report.complete).toBe(true);
    expect(report.uniqueMemberCount).toBe(3);
    expect(report.uniqueMembers).toEqual(["one", "three", "two"]);
    expect(report.distinctSessionCount).toBe(2);
    expect(report.rawSpanCount).toBe(6);
    expect(report.expectedDenominator).toBe(3);
    expect(report.missingCount).toBe(0);
    expect(report.reason).toBe("complete_set");
  });

  test("uses the maximum valid declared total and explicit denominator", () => {
    const spans = [
      span("s1", "sess-a", "one", { declaredTotal: 4 }),
      span("s2", "sess-b", "one", { declaredTotal: 2 }),
      span("s3", "sess-b", "two", { declaredTotal: 3 }),
      span("s4", "sess-b", "three"),
    ];
    const report = evaluateCountSetCompleteness(spans, { expectedDenominator: 3 });
    expect(report.expectedDenominator).toBe(4);
    expect(report.complete).toBe(false);
    expect(report.missingCount).toBe(1);
    expect(report.reason).toBe("incomplete_set_coverage");

    const optionWins = evaluateCountSetCompleteness(spans, { expectedDenominator: 5 });
    expect(optionWins.expectedDenominator).toBe(5);
    expect(optionWins.missingCount).toBe(2);
    expect(optionWins.reason).toBe("incomplete_set_coverage");
  });

  test("floors finite fractional denominators and ignores non-positive or non-finite ones", () => {
    const spans = [
      span("s1", "sess-a", "one", { declaredTotal: 0 }),
      span("s2", "sess-a", "two", { declaredTotal: -1 }),
      span("s3", "sess-a", "three", { declaredTotal: 2.5 }),
      span("s4", "sess-a", "four", { declaredTotal: Number.NaN }),
      span("s5", "sess-a", "five", { declaredTotal: Number.POSITIVE_INFINITY }),
    ];
    const report = evaluateCountSetCompleteness(spans, { expectedDenominator: 1.5 });
    expect(report.expectedDenominator).toBe(2);
    expect(report.uniqueMemberCount).toBe(5);
    expect(report.complete).toBe(false);
    expect(report.missingCount).toBe(0);
    expect(report.reason).toBe("incomplete_set_coverage");
  });

  test("truncated source fails even with complete member coverage", () => {
    const spans = [
      span("s1", "sess-a", "one", { declaredTotal: 2 }),
      span("s2", "sess-a", "two", { declaredTotal: 2 }),
      span("s3", "sess-a", "three", { truncated: true }),
    ];
    const report = evaluateCountSetCompleteness(spans);
    expect(report.complete).toBe(false);
    expect(report.reason).toBe("truncated_source");
    expect(report.expectedDenominator).toBe(2);
    expect(report.uniqueMemberCount).toBe(3);
  });

  test("removing a member while holding raw span count fixed fails completeness", () => {
    const complete = [
      span("s1", "sess-a", "one", { declaredTotal: 4 }),
      span("s2", "sess-a", "two", { declaredTotal: 4 }),
      span("s3", "sess-a", "three", { declaredTotal: 4 }),
      span("s4", "sess-a", "four", { declaredTotal: 4 }),
    ];
    const before = evaluateCountSetCompleteness(complete);
    expect(before.complete).toBe(true);
    expect(before.reason).toBe("complete_set");

    const swapped = [
      span("s1", "sess-a", "one", { declaredTotal: 4 }),
      span("s2", "sess-a", "two", { declaredTotal: 4 }),
      span("s3", "sess-a", "three", { declaredTotal: 4 }),
      span("s4", "sess-a", "one", { declaredTotal: 4 }),
    ];
    const after = evaluateCountSetCompleteness(swapped);
    expect(after.rawSpanCount).toBe(before.rawSpanCount);
    expect(after.uniqueMemberCount).toBe(3);
    expect(after.complete).toBe(false);
    expect(after.missingCount).toBe(1);
    expect(after.reason).toBe("incomplete_set_coverage");
  });

  test("coverage above the declared denominator is conservative incomplete coverage", () => {
    const spans = [
      span("s1", "sess-a", "one", { declaredTotal: 2 }),
      span("s2", "sess-a", "two", { declaredTotal: 2 }),
      span("s3", "sess-a", "three", { declaredTotal: 2 }),
    ];
    const report = evaluateCountSetCompleteness(spans);
    expect(report.complete).toBe(false);
    expect(report.missingCount).toBe(0);
    expect(report.reason).toBe("incomplete_set_coverage");
  });
});
