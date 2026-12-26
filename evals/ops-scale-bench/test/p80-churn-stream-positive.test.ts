/**
 * Wave 80 — churn stream independent positive control.
 *
 * Frozen-contract assertions:
 *  - deterministic churn streams reproduce exactly for the same seed and input
 *    and cover insert, supersede, rename and delete operations;
 *  - generated operations carry valid sequencing, scope membership and payload
 *    digests;
 *  - post-churn freshness audits with the first fresh observed state after
 *    every committed edit report ok, zero stale hits, and a clean p95 ratio at
 *    or below 1.25.
 */

import { describe, expect, test } from "bun:test";

import {
  P80_CHURN_STREAM_SCHEMA,
  auditPostChurnFreshness,
  generateDeterministicChurnStream,
  type ChurnFreshnessAudit,
  type ChurnOperation,
  type ChurnOpKind,
} from "../src/p80-churn-stream.ts";

const ALL_KINDS: readonly ChurnOpKind[] = [
  "insert",
  "supersede",
  "rename",
  "delete",
];

function expectHealthyAudit(
  audit: ChurnFreshnessAudit,
  expectedRatio: number,
): void {
  expect(audit.schema).toBe(P80_CHURN_STREAM_SCHEMA);
  expect(audit.ok).toBe(true);
  expect(audit.staleHitCount).toBe(0);
  expect(audit.p95RatioVsClean).toBeCloseTo(expectedRatio, 6);
  expect(audit.p95RatioVsClean).toBeLessThanOrEqual(1.25);
  expect(audit.staleDuringPausedMaintenance).toBe(false);
  expect(Array.isArray(audit.reasons)).toBe(true);
  expect(audit.reasons).toEqual([]);
}

function expectedStateAfterLastCommit(
  ops: readonly ChurnOperation[],
): Map<string, "present" | "superseded" | "deleted"> {
  const states = new Map<string, "present" | "superseded" | "deleted">();
  for (const op of ops) {
    switch (op.kind) {
      case "insert":
      case "rename":
        states.set(op.targetId, "present");
        break;
      case "supersede":
        states.set(op.targetId, "superseded");
        break;
      case "delete":
        states.set(op.targetId, "deleted");
        break;
    }
  }
  return states;
}

