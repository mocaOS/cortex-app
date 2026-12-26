/**
 * Independent negative/failure controls for bitemporal sufficiency selection.
 *
 * These cases prove selectApplicableBitemporalSpans never treats a policy as
 * applicable when either clock excludes it: a newer policy not yet effective
 * by valid time, a policy not yet recorded by recorded time, or a policy whose
 * validity interval has already expired at the query's valid-time clock.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_BITEMPORAL_SUFFICIENCY_SCHEMA,
  selectApplicableBitemporalSpans,
  type BitemporalClockQuery,
  type BitemporalSpan,
} from "../src/p76-bitemporal-sufficiency.ts";

function makeSpan(overrides: Partial<BitemporalSpan> = {}): BitemporalSpan {
  return {
    id: "policy-current",
    text: "Notice period is fourteen days.",
    validFromMs: 1_000,
    validUntilMs: null,
    recordedAtMs: 1_000,
    supersededById: null,
    ...overrides,
  };
}

describe("selectApplicableBitemporalSpans negative controls", () => {
  test("newer policy with validFromMs greater than asOfValidMs is rejected as not yet effective", () => {
    const futurePolicy = makeSpan({
      id: "policy-newer-future",
      text: "Notice period becomes thirty days.",
      validFromMs: 5_000,
      validUntilMs: null,
      recordedAtMs: 1_000,
    });
    const clocks: BitemporalClockQuery = {
      asOfValidMs: 2_000,
      asOfRecordedMs: 2_000,
    };

    const result = selectApplicableBitemporalSpans([futurePolicy], clocks);

    expect(result.schema).toBe(P76_BITEMPORAL_SUFFICIENCY_SCHEMA);
    expect(result.applicable).toEqual([]);
    expect(result.rejectedFutureValidIds).toEqual(["policy-newer-future"]);
    expect(result.rejectedExpiredIds).toEqual([]);
    expect(result.rejectedUnrecordedIds).toEqual([]);
    expect(result.reason).toBe("not_yet_effective");
  });

  test("future policy is not rescued by an otherwise sufficient recorded clock", () => {
    const futurePolicy = makeSpan({
      id: "policy-newer-future-recorded-early",
      validFromMs: 9_000,
      recordedAtMs: 1_500,
    });

    const result = selectApplicableBitemporalSpans([futurePolicy], {
      asOfValidMs: 8_999,
      asOfRecordedMs: 10_000,
    });

    expect(result.applicable).toEqual([]);
    expect(result.rejectedFutureValidIds).toEqual([
      "policy-newer-future-recorded-early",
    ]);
    expect(result.reason).toBe("not_yet_effective");
  });

  test("policy with recordedAtMs greater than asOfRecordedMs is rejected as unrecorded", () => {
    const lateRecordedPolicy = makeSpan({
      id: "policy-recorded-later",
      validFromMs: 1_000,
      validUntilMs: null,
      recordedAtMs: 4_000,
    });
    const clocks: BitemporalClockQuery = {
      asOfValidMs: 3_000,
      asOfRecordedMs: 3_000,
    };

    const result = selectApplicableBitemporalSpans([lateRecordedPolicy], clocks);

    expect(result.schema).toBe(P76_BITEMPORAL_SUFFICIENCY_SCHEMA);
    expect(result.applicable).toEqual([]);
    expect(result.rejectedUnrecordedIds).toEqual(["policy-recorded-later"]);
    expect(result.rejectedFutureValidIds).toEqual([]);
    expect(result.rejectedExpiredIds).toEqual([]);
    expect(result.reason).toBe("expired_or_unrecorded");
  });

  test("expired policy with validUntilMs at or before asOfValidMs is rejected as expired", () => {
    const expiredPolicy = makeSpan({
      id: "policy-expired-earlier",
      validFromMs: 1_000,
      validUntilMs: 2_000,
      recordedAtMs: 1_000,
    });
    const boundaryExpiredPolicy = makeSpan({
      id: "policy-expired-boundary",
      validFromMs: 1_000,
      validUntilMs: 3_000,
      recordedAtMs: 1_000,
    });
    const clocks: BitemporalClockQuery = {
      asOfValidMs: 3_000,
      asOfRecordedMs: 3_000,
    };

    const result = selectApplicableBitemporalSpans(
      [expiredPolicy, boundaryExpiredPolicy],
      clocks,
    );

    expect(result.schema).toBe(P76_BITEMPORAL_SUFFICIENCY_SCHEMA);
    expect(result.applicable).toEqual([]);
    expect(result.rejectedExpiredIds).toEqual([
      "policy-expired-earlier",
      "policy-expired-boundary",
    ]);
    expect(result.rejectedFutureValidIds).toEqual([]);
    expect(result.rejectedUnrecordedIds).toEqual([]);
    expect(result.reason).toBe("expired_or_unrecorded");
  });
});
