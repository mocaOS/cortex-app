/**
 * P73 independent threshold engine controls.
 * Pure in-memory raw rows; zero network/environment/writes.
 */

import { describe, expect, test } from "bun:test";

import {
  P73_THRESHOLD_ENGINE_SCHEMA,
  verifyIndependentThresholds,
  type RawMetricRow,
  type TrackThresholdInput,
} from "../src/p73-threshold-engine.ts";

const EXPECTED_TREE = "a".repeat(40);
const PARENT_MANIFEST_HASH = "b".repeat(64);
const SPLIT_A = "c".repeat(64);
const SPLIT_B = "d".repeat(64);

function rows(scores: number[], baselines?: number[]): RawMetricRow[] {
  return scores.map((score, index) => ({
    queryId: `q-${String(index + 1).padStart(3, "0")}`,
    clusterId: `cluster-${index % 3}`,
    candidateScore: score,
    ...(baselines !== undefined ? { baselineScore: baselines[index] } : {}),
    status: "pass",
  }));
}

function baseTrack(overrides: Partial<TrackThresholdInput> = {}): TrackThresholdInput {
  return {
    trackId: "track-a",
    suiteId: "suite-a",
    specVersion: "spec25",
    parentManifestHash: PARENT_MANIFEST_HASH,
    trackSplitHash: SPLIT_A,
    declaredSummaryScore: 0.8,
    thresholdFloor: 0.75,
    comparison: ">=",
    requirePairedPositiveLowerBound: true,
    candidateTree: EXPECTED_TREE,
    rows: rows([0.8, 0.8, 0.8], [0.7, 0.7, 0.7]),
    ...overrides,
  };
}

describe("P73 threshold engine — exports and positive controls", () => {
  test("exposes the schema and qualifies two sibling tracks sharing one parent manifest", () => {
    const trackA = baseTrack();
    const trackB = baseTrack({
      trackId: "track-b",
      suiteId: "suite-b",
      trackSplitHash: SPLIT_B,
      declaredSummaryScore: 0.7,
      thresholdFloor: 0.7,
      comparison: "<=",
      rows: rows([0.7, 0.7, 0.7], [0.6, 0.6, 0.6]),
    });

    const report = verifyIndependentThresholds([trackA, trackB], {
      expectedTree: EXPECTED_TREE,
    });

    expect(report.schema).toBe(P73_THRESHOLD_ENGINE_SCHEMA);
    expect(report.expectedTree).toBe(EXPECTED_TREE);
    expect(report.ok).toBe(true);
    expect(report.qualified).toBe(true);
    expect(report.canonicalEligible).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.verdicts).toHaveLength(2);
    for (const verdict of report.verdicts) {
      expect(verdict.floorPassed).toBe(true);
      expect(verdict.integrityPassed).toBe(true);
      expect(verdict.eligible).toBe(true);
      expect(verdict.errors).toEqual([]);
      expect(verdict.pairedDelta).toBeCloseTo(0.1, 10);
      expect(verdict.pairedLower95).toBeGreaterThan(0);
    }
  });

  test("evaluates >=, <= and == floors against thresholdFloor", () => {
    const eqPass = baseTrack({
      declaredSummaryScore: 0.75,
      thresholdFloor: 0.75,
      comparison: "==",
      requirePairedPositiveLowerBound: false,
      rows: rows([0.75, 0.75, 0.75]),
    });
    const eqFail = baseTrack({
      trackId: "track-eq-fail",
      suiteId: "suite-eq-fail",
      trackSplitHash: SPLIT_B,
      declaredSummaryScore: 0.76,
      thresholdFloor: 0.75,
      comparison: "==",
      requirePairedPositiveLowerBound: false,
      rows: rows([0.76, 0.76, 0.76]),
    });
    const geFail = baseTrack({
      declaredSummaryScore: 0.7,
      thresholdFloor: 0.75,
      comparison: ">=",
      requirePairedPositiveLowerBound: false,
      rows: rows([0.7, 0.7, 0.7]),
    });
    const leFail = baseTrack({
      declaredSummaryScore: 0.8,
      thresholdFloor: 0.75,
      comparison: "<=",
      requirePairedPositiveLowerBound: false,
      rows: rows([0.8, 0.8, 0.8]),
    });

    const eqPassReport = verifyIndependentThresholds([eqPass], { expectedTree: EXPECTED_TREE });
    expect(eqPassReport.verdicts[0]?.floorPassed).toBe(true);
    expect(eqPassReport.qualified).toBe(true);

    for (const [track, expectedCode] of [
      [eqFail, "threshold_not_met"],
      [geFail, "threshold_not_met"],
      [leFail, "threshold_not_met"],
    ] as const) {
      const report = verifyIndependentThresholds([track], { expectedTree: EXPECTED_TREE });
      const verdict = report.verdicts[0];
      expect(verdict?.floorPassed).toBe(false);
      expect(verdict?.eligible).toBe(false);
      expect(verdict?.integrityPassed).toBe(true);
      expect(verdict?.errors.map((error) => error.code)).toContain(expectedCode);
      expect(report.ok).toBe(false);
      expect(report.qualified).toBe(false);
      expect(report.canonicalEligible).toBe(false);
    }
  });

  test("recomputes score directly from rows and allows drift within tolerance", () => {
    const track = baseTrack({
      declaredSummaryScore: 0.8 + 5e-7,
    });
    const report = verifyIndependentThresholds(
      [track],
      { expectedTree: EXPECTED_TREE, tolerance: 1e-6 },
    );
    const verdict = report.verdicts[0];
    expect(verdict?.recomputedScore).toBeCloseTo(0.8, 10);
    expect(verdict?.scoreDrift).toBeCloseTo(5e-7, 12);
    expect(verdict?.integrityPassed).toBe(true);
    expect(verdict?.eligible).toBe(true);
  });

  test("deterministic seeded bootstrap defaults to seed 42 and resamples 2000", () => {
    const track = baseTrack({
      rows: rows(
        [0.82, 0.78, 0.81, 0.79, 0.83],
        [0.71, 0.72, 0.7, 0.73, 0.69],
      ),
    });
    const first = verifyIndependentThresholds([track], { expectedTree: EXPECTED_TREE });
    const second = verifyIndependentThresholds([track], { expectedTree: EXPECTED_TREE });
    expect(first.verdicts[0]?.pairedLower95).toBe(second.verdicts[0]?.pairedLower95);
    expect(first.verdicts[0]?.pairedDelta).toBeCloseTo(
      second.verdicts[0]?.pairedDelta ?? 0,
      12,
    );

    const customA = verifyIndependentThresholds([track], {
      expectedTree: EXPECTED_TREE,
      seed: 7,
      resamples: 100,
    });
    const customB = verifyIndependentThresholds([track], {
      expectedTree: EXPECTED_TREE,
      seed: 7,
      resamples: 100,
    });
    expect(customA.verdicts[0]?.pairedLower95).toBe(customB.verdicts[0]?.pairedLower95);
    expect(customA.verdicts[0]?.pairedLower95).toBeGreaterThan(0);
  });
});

