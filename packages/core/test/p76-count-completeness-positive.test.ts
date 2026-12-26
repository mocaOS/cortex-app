/**
 * Independent positive control for the Wave 76 count completeness set.
 *
 * Imports only the frozen consumer surface from
 * `../src/p76-count-completeness.ts` and checks the positive recovery path:
 * members repeated across multiple spans from independent sessions collapse
 * into one exact unique total with a complete-set verdict.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_COUNT_COMPLETENESS_SCHEMA,
  evaluateCountSetCompleteness,
  type CountCompletenessReport,
  type CountMemberSpan,
} from "../src/p76-count-completeness.ts";

const SORTED_UNIQUE_MEMBERS = ["member-a", "member-b", "member-c"];
const DECLARED_TOTAL = 3;

const SPANS_ACROSS_INDEPENDENT_SESSIONS: readonly CountMemberSpan[] = [
  {
    id: "span-1",
    sessionId: "session-alpha",
    memberKey: "member-a",
    text: "The rollout list includes member-a in the first session.",
    declaredTotal: DECLARED_TOTAL,
  },
  {
    id: "span-2",
    sessionId: "session-alpha",
    memberKey: "member-b",
    text: "The rollout list includes member-b in the first session.",
    declaredTotal: DECLARED_TOTAL,
  },
  {
    id: "span-3",
    sessionId: "session-beta",
    memberKey: "member-b",
    text: "The second independent session repeats member-b as a distinct span.",
    declaredTotal: DECLARED_TOTAL,
  },
  {
    id: "span-4",
    sessionId: "session-gamma",
    memberKey: "member-c",
    text: "The third independent session contributes member-c.",
    declaredTotal: DECLARED_TOTAL,
  },
  {
    id: "span-5",
    sessionId: "session-gamma",
    memberKey: "member-a",
    text: "The third independent session also repeats member-a from an earlier session.",
    declaredTotal: DECLARED_TOTAL,
  },
];

function sortedUniqueMembers(report: CountCompletenessReport): string[] {
  return [...report.uniqueMembers].sort();
}

describe("p76 count completeness positive control", () => {
  test("recovers one complete unique total from repeated members across independent sessions", () => {
    const report = evaluateCountSetCompleteness(SPANS_ACROSS_INDEPENDENT_SESSIONS);

    expect(report.schema).toBe(P76_COUNT_COMPLETENESS_SCHEMA);
    expect(report.complete).toBe(true);
    expect(report.reason).toBe("complete_set");
    expect(report.uniqueMemberCount).toBe(3);
    expect(sortedUniqueMembers(report)).toEqual(SORTED_UNIQUE_MEMBERS);
    expect(report.distinctSessionCount).toBe(3);
    expect(report.rawSpanCount).toBe(5);
  });

  test("keeps the same unique total and zero missing count across span orderings", () => {
    const reversedSpans = [...SPANS_ACROSS_INDEPENDENT_SESSIONS].reverse();
    const first = evaluateCountSetCompleteness(SPANS_ACROSS_INDEPENDENT_SESSIONS, {
      expectedDenominator: DECLARED_TOTAL,
    });
    const second = evaluateCountSetCompleteness(reversedSpans, {
      expectedDenominator: DECLARED_TOTAL,
    });

    expect(first.complete).toBe(true);
    expect(first.reason).toBe("complete_set");
    expect(first.uniqueMemberCount).toBe(3);
    expect(first.expectedDenominator).toBe(3);
    expect(first.missingCount).toBe(0);
    expect(first.distinctSessionCount).toBe(3);
    expect(first.rawSpanCount).toBe(5);

    expect(second.complete).toBe(true);
    expect(second.reason).toBe("complete_set");
    expect(second.uniqueMemberCount).toBe(first.uniqueMemberCount);
    expect(sortedUniqueMembers(second)).toEqual(sortedUniqueMembers(first));
    expect(second.expectedDenominator).toBe(first.expectedDenominator);
    expect(second.missingCount).toBe(first.missingCount);
    expect(second.distinctSessionCount).toBe(first.distinctSessionCount);
    expect(second.rawSpanCount).toBe(first.rawSpanCount);
  });
});
