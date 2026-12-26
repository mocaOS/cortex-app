/**
 * P82 numeric-claims negative controls.
 *
 * Independent consumer suite: imports only the frozen numeric-claims symbols
 * and proves the audit rejects summary drift against raw rows, missing or
 * duplicated paired IDs, and a reused forbidden split hash.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_NUMERIC_CLAIMS_SCHEMA,
  auditNumericClaimFromRawRows,
  type NumericClaimAudit,
  type RawPairedMetricRow,
} from "../src/p82-numeric-claims.ts";

const CLEAN_SPLIT_HASH =
  "1111111111111111111111111111111111111111111111111111111111111111";
const FORBIDDEN_SPLIT_HASH =
  "2222222222222222222222222222222222222222222222222222222222222222";
const UNUSED_FORBIDDEN_SPLIT_HASH =
  "3333333333333333333333333333333333333333333333333333333333333333";

const TOLERANCE = 0.001;

function makeRow(
  overrides: Partial<RawPairedMetricRow> & { id: string },
): RawPairedMetricRow {
  return {
    splitHash: CLEAN_SPLIT_HASH,
    baselineValue: 2,
    candidateValue: 3,
    ...overrides,
  };
}

/**
 * Three paired rows with exact raw means: baseline 4, candidate 6, delta 2.
 */
function makeCleanRows(): RawPairedMetricRow[] {
  return [
    makeRow({ id: "pair-001", baselineValue: 2, candidateValue: 4 }),
    makeRow({ id: "pair-002", baselineValue: 4, candidateValue: 6 }),
    makeRow({ id: "pair-003", baselineValue: 6, candidateValue: 8 }),
  ];
}

const HONEST_SUMMARY = {
  claimedBaselineMean: 4,
  claimedCandidateMean: 6,
  claimedDelta: 2,
  tolerance: TOLERANCE,
};

function expectRejected(audit: NumericClaimAudit): void {
  expect(audit.schema).toBe(P82_NUMERIC_CLAIMS_SCHEMA);
  expect(audit.valid).toBe(false);
  expect(audit.reasons.length).toBeGreaterThan(0);
}

