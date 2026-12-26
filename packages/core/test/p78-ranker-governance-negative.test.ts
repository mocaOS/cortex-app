/**
 * Independent negative/failure controls for ranker governance.
 *
 * Imports only the frozen contract from "../src/p78-ranker-governance.ts":
 *   - expiring the monotonic clock mid-scoring flags deadlineExpired and
 *     fallbackUsed while preserving the exact pool digest and a permutation of
 *     the candidate pool;
 *   - a fitted ranker without a training corpus digest or without verified
 *     split separation fails the provenance audit with promotable: false and a
 *     non-empty reasons list.
 */

import { describe, expect, test } from "bun:test";

import {
  P78_RANKER_GOVERNANCE_SCHEMA,
  auditFittedRankerProvenance,
  computeCandidatePoolDigest,
  runBoundedGraphRankerStep,
  type BoundedRankerExecutionResult,
  type FittedModelProvenance,
  type ProvenanceAuditResult,
} from "../src/p78-ranker-governance.ts";

const CANDIDATE_IDS = [
  "doc-a",
  "doc-b",
  "doc-c",
  "doc-d",
  "doc-e",
  "doc-f",
  "doc-g",
  "doc-h",
] as const;

function makeTraceableProvenance(
  overrides: Partial<FittedModelProvenance> = {},
): FittedModelProvenance {
  return {
    modelId: "ranker:p78-negative",
    featureVersion: "features-p78-v1",
    featureNames: ["graphSupport", "textCorroboration", "pathLength"],
    trainingCorpusDigest: "corpus-digest-p78",
    splitSeparationVerified: true,
    calibrationDigest: "calibration-digest-p78",
    ...overrides,
  };
}

function assertPoolPermutation(
  result: BoundedRankerExecutionResult,
  candidateIds: readonly string[],
): void {
  expect(result.schema).toBe(P78_RANKER_GOVERNANCE_SCHEMA);
  expect(result.poolDigest).toBe(computeCandidatePoolDigest(candidateIds));
  expect(result.poolDigest.length).toBeGreaterThan(0);
  expect(result.orderedIds.length).toBe(candidateIds.length);
  expect(new Set(result.orderedIds).size).toBe(candidateIds.length);
  expect([...result.orderedIds].sort()).toEqual([...candidateIds].sort());
}

function assertAuditRejected(result: ProvenanceAuditResult): void {
  expect(result.schema).toBe(P78_RANKER_GOVERNANCE_SCHEMA);
  expect(result.promotable).toBe(false);
  expect(Array.isArray(result.reasons)).toBe(true);
  expect(result.reasons.length).toBeGreaterThan(0);
}

describe("p78 ranker governance independent negative controls", () => {
  test("traceable fitted provenance is promotable so rejections are not vacuous", () => {
    const result = auditFittedRankerProvenance(makeTraceableProvenance());

    expect(result.schema).toBe(P78_RANKER_GOVERNANCE_SCHEMA);
    expect(result.promotable).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  test("untraceable fitted ranker with trainingCorpusDigest null fails audit", () => {
    const result = auditFittedRankerProvenance(
      makeTraceableProvenance({ trainingCorpusDigest: null }),
    );

    assertAuditRejected(result);
  });

  test("fitted ranker without verified split separation fails audit", () => {
    const result = auditFittedRankerProvenance(
      makeTraceableProvenance({ splitSeparationVerified: false }),
    );

    assertAuditRejected(result);
  });

  test("fitted ranker with both provenance failures reports a rejection", () => {
    const result = auditFittedRankerProvenance(
      makeTraceableProvenance({
        trainingCorpusDigest: null,
        splitSeparationVerified: false,
      }),
    );

    assertAuditRejected(result);
  });

  test("expiring monotonic clock mid-scoring sets deadlineExpired and fallbackUsed while preserving poolDigest and permutation", () => {
    const candidateIds: string[] = [...CANDIDATE_IDS];
    const expectedDigest = computeCandidatePoolDigest(candidateIds);
    let tick = 0;
    let scoreCalls = 0;

    const result = runBoundedGraphRankerStep({
      candidateIds,
      deadlineMs: 20,
      // Monotonic non-decreasing clock advancing on every observation so the
      // deadline expires partway through scoring rather than before/after.
      nowMs: () => {
        const value = tick * 5;
        tick += 1;
        return value;
      },
      scoreFn: (id) => {
        scoreCalls += 1;
        return candidateIds.length - candidateIds.indexOf(id);
      },
    });

    expect(result.schema).toBe(P78_RANKER_GOVERNANCE_SCHEMA);
    expect(result.deadlineExpired).toBe(true);
    expect(result.fallbackUsed).toBe(true);
    expect(result.poolDigest).toBe(expectedDigest);
    expect(scoreCalls).toBeGreaterThan(0);
    expect(scoreCalls).toBeLessThan(candidateIds.length);
    expect(result.scoredCount).toBe(scoreCalls);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(20);

    assertPoolPermutation(result, candidateIds);
    // Input pool is not mutated by scoring/fallback.
    expect(candidateIds).toEqual([...CANDIDATE_IDS]);
  });

  test("deadline already exceeded at start still preserves exact poolDigest and permutation", () => {
    const candidateIds = [...CANDIDATE_IDS];
    const expectedDigest = computeCandidatePoolDigest(candidateIds);
    let now = 100;

    const result = runBoundedGraphRankerStep({
      candidateIds,
      deadlineMs: 10,
      nowMs: () => {
        const value = now;
        now += 10;
        return value;
      },
      scoreFn: () => 1,
    });

    expect(result.deadlineExpired).toBe(true);
    expect(result.fallbackUsed).toBe(true);
    expect(result.poolDigest).toBe(expectedDigest);
    assertPoolPermutation(result, candidateIds);
  });
});