describe("p80-churn-stream independent positive control", () => {
  test("schema constant identifies the churn stream contract", () => {
    expect(P80_CHURN_STREAM_SCHEMA).toBe("cortex/p80-churn-stream@1");
  });

  test("deterministic stream is reproducible and covers all four op kinds", () => {
    const input = {
      seed: 42,
      corpusSize: 120,
      scopeIds: ["scope-a", "scope-b", "scope-c", "scope-d"],
      rounds: 12,
      editFractionPerRound: 0.3,
    };

    const first = generateDeterministicChurnStream(input);
    const second = generateDeterministicChurnStream({ ...input });

    expect(Array.isArray(first)).toBe(true);
    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual(first);

    const kinds = new Set(first.map((op) => op.kind));
    for (const kind of ALL_KINDS) {
      expect(kinds.has(kind)).toBe(true);
    }
  });

  test("same seed repeats exactly while distinct seeds diverge", () => {
    const base = {
      corpusSize: 64,
      scopeIds: ["s0", "s1", "s2"],
      rounds: 8,
      editFractionPerRound: 0.25,
    };

    const a1 = generateDeterministicChurnStream({ ...base, seed: 101 });
    const a2 = generateDeterministicChurnStream({ ...base, seed: 101 });
    const b = generateDeterministicChurnStream({ ...base, seed: 202 });

    expect(a1.length).toBeGreaterThan(0);
    expect(a2).toEqual(a1);
    expect(b.length).toBeGreaterThan(0);
    expect(b).not.toEqual(a1);
  });

  test("default optional parameters still produce a deterministic stream", () => {
    const input = {
      seed: 7,
      corpusSize: 48,
      scopeIds: ["alpha", "beta"],
    };

    const first = generateDeterministicChurnStream(input);
    const second = generateDeterministicChurnStream(input);

    expect(first.length).toBeGreaterThan(0);
    expect(second).toEqual(first);
  });

  test("generated operations respect sequencing, scope membership and digests", () => {
    const scopeIds = ["north", "south", "east", "west"];
    const rounds = 10;
    const ops = generateDeterministicChurnStream({
      seed: 88,
      corpusSize: 90,
      scopeIds,
      rounds,
      editFractionPerRound: 0.2,
    });

    expect(ops.length).toBeGreaterThan(0);

    const scopeSet = new Set(scopeIds);
    const sequenceKeys = new Set<string>();

    for (const op of ops) {
      expect(Number.isInteger(op.round)).toBe(true);
      expect(op.round).toBeGreaterThanOrEqual(0);
      expect(op.round).toBeLessThanOrEqual(rounds);
      expect(Number.isInteger(op.seq)).toBe(true);
      expect(op.seq).toBeGreaterThanOrEqual(0);
      expect(ALL_KINDS).toContain(op.kind);
      expect(typeof op.targetId).toBe("string");
      expect(op.targetId.length).toBeGreaterThan(0);
      expect(scopeSet.has(op.scopeId)).toBe(true);
      expect(typeof op.payloadDigest).toBe("string");
      expect(op.payloadDigest.length).toBeGreaterThan(0);

      const sequenceKey = `${op.round}:${op.seq}`;
      expect(sequenceKeys.has(sequenceKey)).toBe(false);
      sequenceKeys.add(sequenceKey);
    }
  });

  test("fresh results for present, superseded and deleted states pass audit", () => {
    const audit = auditPostChurnFreshness({
      checks: [
        { targetId: "doc-1", expectedState: "present", observedState: "present" },
        {
          targetId: "doc-2",
          expectedState: "superseded",
          observedState: "superseded",
        },
        { targetId: "doc-3", expectedState: "deleted", observedState: "deleted" },
        { targetId: "doc-4", expectedState: "present", observedState: "present" },
      ],
      cleanP95Ms: 100,
      postChurnP95Ms: 110,
    });

    expectHealthyAudit(audit, 1.1);
  });

  test("fresh results at the p95 ratio boundary of 1.25 pass audit", () => {
    const audit = auditPostChurnFreshness({
      checks: [
        { targetId: "doc-a", expectedState: "present", observedState: "present" },
        {
          targetId: "doc-b",
          expectedState: "superseded",
          observedState: "superseded",
        },
      ],
      cleanP95Ms: 100,
      postChurnP95Ms: 125,
    });

    expectHealthyAudit(audit, 1.25);
  });

  test("post-churn latency faster than clean stays within the healthy band", () => {
    const audit = auditPostChurnFreshness({
      checks: [
        { targetId: "doc-x", expectedState: "present", observedState: "present" },
        { targetId: "doc-y", expectedState: "deleted", observedState: "deleted" },
      ],
      cleanP95Ms: 120,
      postChurnP95Ms: 90,
    });

    expectHealthyAudit(audit, 0.75);
  });

  test("first fresh result after every committed edit in a stream passes audit", () => {
    const ops = generateDeterministicChurnStream({
      seed: 314,
      corpusSize: 80,
      scopeIds: ["s-a", "s-b", "s-c", "s-d"],
      rounds: 12,
      editFractionPerRound: 0.25,
    });

    const states = expectedStateAfterLastCommit(ops);
    expect(states.size).toBeGreaterThan(0);

    const observedStates = new Set(states.values());
    expect(observedStates.has("present")).toBe(true);
    expect(observedStates.has("superseded")).toBe(true);
    expect(observedStates.has("deleted")).toBe(true);

    const checks = [...states.entries()].map(([targetId, expectedState]) => ({
      targetId,
      expectedState,
      observedState: expectedState,
    }));

    const audit = auditPostChurnFreshness({
      checks,
      cleanP95Ms: 80,
      postChurnP95Ms: 96,
    });

    expectHealthyAudit(audit, 1.2);
  });

  test("paused maintenance with zero stale hits remains healthy", () => {
    const audit = auditPostChurnFreshness({
      checks: [
        { targetId: "doc-m1", expectedState: "present", observedState: "present" },
        {
          targetId: "doc-m2",
          expectedState: "superseded",
          observedState: "superseded",
        },
        { targetId: "doc-m3", expectedState: "deleted", observedState: "deleted" },
      ],
      cleanP95Ms: 100,
      postChurnP95Ms: 100,
      maintenancePaused: true,
    });

    expectHealthyAudit(audit, 1);
  });
});
