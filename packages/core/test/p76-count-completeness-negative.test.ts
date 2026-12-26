/**
 * Independent negative/failure controls for set-count completeness.
 *
 * These tests import only the frozen contract from
 * "../src/p76-count-completeness.ts" and verify that:
 *   1. removing one member of a three-member set while duplicating another
 *      member to keep rawSpanCount fixed at 3 is detected as incomplete,
 *   2. a truncated source is never reported as a complete set.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_COUNT_COMPLETENESS_SCHEMA,
  evaluateCountSetCompleteness,
  type CountCompletenessReport,
  type CountMemberSpan,
} from "../src/p76-count-completeness.ts";

const EXPECTED_TOTAL = 3;

function assertReportShape(report: CountCompletenessReport): void {
  const schema: typeof P76_COUNT_COMPLETENESS_SCHEMA = report.schema;
  expect(schema).toBe(P76_COUNT_COMPLETENESS_SCHEMA);
  expect(report.schema).toBe("cortex/p76-count-completeness@1");
  expect(Array.isArray(report.uniqueMembers)).toBe(true);
  expect(Number.isInteger(report.uniqueMemberCount)).toBe(true);
  expect(Number.isInteger(report.distinctSessionCount)).toBe(true);
  expect(Number.isInteger(report.rawSpanCount)).toBe(true);
  expect(Number.isInteger(report.missingCount)).toBe(true);
  expect(report.uniqueMembers.length).toBe(report.uniqueMemberCount);
}

describe("p76 count-completeness independent negative controls", () => {
  test("baseline: three distinct members satisfy declaredTotal 3", () => {
    const spans: CountMemberSpan[] = [
      {
        id: "baseline-span-1",
        sessionId: "session-a",
        memberKey: "member-alpha",
        text: "member alpha was listed",
        declaredTotal: EXPECTED_TOTAL,
      },
      {
        id: "baseline-span-2",
        sessionId: "session-a",
        memberKey: "member-beta",
        text: "member beta was listed",
        declaredTotal: EXPECTED_TOTAL,
      },
      {
        id: "baseline-span-3",
        sessionId: "session-b",
        memberKey: "member-gamma",
        text: "member gamma was listed",
        declaredTotal: EXPECTED_TOTAL,
      },
    ];

    const report = evaluateCountSetCompleteness(spans, {
      expectedDenominator: EXPECTED_TOTAL,
    });

    assertReportShape(report);
    expect(report.complete).toBe(true);
    expect(report.reason).toBe("complete_set");
    expect(report.rawSpanCount).toBe(3);
    expect(report.uniqueMemberCount).toBe(3);
    expect(report.missingCount).toBe(0);
  });

  test("drops one of three members and duplicates another while holding rawSpanCount at 3", () => {
    // Baseline members: alpha, beta, gamma.
    // Negative: gamma removed, alpha repeated in a second session.
    // Passage count stays fixed at 3, but unique coverage is only 2 of 3.
    const spans: CountMemberSpan[] = [
      {
        id: "passage-1",
        sessionId: "session-a",
        memberKey: "member-alpha",
        text: "member alpha was listed",
        declaredTotal: EXPECTED_TOTAL,
      },
      {
        id: "passage-2",
        sessionId: "session-a",
        memberKey: "member-beta",
        text: "member beta was listed",
        declaredTotal: EXPECTED_TOTAL,
      },
      {
        id: "passage-3",
        sessionId: "session-b",
        memberKey: "member-alpha",
        text: "member alpha was listed again",
        declaredTotal: EXPECTED_TOTAL,
      },
    ];

    const report = evaluateCountSetCompleteness(spans, {
      expectedDenominator: EXPECTED_TOTAL,
    });

    assertReportShape(report);
    expect(report.rawSpanCount).toBe(3);
    expect(report.uniqueMemberCount).toBe(2);
    expect(report.missingCount).toBe(1);
    expect(report.complete).toBe(false);
    expect(report.reason).toBe("incomplete_set_coverage");
    expect(new Set(report.uniqueMembers).size).toBe(2);
    expect(report.uniqueMembers).toContain("member-alpha");
    expect(report.uniqueMembers).toContain("member-beta");
    expect(report.uniqueMembers).not.toContain("member-gamma");
  });

  test("truncated source returns incomplete with truncated_source", () => {
    const spans: CountMemberSpan[] = [
      {
        id: "truncated-span-1",
        sessionId: "session-a",
        memberKey: "member-alpha",
        text: "member alpha was captured from a truncated source",
        declaredTotal: 1,
        truncated: true,
      },
    ];

    const report = evaluateCountSetCompleteness(spans, {
      expectedDenominator: 1,
    });

    assertReportShape(report);
    expect(report.complete).toBe(false);
    expect(report.reason).toBe("truncated_source");
    expect(report.reason).not.toBe("complete_set");
  });

  test("truncated source overrides otherwise complete three-member coverage", () => {
    const spans: CountMemberSpan[] = [
      {
        id: "mixed-span-1",
        sessionId: "session-a",
        memberKey: "member-alpha",
        text: "member alpha was listed",
        declaredTotal: EXPECTED_TOTAL,
      },
      {
        id: "mixed-span-2",
        sessionId: "session-a",
        memberKey: "member-beta",
        text: "member beta was listed",
        declaredTotal: EXPECTED_TOTAL,
        truncated: true,
      },
      {
        id: "mixed-span-3",
        sessionId: "session-b",
        memberKey: "member-gamma",
        text: "member gamma was listed",
        declaredTotal: EXPECTED_TOTAL,
      },
    ];

    const report = evaluateCountSetCompleteness(spans, {
      expectedDenominator: EXPECTED_TOTAL,
    });

    assertReportShape(report);
    expect(report.complete).toBe(false);
    expect(report.reason).toBe("truncated_source");
    expect(report.rawSpanCount).toBe(3);
  });
});
