/**
 * P73 threshold engine — independent positive control.
 *
 * Exercises two distinct sibling tracks sharing one parent manifest hash while
 * carrying unique track split hashes. Each track has paired per-query
 * candidate/baseline scores with a clear positive lift, zero declared drift and
 * a matching expected candidate tree. Pure in-memory fixture; no network or
 * filesystem writes.
 */

import { describe, expect, test } from "bun:test";

import {
  P73_THRESHOLD_ENGINE_SCHEMA,
  verifyIndependentThresholds,
} from "../src/p73-threshold-engine.ts";
import type {
  IndependentThresholdReport,
  RawMetricRow,
  SpecVersion,
  TrackThresholdInput,
  TrackThresholdVerdict,
} from "../src/p73-threshold-engine.ts";

const EXPECTED_TREE = "7c".repeat(32);
const PARENT_MANIFEST_HASH = "3a".repeat(32);
const TRACK_SPLIT_HASH_ALPHA = "91".repeat(32);
const TRACK_SPLIT_HASH_BETA = "d4".repeat(32);
const SPEC_VERSION: SpecVersion = "spec25";
const THRESHOLD_FLOOR = 0.25;
const SEED = 42;
const RESAMPLES = 500;
const QUERIES_PER_TRACK = 32;

interface ScorePair {
  readonly baseline: number;
  readonly candidate: number;
}

// All scores are finite dyadic fractions in [0, 1], so their arithmetic mean
// and drift are exact. Each cycle has a positive paired lift with mild variance.
const SCORE_PATTERNS: Record<"alpha" | "beta", readonly ScorePair[]> = {
  alpha: [
    { baseline: 0.5, candidate: 0.8125 },
    { baseline: 0.5625, candidate: 0.9375 },
    { baseline: 0.4375, candidate: 0.8125 },
    { baseline: 0.625, candidate: 0.9375 },
  ],
  beta: [
    { baseline: 0.4375, candidate: 0.75 },
    { baseline: 0.5, candidate: 0.875 },
    { baseline: 0.375, candidate: 0.75 },
    { baseline: 0.5625, candidate: 0.875 },
  ],
};

function mean(values: readonly number[]): number {
  let sum = 0;
  for (const value of values) sum += value;
  return sum / values.length;
}

function buildTrack(
  key: "alpha" | "beta",
  trackId: string,
  suiteId: string,
  trackSplitHash: string,
): TrackThresholdInput {
  const pattern = SCORE_PATTERNS[key];
  const rows: RawMetricRow[] = [];
  const candidateScores: number[] = [];

  for (let index = 0; index < QUERIES_PER_TRACK; index += 1) {
    const pair = pattern[index % pattern.length];
    if (pair === undefined) {
      throw new Error(`missing score pattern for track ${trackId}`);
    }
    candidateScores.push(pair.candidate);
    rows.push({
      queryId: `q-${String(index + 1).padStart(3, "0")}`,
      clusterId: `${key}-cluster-${String((index % 8) + 1).padStart(2, "0")}`,
      candidateScore: pair.candidate,
      baselineScore: pair.baseline,
      status: "pass",
    });
  }

  return {
    trackId,
    suiteId,
    specVersion: SPEC_VERSION,
    parentManifestHash: PARENT_MANIFEST_HASH,
    trackSplitHash,
    declaredSummaryScore: mean(candidateScores),
    thresholdFloor: THRESHOLD_FLOOR,
    comparison: ">=",
    requirePairedPositiveLowerBound: true,
    candidateTree: EXPECTED_TREE,
    rows,
  };
}

function buildTracks(): readonly TrackThresholdInput[] {
  return [
    buildTrack(
      "alpha",
      "sibling-track-alpha",
      "sibling-suite-alpha",
      TRACK_SPLIT_HASH_ALPHA,
    ),
    buildTrack(
      "beta",
      "sibling-track-beta",
      "sibling-suite-beta",
      TRACK_SPLIT_HASH_BETA,
    ),
  ];
}

function buildOptions() {
  return {
    expectedTree: EXPECTED_TREE,
    seed: SEED,
    resamples: RESAMPLES,
    tolerance: 1e-9,
  };
}