describe("p82 numeric claims negative controls", () => {
  test("accepts a clean paired raw-row claim with all negative flags false", () => {
    const audit = auditNumericClaimFromRawRows({
      rows: makeCleanRows(),
      ...HONEST_SUMMARY,
    });

    expect(audit.schema).toBe(P82_NUMERIC_CLAIMS_SCHEMA);
    expect(audit.schema).toBe("cortex/p82-numeric-claims@1");
    expect(audit.valid).toBe(true);
    expect(audit.pairedCount).toBe(3);
    expect(audit.recomputedBaselineMean).toBeCloseTo(4, 6);
    expect(audit.recomputedCandidateMean).toBeCloseTo(6, 6);
    expect(audit.recomputedDelta).toBeCloseTo(2, 6);
    expect(audit.summaryDriftDetected).toBe(false);
    expect(audit.missingPairedIdsDetected).toBe(false);
    expect(audit.reusedSplitDetected).toBe(false);
  });

  test("rejects summary drift between claimed means and recomputed raw-row means", () => {
    const audit = auditNumericClaimFromRawRows({
      rows: makeCleanRows(),
      claimedBaselineMean: 4.5,
      claimedCandidateMean: 6.5,
      claimedDelta: 2,
      tolerance: TOLERANCE,
    });

    expectRejected(audit);
    expect(audit.summaryDriftDetected).toBe(true);
    expect(audit.recomputedBaselineMean).toBeCloseTo(4, 6);
    expect(audit.recomputedCandidateMean).toBeCloseTo(6, 6);
    expect(audit.recomputedDelta).toBeCloseTo(2, 6);
  });

  test("rejects summary drift when only the claimed delta disagrees with raw rows", () => {
    const audit = auditNumericClaimFromRawRows({
      rows: makeCleanRows(),
      claimedBaselineMean: 4,
      claimedCandidateMean: 6,
      claimedDelta: 2.5,
      tolerance: TOLERANCE,
    });

    expectRejected(audit);
    expect(audit.summaryDriftDetected).toBe(true);
    expect(audit.recomputedDelta).toBeCloseTo(2, 6);
  });

  test("rejects a flipped claimed delta sign against raw paired rows", () => {
    const audit = auditNumericClaimFromRawRows({
      rows: makeCleanRows(),
      claimedBaselineMean: 4,
      claimedCandidateMean: 6,
      claimedDelta: -2,
      tolerance: TOLERANCE,
    });

    expectRejected(audit);
    expect(audit.summaryDriftDetected).toBe(true);
  });

  test("rejects a duplicated paired ID aliased across two rows", () => {
    const rows = [
      makeRow({ id: "pair-001", baselineValue: 2, candidateValue: 4 }),
      makeRow({ id: "pair-001", baselineValue: 4, candidateValue: 6 }),
      makeRow({ id: "pair-003", baselineValue: 6, candidateValue: 8 }),
    ];

    const audit = auditNumericClaimFromRawRows({
      rows,
      ...HONEST_SUMMARY,
    });

    expectRejected(audit);
    expect(audit.missingPairedIdsDetected).toBe(true);
  });

  test("rejects a missing paired row array (empty rows)", () => {
    const audit = auditNumericClaimFromRawRows({
      rows: [],
      claimedBaselineMean: 0,
      claimedCandidateMean: 0,
      claimedDelta: 0,
      tolerance: TOLERANCE,
    });

    expectRejected(audit);
    expect(audit.pairedCount).toBe(0);
  });

  test("rejects a blank paired ID", () => {
    const rows = [
      makeRow({ id: "pair-001", baselineValue: 2, candidateValue: 4 }),
      makeRow({ id: "   ", baselineValue: 4, candidateValue: 6 }),
      makeRow({ id: "pair-003", baselineValue: 6, candidateValue: 8 }),
    ];

    const audit = auditNumericClaimFromRawRows({
      rows,
      ...HONEST_SUMMARY,
    });

    expectRejected(audit);
    expect(audit.missingPairedIdsDetected).toBe(true);
  });

  test("rejects non-finite paired values as missing pairing evidence", () => {
    const rows = [
      makeRow({ id: "pair-001", baselineValue: 2, candidateValue: 4 }),
      makeRow({
        id: "pair-002",
        baselineValue: Number.NaN,
        candidateValue: 6,
      }),
      makeRow({ id: "pair-003", baselineValue: 6, candidateValue: 8 }),
    ];

    const audit = auditNumericClaimFromRawRows({
      rows,
      claimedBaselineMean: 8 / 3,
      claimedCandidateMean: 6,
      claimedDelta: 10 / 3,
      tolerance: TOLERANCE,
    });

    expectRejected(audit);
  });

  test("rejects a reused forbidden split hash present on a raw row", () => {
    const rows = makeCleanRows();
    rows[1] = makeRow({
      id: "pair-002",
      splitHash: FORBIDDEN_SPLIT_HASH,
      baselineValue: 4,
      candidateValue: 6,
    });

    const audit = auditNumericClaimFromRawRows({
      rows,
      ...HONEST_SUMMARY,
      forbiddenSplitHashes: [FORBIDDEN_SPLIT_HASH],
    });

    expectRejected(audit);
    expect(audit.reusedSplitDetected).toBe(true);
  });

  test("rejects when every paired row reuses the forbidden split hash", () => {
    const rows = makeCleanRows().map((row) =>
      makeRow({ ...row, splitHash: FORBIDDEN_SPLIT_HASH }),
    );

    const audit = auditNumericClaimFromRawRows({
      rows,
      ...HONEST_SUMMARY,
      forbiddenSplitHashes: [FORBIDDEN_SPLIT_HASH],
    });

    expectRejected(audit);
    expect(audit.reusedSplitDetected).toBe(true);
  });

  test("does not flag reused split when forbidden hashes are absent from rows", () => {
    const audit = auditNumericClaimFromRawRows({
      rows: makeCleanRows(),
      ...HONEST_SUMMARY,
      forbiddenSplitHashes: [UNUSED_FORBIDDEN_SPLIT_HASH],
    });

    expect(audit.schema).toBe(P82_NUMERIC_CLAIMS_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.reusedSplitDetected).toBe(false);
  });
});