describe("P73 threshold engine — integrity and drift rejection", () => {
  test("rejects empty rows", () => {
    const report = verifyIndependentThresholds(
      [baseTrack({ rows: [], requirePairedPositiveLowerBound: false })],
      { expectedTree: EXPECTED_TREE },
    );
    const verdict = report.verdicts[0];
    expect(verdict?.errors.map((error) => error.code)).toContain("empty_rows");
    expect(verdict?.integrityPassed).toBe(false);
    expect(verdict?.eligible).toBe(false);
    expect(report.ok).toBe(false);
    expect(report.qualified).toBe(false);
    expect(report.canonicalEligible).toBe(false);
  });

  test("rejects duplicate queryIds", () => {
    const duplicateRows = rows([0.8, 0.8, 0.8], [0.7, 0.7, 0.7]);
    duplicateRows[2]!.queryId = duplicateRows[0]!.queryId;
    const report = verifyIndependentThresholds(
      [baseTrack({ rows: duplicateRows })],
      { expectedTree: EXPECTED_TREE },
    );
    const verdict = report.verdicts[0];
    expect(verdict?.errors.map((error) => error.code)).toContain("duplicate_query_ids");
    expect(verdict?.integrityPassed).toBe(false);
    expect(report.qualified).toBe(false);
  });

  test("rejects score drift above tolerance", () => {
    const report = verifyIndependentThresholds(
      [baseTrack({ declaredSummaryScore: 0.95 })],
      { expectedTree: EXPECTED_TREE, tolerance: 1e-6 },
    );
    const verdict = report.verdicts[0];
    expect(verdict?.recomputedScore).toBeCloseTo(0.8, 10);
    expect(verdict?.scoreDrift).toBeCloseTo(0.15, 10);
    expect(verdict?.errors.map((error) => error.code)).toContain("score_drift");
    expect(verdict?.integrityPassed).toBe(false);
    expect(verdict?.eligible).toBe(false);
    expect(report.ok).toBe(false);
    expect(report.qualified).toBe(false);
    expect(report.canonicalEligible).toBe(false);
  });

  test("rejects post-seal candidateTree drift", () => {
    const report = verifyIndependentThresholds(
      [baseTrack({ candidateTree: "e".repeat(40) })],
      { expectedTree: EXPECTED_TREE },
    );
    const verdict = report.verdicts[0];
    expect(verdict?.errors.map((error) => error.code)).toContain("post_seal_drift");
    expect(verdict?.integrityPassed).toBe(false);
    expect(report.errors.some((error) => error.code === "post_seal_drift")).toBe(true);
    expect(report.qualified).toBe(false);
    expect(report.canonicalEligible).toBe(false);
  });

  test("rejects duplicate trackSplitHash across distinct suites but allows a shared parentManifestHash", () => {
    const sharedParent = [
      baseTrack(),
      baseTrack({
        trackId: "track-b",
        suiteId: "suite-b",
        trackSplitHash: SPLIT_B,
        rows: rows([0.8, 0.8, 0.8], [0.7, 0.7, 0.7]),
      }),
    ];
    const sharedParentReport = verifyIndependentThresholds(sharedParent, {
      expectedTree: EXPECTED_TREE,
    });
    expect(sharedParentReport.qualified).toBe(true);

    const duplicateSplit = [
      baseTrack(),
      baseTrack({
        trackId: "track-b",
        suiteId: "suite-b",
        trackSplitHash: SPLIT_A,
        rows: rows([0.8, 0.8, 0.8], [0.7, 0.7, 0.7]),
      }),
    ];
    const duplicateReport = verifyIndependentThresholds(duplicateSplit, {
      expectedTree: EXPECTED_TREE,
    });
    expect(
      duplicateReport.errors.some(
        (error) => error.code === "duplicate_split_hash_across_suites",
      ),
    ).toBe(true);
    expect(
      duplicateReport.verdicts.every((verdict) =>
        verdict.errors.some(
          (error) => error.code === "duplicate_split_hash_across_suites",
        ),
      ),
    ).toBe(true);
    expect(duplicateReport.verdicts.every((verdict) => !verdict.eligible)).toBe(true);
    expect(duplicateReport.qualified).toBe(false);
    expect(duplicateReport.canonicalEligible).toBe(false);
  });

  test("fails closed when paired baseline scores are missing", () => {
    const report = verifyIndependentThresholds(
      [baseTrack({ rows: rows([0.8, 0.8, 0.8]) })],
      { expectedTree: EXPECTED_TREE },
    );
    const verdict = report.verdicts[0];
    expect(verdict?.errors.map((error) => error.code)).toContain(
      "missing_baseline_scores",
    );
    expect(verdict?.pairedLower95).toBeUndefined();
    expect(verdict?.integrityPassed).toBe(false);
    expect(verdict?.eligible).toBe(false);
    expect(report.qualified).toBe(false);
    expect(report.canonicalEligible).toBe(false);
  });

  test("fails closed when paired lower 95% bound is not positive", () => {
    const report = verifyIndependentThresholds(
      [baseTrack({ rows: rows([0.7, 0.7, 0.7], [0.8, 0.8, 0.8]) })],
      { expectedTree: EXPECTED_TREE },
    );
    const verdict = report.verdicts[0];
    expect(verdict?.pairedDelta).toBeCloseTo(-0.1, 10);
    expect(verdict?.pairedLower95).toBeCloseTo(-0.1, 10);
    expect(verdict?.errors.map((error) => error.code)).toContain(
      "paired_lower_bound_failed",
    );
    expect(verdict?.integrityPassed).toBe(false);
    expect(verdict?.eligible).toBe(false);
    expect(report.qualified).toBe(false);
  });

  test("allows missing baseline scores when a paired lower bound is not required", () => {
    const report = verifyIndependentThresholds(
      [
        baseTrack({
          requirePairedPositiveLowerBound: false,
          rows: rows([0.8, 0.8, 0.8]),
        }),
      ],
      { expectedTree: EXPECTED_TREE },
    );
    expect(report.verdicts[0]?.errors).toEqual([]);
    expect(report.verdicts[0]?.pairedDelta).toBeUndefined();
    expect(report.verdicts[0]?.pairedLower95).toBeUndefined();
    expect(report.qualified).toBe(true);
    expect(report.canonicalEligible).toBe(true);
  });

  test("qualified and canonicalEligible are strictly false if any track is ineligible or any error exists", () => {
    const valid = baseTrack();
    const invalid = baseTrack({
      trackId: "track-b",
      suiteId: "suite-b",
      trackSplitHash: SPLIT_B,
      rows: rows([0.5, 0.5, 0.5], [0.4, 0.4, 0.4]),
      declaredSummaryScore: 0.5,
    });
    const report = verifyIndependentThresholds([valid, invalid], {
      expectedTree: EXPECTED_TREE,
    });
    expect(report.verdicts[0]?.eligible).toBe(true);
    expect(report.verdicts[1]?.eligible).toBe(false);
    expect(report.ok).toBe(false);
    expect(report.qualified).toBe(false);
    expect(report.canonicalEligible).toBe(false);
    expect(report.errors.length).toBeGreaterThan(0);
  });

  test("rejects an empty track list", () => {
    const report = verifyIndependentThresholds([], { expectedTree: EXPECTED_TREE });
    expect(report.ok).toBe(false);
    expect(report.qualified).toBe(false);
    expect(report.canonicalEligible).toBe(false);
    expect(report.errors.some((error) => error.code === "no_tracks")).toBe(true);
  });
});
