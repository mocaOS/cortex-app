import { describe, expect, test } from "bun:test";
import {
  P76_BITEMPORAL_SUFFICIENCY_SCHEMA,
  selectApplicableBitemporalSpans,
  type BitemporalSpan,
} from "../src/p76-bitemporal-sufficiency.ts";

function span(overrides: Partial<BitemporalSpan> & { id: string }): BitemporalSpan {
  return {
    text: `text-${overrides.id}`,
    validFromMs: 1_000,
    recordedAtMs: 1_000,
    ...overrides,
  };
}

describe("selectApplicableBitemporalSpans", () => {
  test("returns no_spans for an empty span list", () => {
    const result = selectApplicableBitemporalSpans([], {
      asOfValidMs: 2_000,
      asOfRecordedMs: 2_000,
    });

    expect(result).toEqual({
      schema: P76_BITEMPORAL_SUFFICIENCY_SCHEMA,
      applicable: [],
      rejectedFutureValidIds: [],
      rejectedExpiredIds: [],
      rejectedUnrecordedIds: [],
      reason: "no_spans",
    });
  });

  test("selects a span effective and recorded at both query clocks", () => {
    const applicableSpan = span({
      id: "s1",
      validFromMs: 1_000,
      validUntilMs: 5_000,
      recordedAtMs: 1_500,
    });
    const result = selectApplicableBitemporalSpans([applicableSpan], {
      asOfValidMs: 2_000,
      asOfRecordedMs: 2_000,
    });

    expect(result.schema).toBe(P76_BITEMPORAL_SUFFICIENCY_SCHEMA);
    expect(result.applicable).toEqual([applicableSpan]);
    expect(result.reason).toBe("applicable_found");
    expect(result.rejectedFutureValidIds).toEqual([]);
    expect(result.rejectedExpiredIds).toEqual([]);
    expect(result.rejectedUnrecordedIds).toEqual([]);
  });

  test("treats inclusive boundaries as applicable and exclusive until as expired", () => {
    const atStart = span({
      id: "start",
      validFromMs: 2_000,
      recordedAtMs: 2_000,
    });
    const atUntil = span({
      id: "until",
      validFromMs: 1_000,
      validUntilMs: 2_000,
      recordedAtMs: 1_000,
    });
    const openEnded = span({
      id: "open",
      validFromMs: 1_000,
      validUntilMs: null,
      recordedAtMs: 1_000,
    });
    const result = selectApplicableBitemporalSpans([atStart, atUntil, openEnded], {
      asOfValidMs: 2_000,
      asOfRecordedMs: 2_000,
    });

    expect(result.applicable.map((s) => s.id)).toEqual(["start", "open"]);
    expect(result.rejectedExpiredIds).toEqual(["until"]);
    expect(result.reason).toBe("applicable_found");
  });

  test("rejects a span recorded after the recorded-time clock", () => {
    const late = span({
      id: "late",
      validFromMs: 1_000,
      recordedAtMs: 2_001,
    });
    const result = selectApplicableBitemporalSpans([late], {
      asOfValidMs: 3_000,
      asOfRecordedMs: 2_000,
    });

    expect(result.applicable).toEqual([]);
    expect(result.rejectedUnrecordedIds).toEqual(["late"]);
    expect(result.rejectedFutureValidIds).toEqual([]);
    expect(result.rejectedExpiredIds).toEqual([]);
    expect(result.reason).toBe("expired_or_unrecorded");
  });

  test("rejects a span that is not yet effective at the valid-time clock", () => {
    const future = span({
      id: "future",
      validFromMs: 2_001,
      recordedAtMs: 1_000,
    });
    const result = selectApplicableBitemporalSpans([future], {
      asOfValidMs: 2_000,
      asOfRecordedMs: 2_000,
    });

    expect(result.applicable).toEqual([]);
    expect(result.rejectedFutureValidIds).toEqual(["future"]);
    expect(result.rejectedUnrecordedIds).toEqual([]);
    expect(result.reason).toBe("not_yet_effective");
  });

  test("unrecorded takes precedence over future-valid classification", () => {
    const both = span({
      id: "both",
      validFromMs: 2_001,
      recordedAtMs: 2_001,
    });
    const futureOnly = span({
      id: "future-only",
      validFromMs: 2_001,
      recordedAtMs: 1_000,
    });
    const result = selectApplicableBitemporalSpans([both, futureOnly], {
      asOfValidMs: 2_000,
      asOfRecordedMs: 2_000,
    });

    expect(result.rejectedUnrecordedIds).toEqual(["both"]);
    expect(result.rejectedFutureValidIds).toEqual(["future-only"]);
    expect(result.reason).toBe("not_yet_effective");
  });

  test("rejects expired spans and reports expired_or_unrecorded when nothing matches", () => {
    const expired = span({
      id: "old",
      validFromMs: 100,
      validUntilMs: 500,
      recordedAtMs: 100,
    });
    const result = selectApplicableBitemporalSpans([expired], {
      asOfValidMs: 1_000,
      asOfRecordedMs: 1_000,
    });

    expect(result.applicable).toEqual([]);
    expect(result.rejectedExpiredIds).toEqual(["old"]);
    expect(result.reason).toBe("expired_or_unrecorded");
  });

  test("suppresses a span when its superseding span is applicable at both clocks", () => {
    const original = span({
      id: "policy-v1",
      validFromMs: 1_000,
      validUntilMs: 5_000,
      recordedAtMs: 1_000,
      supersededById: "policy-v2",
    });
    const replacement = span({
      id: "policy-v2",
      validFromMs: 2_000,
      validUntilMs: 5_000,
      recordedAtMs: 2_000,
    });
    const result = selectApplicableBitemporalSpans([original, replacement], {
      asOfValidMs: 3_000,
      asOfRecordedMs: 3_000,
    });

    expect(result.applicable.map((s) => s.id)).toEqual(["policy-v2"]);
    expect(result.reason).toBe("applicable_found");
    expect(result.rejectedFutureValidIds).toEqual([]);
    expect(result.rejectedExpiredIds).toEqual([]);
    expect(result.rejectedUnrecordedIds).toEqual([]);
  });

  test("keeps the historical span when the superseding span is not yet effective", () => {
    const original = span({
      id: "policy-v1",
      validFromMs: 1_000,
      validUntilMs: 5_000,
      recordedAtMs: 1_000,
      supersededById: "policy-v2",
    });
    const notYetEffective = span({
      id: "policy-v2",
      validFromMs: 2_001,
      validUntilMs: 5_000,
      recordedAtMs: 1_500,
    });
    const result = selectApplicableBitemporalSpans(
      [original, notYetEffective],
      { asOfValidMs: 2_000, asOfRecordedMs: 2_000 },
    );

    expect(result.applicable.map((s) => s.id)).toEqual(["policy-v1"]);
    expect(result.rejectedFutureValidIds).toEqual(["policy-v2"]);
    expect(result.reason).toBe("applicable_found");
  });

  test("keeps the historical span when the superseding span is not yet recorded", () => {
    const original = span({
      id: "policy-v1",
      validFromMs: 1_000,
      validUntilMs: 5_000,
      recordedAtMs: 1_000,
      supersededById: "policy-v2",
    });
    const notYetRecorded = span({
      id: "policy-v2",
      validFromMs: 1_000,
      validUntilMs: 5_000,
      recordedAtMs: 1_501,
    });
    const result = selectApplicableBitemporalSpans(
      [original, notYetRecorded],
      { asOfValidMs: 2_000, asOfRecordedMs: 1_500 },
    );

    expect(result.applicable.map((s) => s.id)).toEqual(["policy-v1"]);
    expect(result.rejectedUnrecordedIds).toEqual(["policy-v2"]);
    expect(result.reason).toBe("applicable_found");
  });

  test("keeps the historical span when the superseding span is expired or missing", () => {
    const original = span({
      id: "policy-v1",
      validFromMs: 1_000,
      validUntilMs: 5_000,
      recordedAtMs: 1_000,
      supersededById: "policy-v2",
    });
    const expiredReplacement = span({
      id: "policy-v2",
      validFromMs: 500,
      validUntilMs: 900,
      recordedAtMs: 500,
    });
    const danglingOriginal = span({
      id: "policy-v0",
      validFromMs: 800,
      validUntilMs: 5_000,
      recordedAtMs: 800,
      supersededById: "missing-span",
    });
    const result = selectApplicableBitemporalSpans(
      [original, expiredReplacement, danglingOriginal],
      { asOfValidMs: 2_000, asOfRecordedMs: 2_000 },
    );

    expect(result.applicable.map((s) => s.id)).toEqual([
      "policy-v1",
      "policy-v0",
    ]);
    expect(result.rejectedExpiredIds).toEqual(["policy-v2"]);
  });

  test("sorts applicable spans by validFrom DESC, recordedAt DESC, id ASC", () => {
    const spans = [
      span({ id: "b", validFromMs: 3_000, recordedAtMs: 1_000 }),
      span({ id: "a", validFromMs: 3_000, recordedAtMs: 1_000 }),
      span({ id: "c", validFromMs: 3_000, recordedAtMs: 1_500 }),
      span({ id: "d", validFromMs: 2_000, recordedAtMs: 2_000 }),
    ];
    const result = selectApplicableBitemporalSpans(spans, {
      asOfValidMs: 4_000,
      asOfRecordedMs: 4_000,
    });

    expect(result.applicable.map((s) => s.id)).toEqual(["c", "a", "b", "d"]);
  });

  test("confirms a historical decision before a later correction while respecting both clocks", () => {
    const initial = span({
      id: "limit-2025",
      text: "Annual limit is 1000.",
      validFromMs: 1_000,
      validUntilMs: 3_000,
      recordedAtMs: 1_000,
      supersededById: "limit-2026",
    });
    const correction = span({
      id: "limit-2026",
      text: "Annual limit corrected to 1500.",
      validFromMs: 3_000,
      validUntilMs: 6_000,
      recordedAtMs: 4_000,
    });

    const historical = selectApplicableBitemporalSpans([initial, correction], {
      asOfValidMs: 2_500,
      asOfRecordedMs: 2_500,
    });
    expect(historical.applicable.map((s) => s.id)).toEqual(["limit-2025"]);
    expect(historical.applicable[0]?.text).toBe("Annual limit is 1000.");
    expect(historical.rejectedUnrecordedIds).toEqual(["limit-2026"]);
    expect(historical.reason).toBe("applicable_found");

    const corrected = selectApplicableBitemporalSpans([initial, correction], {
      asOfValidMs: 4_000,
      asOfRecordedMs: 4_000,
    });
    expect(corrected.applicable.map((s) => s.id)).toEqual(["limit-2026"]);
    expect(corrected.rejectedExpiredIds).toEqual(["limit-2025"]);
    expect(corrected.reason).toBe("applicable_found");
  });

  test("does not mutate input spans or clocks", () => {
    const spans: BitemporalSpan[] = [
      span({ id: "z", validFromMs: 1_000, recordedAtMs: 1_000 }),
      span({ id: "a", validFromMs: 1_000, recordedAtMs: 1_000 }),
    ];
    const before = spans.map((s) => s.id);
    const clocks = { asOfValidMs: 2_000, asOfRecordedMs: 2_000 };

    const result = selectApplicableBitemporalSpans(spans, clocks);

    expect(spans.map((s) => s.id)).toEqual(before);
    expect(clocks).toEqual({ asOfValidMs: 2_000, asOfRecordedMs: 2_000 });
    expect(result.applicable.map((s) => s.id)).toEqual(["a", "z"]);
  });
});
