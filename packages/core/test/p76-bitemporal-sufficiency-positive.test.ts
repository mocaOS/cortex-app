/**
 * Independent positive control for the Wave 76 bitemporal sufficiency selector.
 *
 * Confirms a historical decision at query clocks that precede a later
 * correction, then confirms the correction once both clocks reach its recorded
 * and valid-time boundaries and the superseded historical span is suppressed.
 */

import { describe, expect, test } from "bun:test";

import {
  P76_BITEMPORAL_SUFFICIENCY_SCHEMA,
  selectApplicableBitemporalSpans,
  type BitemporalClockQuery,
  type BitemporalSelectionResult,
  type BitemporalSpan,
} from "../src/p76-bitemporal-sufficiency.ts";

const DAY_MS = 86_400_000;
const BASE_MS = 1_700_000_000_000;

const CORRECTION_RECORDED_MS = BASE_MS + 10 * DAY_MS;
const CORRECTION_EFFECTIVE_MS = BASE_MS + 12 * DAY_MS;

const HISTORICAL_ID = "span:historical-decision";
const CORRECTION_ID = "span:correction";

const historicalDecision: BitemporalSpan = {
  id: HISTORICAL_ID,
  text: "Travel reimbursement is $50 per day.",
  validFromMs: BASE_MS,
  validUntilMs: null,
  recordedAtMs: BASE_MS,
  supersededById: CORRECTION_ID,
};

const correction: BitemporalSpan = {
  id: CORRECTION_ID,
  text: "Correction: travel reimbursement is $75 per day.",
  validFromMs: CORRECTION_EFFECTIVE_MS,
  validUntilMs: null,
  recordedAtMs: CORRECTION_RECORDED_MS,
  supersededById: null,
};

const spans: readonly BitemporalSpan[] = [historicalDecision, correction];

function applicableIds(result: BitemporalSelectionResult): string[] {
  return result.applicable.map((span) => span.id);
}

describe("p76 bitemporal sufficiency positive control", () => {
  test("confirms the historical decision before a later correction", () => {
    const clocks: BitemporalClockQuery = {
      asOfValidMs: BASE_MS + 5 * DAY_MS,
      asOfRecordedMs: BASE_MS + 6 * DAY_MS,
    };

    const result = selectApplicableBitemporalSpans(spans, clocks);

    expect(result.schema).toBe(P76_BITEMPORAL_SUFFICIENCY_SCHEMA);
    expect(applicableIds(result)).toEqual([HISTORICAL_ID]);
    expect(result.applicable[0]?.text).toBe(historicalDecision.text);
    expect(result.reason).toBe("applicable_found");

    const correctionRejected =
      result.rejectedFutureValidIds.includes(CORRECTION_ID) ||
      result.rejectedUnrecordedIds.includes(CORRECTION_ID);
    expect(correctionRejected).toBe(true);
    expect(applicableIds(result)).not.toContain(CORRECTION_ID);
  });

  test("selects the correction and suppresses the superseded historical span once it takes effect", () => {
    const clocks: BitemporalClockQuery = {
      asOfValidMs: CORRECTION_EFFECTIVE_MS + DAY_MS,
      asOfRecordedMs: CORRECTION_RECORDED_MS + DAY_MS,
    };

    const result = selectApplicableBitemporalSpans(spans, clocks);

    expect(result.schema).toBe(P76_BITEMPORAL_SUFFICIENCY_SCHEMA);
    expect(applicableIds(result)).toEqual([CORRECTION_ID]);
    expect(result.applicable[0]?.text).toBe(correction.text);
    expect(result.reason).toBe("applicable_found");
    expect(applicableIds(result)).not.toContain(HISTORICAL_ID);
    expect(result.rejectedFutureValidIds).toEqual([]);
    expect(result.rejectedUnrecordedIds).toEqual([]);
  });
});
