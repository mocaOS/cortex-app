/**
 * P82 numeric claims — independent positive control.
 *
 * Recomputes baseline/candidate means and the paired delta from raw paired
 * metric rows spread across raw shards. All fixture values are exact dyadic
 * fractions so the expected means and paired delta are exact. Pure in-memory
 * fixture; no network or filesystem writes.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_NUMERIC_CLAIMS_SCHEMA,
  auditNumericClaimFromRawRows,
} from "../src/p82-numeric-claims.ts";
import type {
  NumericClaimAudit,
  RawPairedMetricRow,
} from "../src/p82-numeric-claims.ts";

const SHARD_SPLIT_HASH_A = "a1".repeat(32);
const SHARD_SPLIT_HASH_B = "b2".repeat(32);
const SHARD_SPLIT_HASH_C = "c3".repeat(32);

function arithmeticMean(values: readonly number[]): number {
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function recompute(
  rows: readonly RawPairedMetricRow[],
): {
  readonly baselineMean: number;
  readonly candidateMean: number;
  readonly delta: number;
} {
  const baselineMean = arithmeticMean(rows.map((row) => row.baselineValue));
  const candidateMean = arithmeticMean(rows.map((row) => row.candidateValue));
  const pairedDeltas = rows.map(
    (row) => row.candidateValue - row.baselineValue,
  );
  const delta = arithmeticMean(pairedDeltas);
  // The paired mean delta must equal the difference of the means.
  expect(delta).toBeCloseTo(candidateMean - baselineMean, 12);
  return { baselineMean, candidateMean, delta };
}

// Eight matched IDs across two distinct source shards. Every value is a
// dyadic fraction in [0, 1], so means and paired deltas are exact.
const CLEAN_ROWS: readonly RawPairedMetricRow[] = [
  {
    id: "q-001",
    splitHash: SHARD_SPLIT_HASH_A,
    baselineValue: 0.25,
    candidateValue: 0.5,
  },
  {
    id: "q-002",
    splitHash: SHARD_SPLIT_HASH_A,
    baselineValue: 0.5,
    candidateValue: 0.75,
  },
  {
    id: "q-003",
    splitHash: SHARD_SPLIT_HASH_A,
    baselineValue: 0.375,
    candidateValue: 0.625,
  },
  {
    id: "q-004",
    splitHash: SHARD_SPLIT_HASH_A,
    baselineValue: 0.75,
    candidateValue: 0.875,
  },
  {
    id: "q-005",
    splitHash: SHARD_SPLIT_HASH_B,
    baselineValue: 0.125,
    candidateValue: 0.375,
  },
  {
    id: "q-006",
    splitHash: SHARD_SPLIT_HASH_B,
    baselineValue: 0.625,
    candidateValue: 0.75,
  },
  {
    id: "q-007",
    splitHash: SHARD_SPLIT_HASH_B,
    baselineValue: 0.5,
    candidateValue: 0.625,
  },
  {
    id: "q-008",
    splitHash: SHARD_SPLIT_HASH_B,
    baselineValue: 0.375,
    candidateValue: 0.5,
  },
];

// A second fixture with rows reordered, gathered from three shards, and
// distinct IDs that must all be counted as matched pairs.
const SHUFFLED_ROWS: readonly RawPairedMetricRow[] = [
  {
    id: "m-204",
    splitHash: SHARD_SPLIT_HASH_C,
    baselineValue: 0.625,
    candidateValue: 0.75,
  },
  {
    id: "m-101",
    splitHash: SHARD_SPLIT_HASH_A,
    baselineValue: 0.25,
    candidateValue: 0.5,
  },
  {
    id: "m-418",
    splitHash: SHARD_SPLIT_HASH_B,
    baselineValue: 0.5,
    candidateValue: 0.625,
  },
  {
    id: "m-333",
    splitHash: SHARD_SPLIT_HASH_C,
    baselineValue: 0.125,
    candidateValue: 0.375,
  },
  {
    id: "m-157",
    splitHash: SHARD_SPLIT_HASH_A,
    baselineValue: 0.375,
    candidateValue: 0.5,
  },
  {
    id: "m-276",
    splitHash: SHARD_SPLIT_HASH_B,
    baselineValue: 0.75,
    candidateValue: 1.0,
  },
];

function assertCleanAudit(
  audit: NumericClaimAudit,
  expected: {
    readonly baselineMean: number;
    readonly candidateMean: number;
    readonly delta: number;
    readonly pairedCount: number;
  },
): void {
  expect(audit.schema).toBe(P82_NUMERIC_CLAIMS_SCHEMA);
  expect(audit.valid).toBe(true);
  expect(audit.summaryDriftDetected).toBe(false);
  expect(audit.missingPairedIdsDetected).toBe(false);
  expect(audit.reusedSplitDetected).toBe(false);
  expect(audit.reasons).toEqual([]);
  expect(audit.pairedCount).toBe(expected.pairedCount);
  expect(audit.recomputedBaselineMean).toBeCloseTo(expected.baselineMean, 12);
  expect(audit.recomputedCandidateMean).toBeCloseTo(expected.candidateMean, 12);
  expect(audit.recomputedDelta).toBeCloseTo(expected.delta, 12);
  expect(audit.recomputedDelta).toBeCloseTo(
    audit.recomputedCandidateMean - audit.recomputedBaselineMean,
    12,
  );
}

describe("P82 numeric claims — independent positive control", () => {
  test("recomputes exact baseline/candidate means and paired delta from raw shards", () => {
    const expected = recompute(CLEAN_ROWS);

    expect(expected.baselineMean).toBe(0.4375);
    expect(expected.candidateMean).toBe(0.625);
    expect(expected.delta).toBe(0.1875);
    expect(new Set(CLEAN_ROWS.map((row) => row.id)).size).toBe(
      CLEAN_ROWS.length,
    );
    expect(new Set(CLEAN_ROWS.map((row) => row.splitHash))).toEqual(
      new Set([SHARD_SPLIT_HASH_A, SHARD_SPLIT_HASH_B]),
    );

    const audit = auditNumericClaimFromRawRows({
      rows: CLEAN_ROWS,
      claimedBaselineMean: expected.baselineMean,
      claimedCandidateMean: expected.candidateMean,
      claimedDelta: expected.delta,
      forbiddenSplitHashes: [SHARD_SPLIT_HASH_C],
      tolerance: 1e-9,
    });

    assertCleanAudit(audit, {
      baselineMean: expected.baselineMean,
      candidateMean: expected.candidateMean,
      delta: expected.delta,
      pairedCount: CLEAN_ROWS.length,
    });
  });

  test("rebuilds matched IDs and means across reordered raw shards with no drift", () => {
    const expected = recompute(SHUFFLED_ROWS);

    expect(new Set(SHUFFLED_ROWS.map((row) => row.id)).size).toBe(
      SHUFFLED_ROWS.length,
    );
    expect(new Set(SHUFFLED_ROWS.map((row) => row.splitHash)).size).toBe(3);
    expect(expected.baselineMean).toBeCloseTo(0.4375, 12);
    expect(expected.candidateMean).toBeCloseTo(0.625, 12);
    expect(expected.delta).toBeCloseTo(0.1875, 12);

    const audit = auditNumericClaimFromRawRows({
      rows: SHUFFLED_ROWS,
      claimedBaselineMean: expected.baselineMean,
      claimedCandidateMean: expected.candidateMean,
      claimedDelta: expected.delta,
      forbiddenSplitHashes: ["d4".repeat(32), "e5".repeat(32)],
      tolerance: 1e-9,
    });

    assertCleanAudit(audit, {
      baselineMean: expected.baselineMean,
      candidateMean: expected.candidateMean,
      delta: expected.delta,
      pairedCount: SHUFFLED_ROWS.length,
    });
  });

  test("is deterministic across independent audits of the same raw rows", () => {
    const expected = recompute(CLEAN_ROWS);
    const input = {
      rows: CLEAN_ROWS,
      claimedBaselineMean: expected.baselineMean,
      claimedCandidateMean: expected.candidateMean,
      claimedDelta: expected.delta,
      forbiddenSplitHashes: [SHARD_SPLIT_HASH_C],
      tolerance: 1e-9,
    };

    const first = auditNumericClaimFromRawRows(input);
    const second = auditNumericClaimFromRawRows(input);

    expect(first).toEqual(second);
    assertCleanAudit(second, {
      baselineMean: expected.baselineMean,
      candidateMean: expected.candidateMean,
      delta: expected.delta,
      pairedCount: CLEAN_ROWS.length,
    });
  });
});
