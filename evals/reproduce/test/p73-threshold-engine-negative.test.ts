/**
 * P73 threshold-engine negative controls.
 *
 * Independent consumer suite: imports only the frozen threshold-engine symbols
 * and proves the verifier fails closed on a false summary score with a valid
 * hash, a genuine floor miss, missing/noisy paired evidence, a duplicated
 * track split hash across suites, and post-seal candidate tree drift.
 */

import { describe, expect, test } from "bun:test";

import {
  P73_THRESHOLD_ENGINE_SCHEMA,
  verifyIndependentThresholds,
  type IndependentThresholdReport,
  type RawMetricRow,
  type SpecVersion,
  type TrackThresholdInput,
} from "../src/p73-threshold-engine.ts";

const PARENT_MANIFEST_HASH =
  "1010101010101010101010101010101010101010101010101010101010101010";
const SPLIT_HASH_SUITE_A =
  "2020202020202020202020202020202020202020202020202020202020202020";
const SHARED_DUPLICATE_SPLIT_HASH =
  "4040404040404040404040404040404040404040404040404040404040404040";

const EXPECTED_TREE = "5555555555555555555555555555555555555555";
const DRIFTED_TREE = "6666666666666666666666666666666666666666";

const OPTIONS = {
  expectedTree: EXPECTED_TREE,
  seed: 42,
  resamples: 2000,
  tolerance: 0.005,
};

function makeRows(
  candidateScores: readonly number[],
  baselineScores?: readonly number[],
  prefix = "q",
): RawMetricRow[] {
  return candidateScores.map((candidateScore, index) => {
    const row: RawMetricRow = {
      queryId: `${prefix}-${String(index + 1).padStart(3, "0")}`,
      clusterId: `cluster-${String(index + 1).padStart(3, "0")}`,
      candidateScore,
      status: "pass",
    };
    if (baselineScores !== undefined) {
      row.baselineScore = baselineScores[index] ?? 0;
    }
    return row;
  });
}

function makeTrack(overrides: Partial<TrackThresholdInput> & {
  rows: readonly RawMetricRow[];
}): TrackThresholdInput {
  return {
    trackId: "track-main",
    suiteId: "suite-main",
    specVersion: "spec26" satisfies SpecVersion,
    parentManifestHash: PARENT_MANIFEST_HASH,
    trackSplitHash: SPLIT_HASH_SUITE_A,
    declaredSummaryScore: 0.727,
    thresholdFloor: 0.74,
    comparison: ">=",
    candidateTree: EXPECTED_TREE,
    ...overrides,
  };
}

function expectFailClosed(
  report: IndependentThresholdReport,
  expectedTree = EXPECTED_TREE,
): void {
  expect(report.schema).toBe(P73_THRESHOLD_ENGINE_SCHEMA);
  expect(report.expectedTree).toBe(expectedTree);
  expect(report.ok).toBe(false);
  expect(report.qualified).toBe(false);
  expect(report.canonicalEligible).toBe(false);
  const errorCount =
    report.errors.length +
    report.verdicts.reduce((count, verdict) => count + verdict.errors.length, 0);
  expect(errorCount).toBeGreaterThan(0);
}