function verdictFor(
  report: IndependentThresholdReport,
  trackId: string,
): TrackThresholdVerdict {
  const verdict = report.verdicts.find((entry) => entry.trackId === trackId);
  if (verdict === undefined) {
    throw new Error(`missing verdict for track ${trackId}`);
  }
  return verdict;
}

describe("P73 threshold engine — independent positive control", () => {
  test("two sibling tracks sharing one parent manifest qualify with zero drift and positive paired lower bound", () => {
    const tracks = buildTracks();

    expect(tracks).toHaveLength(2);
    expect(tracks[0]?.trackId).not.toBe(tracks[1]?.trackId);
    expect(tracks[0]?.suiteId).not.toBe(tracks[1]?.suiteId);
    expect(tracks[0]?.parentManifestHash).toBe(tracks[1]?.parentManifestHash);
    expect(tracks[0]?.trackSplitHash).not.toBe(tracks[1]?.trackSplitHash);
    expect(tracks[0]?.trackSplitHash.length).toBe(64);
    expect(tracks[1]?.trackSplitHash.length).toBe(64);

    for (const track of tracks) {
      const candidateScores = track.rows.map((row) => row.candidateScore);
      const baselineScores = track.rows.map((row) => row.baselineScore ?? Number.NaN);
      expect(track.rows.every((row) => row.status === "pass")).toBe(true);
      expect(track.rows.every((row) => row.baselineScore !== undefined)).toBe(true);
      const recomputedMean = mean(candidateScores);
      expect(track.declaredSummaryScore).toBe(recomputedMean);
      expect(recomputedMean).toBeGreaterThan(track.thresholdFloor);
      expect(mean(candidateScores) - mean(baselineScores)).toBeGreaterThan(0);
      expect(track.candidateTree).toBe(EXPECTED_TREE);
    }

    const report = verifyIndependentThresholds(tracks, buildOptions());

    expect(report.schema).toBe(P73_THRESHOLD_ENGINE_SCHEMA);
    expect(report.expectedTree).toBe(EXPECTED_TREE);
    expect(report.ok).toBe(true);
    expect(report.qualified).toBe(true);
    expect(report.canonicalEligible).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.verdicts).toHaveLength(2);

    const verdictIds = report.verdicts.map((verdict) => verdict.trackId).sort();
    expect(verdictIds).toEqual(
      tracks.map((track) => track.trackId).sort(),
    );

    for (const track of tracks) {
      const verdict = verdictFor(report, track.trackId);
      const recomputedMean = mean(
        track.rows.map((row) => row.candidateScore),
      );

      expect(verdict.suiteId).toBe(track.suiteId);
      expect(verdict.specVersion).toBe(track.specVersion);
      expect(verdict.recomputedScore).toBeCloseTo(recomputedMean, 12);
      expect(verdict.recomputedScore).toBeGreaterThan(track.thresholdFloor);
      expect(verdict.declaredSummaryScore).toBe(track.declaredSummaryScore);
      expect(verdict.scoreDrift).toBeCloseTo(0, 12);
      expect(verdict.pairedDelta).toBeDefined();
      expect(verdict.pairedDelta as number).toBeGreaterThan(0);
      expect(verdict.pairedLower95).toBeDefined();
      expect(verdict.pairedLower95 as number).toBeGreaterThan(0);
      expect(verdict.floorPassed).toBe(true);
      expect(verdict.integrityPassed).toBe(true);
      expect(verdict.eligible).toBe(true);
      expect(verdict.errors).toEqual([]);
    }
  });

  test("seed 42 reproduces the identical report across independent runs", () => {
    const first = verifyIndependentThresholds(buildTracks(), buildOptions());
    const second = verifyIndependentThresholds(buildTracks(), buildOptions());

    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(second).toEqual(first);
    expect(second.schema).toBe(first.schema);
    expect(second.expectedTree).toBe(first.expectedTree);
    expect(second.qualified).toBe(first.qualified);
    expect(second.canonicalEligible).toBe(first.canonicalEligible);
    expect(second.verdicts).toEqual(first.verdicts);
    expect(second.errors).toEqual(first.errors);

    for (const verdict of second.verdicts) {
      expect(verdict.pairedLower95).toBeDefined();
      expect(verdict.pairedLower95 as number).toBeGreaterThan(0);
      expect(verdict.scoreDrift).toBeCloseTo(0, 12);
    }
  });
});