describe("p73 threshold engine negative controls", () => {
  test("rejects a false declared summary score with valid hashes and raw mean 0.727", () => {
    const rows = makeRows(
      Array.from({ length: 20 }, () => 0.727),
      Array.from({ length: 20 }, () => 0.7),
    );
    const report = verifyIndependentThresholds(
      [
        makeTrack({
          trackId: "track-false-summary",
          suiteId: "suite-false-summary",
          declaredSummaryScore: 0.75,
          thresholdFloor: 0.7,
          rows,
        }),
      ],
      OPTIONS,
    );

    expectFailClosed(report);
    const verdict = report.verdicts.find(
      (entry) => entry.trackId === "track-false-summary",
    );
    expect(verdict).toBeDefined();
    expect(verdict?.declaredSummaryScore).toBe(0.75);
    expect(verdict?.recomputedScore).toBeCloseTo(0.727, 3);
    expect(Math.abs(verdict?.scoreDrift ?? 0)).toBeGreaterThan(0.01);
    expect(verdict?.integrityPassed).toBe(false);
    expect(verdict?.eligible).toBe(false);
  });

  test("rejects a genuine floor miss of 0.727 against the 0.740 floor even with an honest summary", () => {
    const rows = makeRows(
      Array.from({ length: 20 }, () => 0.727),
      Array.from({ length: 20 }, () => 0.7),
    );
    const report = verifyIndependentThresholds(
      [
        makeTrack({
          trackId: "track-floor-miss",
          suiteId: "suite-floor-miss",
          declaredSummaryScore: 0.727,
          thresholdFloor: 0.74,
          comparison: ">=",
          rows,
        }),
      ],
      OPTIONS,
    );

    expectFailClosed(report);
    const verdict = report.verdicts.find(
      (entry) => entry.trackId === "track-floor-miss",
    );
    expect(verdict).toBeDefined();
    expect(verdict?.declaredSummaryScore).toBe(0.727);
    expect(verdict?.recomputedScore).toBeCloseTo(0.727, 3);
    expect(Math.abs(verdict?.scoreDrift ?? 0)).toBeLessThan(0.001);
    expect(verdict?.floorPassed).toBe(false);
    expect(verdict?.eligible).toBe(false);
  });

  test("rejects missing baselineScore when requirePairedPositiveLowerBound is true", () => {
    const rows = makeRows(Array.from({ length: 20 }, () => 0.85));
    const report = verifyIndependentThresholds(
      [
        makeTrack({
          trackId: "track-missing-baseline",
          suiteId: "suite-missing-baseline",
          declaredSummaryScore: 0.85,
          thresholdFloor: 0.8,
          comparison: ">=",
          requirePairedPositiveLowerBound: true,
          rows,
        }),
      ],
      OPTIONS,
    );

    expectFailClosed(report);
    const verdict = report.verdicts.find(
      (entry) => entry.trackId === "track-missing-baseline",
    );
    expect(verdict).toBeDefined();
    expect(verdict?.recomputedScore).toBeCloseTo(0.85, 3);
    expect(verdict?.integrityPassed).toBe(false);
    expect(verdict?.eligible).toBe(false);
  });

  test("rejects noisy paired scores whose recomputed lower 95% bound is <= 0", () => {
    const candidateScores = Array.from({ length: 20 }, (_, index) =>
      index % 2 === 0 ? 0.6 : 0.21,
    );
    const baselineScores = Array.from({ length: 20 }, () => 0.4);
    const rows = makeRows(candidateScores, baselineScores);
    const report = verifyIndependentThresholds(
      [
        makeTrack({
          trackId: "track-noisy-paired",
          suiteId: "suite-noisy-paired",
          declaredSummaryScore: 0.405,
          thresholdFloor: 0.35,
          comparison: ">=",
          requirePairedPositiveLowerBound: true,
          rows,
        }),
      ],
      OPTIONS,
    );

    expectFailClosed(report);
    const verdict = report.verdicts.find(
      (entry) => entry.trackId === "track-noisy-paired",
    );
    expect(verdict).toBeDefined();
    expect(verdict?.recomputedScore).toBeCloseTo(0.405, 3);
    expect(typeof verdict?.pairedLower95).toBe("number");
    expect(verdict?.pairedLower95).toBeLessThanOrEqual(0);
    expect(verdict?.integrityPassed).toBe(false);
    expect(verdict?.eligible).toBe(false);
  });

  test("rejects a duplicated trackSplitHash across two distinct suites", () => {
    const rowsA = makeRows(
      Array.from({ length: 20 }, () => 0.85),
      Array.from({ length: 20 }, () => 0.8),
      "a",
    );
    const rowsB = makeRows(
      Array.from({ length: 20 }, () => 0.86),
      Array.from({ length: 20 }, () => 0.8),
      "b",
    );
    const report = verifyIndependentThresholds(
      [
        makeTrack({
          trackId: "track-suite-a",
          suiteId: "suite-a",
          declaredSummaryScore: 0.85,
          thresholdFloor: 0.8,
          comparison: ">=",
          parentManifestHash: PARENT_MANIFEST_HASH,
          trackSplitHash: SHARED_DUPLICATE_SPLIT_HASH,
          rows: rowsA,
        }),
        makeTrack({
          trackId: "track-suite-b",
          suiteId: "suite-b",
          declaredSummaryScore: 0.86,
          thresholdFloor: 0.8,
          comparison: ">=",
          parentManifestHash: PARENT_MANIFEST_HASH,
          trackSplitHash: SHARED_DUPLICATE_SPLIT_HASH,
          rows: rowsB,
        }),
      ],
      OPTIONS,
    );

    expectFailClosed(report);
    expect(report.verdicts.some((entry) => entry.eligible)).toBe(false);
  });

  test("rejects post-seal candidateTree drift from the expected tree", () => {
    const rows = makeRows(
      Array.from({ length: 20 }, () => 0.85),
      Array.from({ length: 20 }, () => 0.8),
    );
    const report = verifyIndependentThresholds(
      [
        makeTrack({
          trackId: "track-tree-drift",
          suiteId: "suite-tree-drift",
          declaredSummaryScore: 0.85,
          thresholdFloor: 0.8,
          comparison: ">=",
          candidateTree: DRIFTED_TREE,
          rows,
        }),
      ],
      OPTIONS,
    );

    expectFailClosed(report, EXPECTED_TREE);
    const verdict = report.verdicts.find(
      (entry) => entry.trackId === "track-tree-drift",
    );
    expect(verdict).toBeDefined();
    expect(verdict?.integrityPassed).toBe(false);
    expect(verdict?.eligible).toBe(false);
  });
});
