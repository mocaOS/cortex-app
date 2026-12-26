import { describe, expect, test } from "bun:test";

import {
  P80_CHURN_STREAM_SCHEMA,
  auditPostChurnFreshness,
  generateDeterministicChurnStream,
  type ChurnOpKind,
  type ChurnOperation,
} from "../src/p80-churn-stream.ts";

const SCOPE_IDS = ["scope-a", "scope-b", "scope-c", "scope-d"] as const;

describe("generateDeterministicChurnStream", () => {
  test("is deterministic for the same seed and input", () => {
    const first = generateDeterministicChurnStream({
      seed: 42,
      corpusSize: 200,
      scopeIds: SCOPE_IDS,
      rounds: 10,
      editFractionPerRound: 0.1,
    });
    const second = generateDeterministicChurnStream({
      seed: 42,
      corpusSize: 200,
      scopeIds: SCOPE_IDS,
      rounds: 10,
      editFractionPerRound: 0.1,
    });

    expect(second).toEqual(first);
    expect(first.length).toBe(10 * Math.max(1, Math.round(200 * 0.1)));
  });

  test("different seeds produce different streams", () => {
    const a = generateDeterministicChurnStream({
      seed: 1,
      corpusSize: 100,
      scopeIds: SCOPE_IDS,
      rounds: 4,
    });
    const b = generateDeterministicChurnStream({
      seed: 2,
      corpusSize: 100,
      scopeIds: SCOPE_IDS,
      rounds: 4,
    });

    expect(a).not.toEqual(b);
  });

  test("emits all four edit kinds in a deterministic mix", () => {
    const ops = generateDeterministicChurnStream({
      seed: 7,
      corpusSize: 50,
      scopeIds: SCOPE_IDS,
      rounds: 4,
      editFractionPerRound: 0.1,
    });
    const kinds = new Set<ChurnOpKind>(ops.map((op) => op.kind));

    for (const kind of ["insert", "supersede", "rename", "delete"] as const) {
      expect(kinds.has(kind)).toBe(true);
    }
    expect(ops.length).toBe(4 * Math.max(1, Math.round(50 * 0.1)));
  });

  test("assigns sequential seq, valid rounds, scopes and sha-256 digests", () => {
    const ops = generateDeterministicChurnStream({
      seed: 99,
      corpusSize: 30,
      scopeIds: SCOPE_IDS,
      rounds: 3,
      editFractionPerRound: 0.5,
    });

    expect(ops.length).toBe(3 * Math.max(1, Math.round(30 * 0.5)));
    const perRound = ops.length / 3;
    ops.forEach((op, index) => {
      expect(op.seq).toBe(index);
      expect(op.round).toBe(Math.floor(index / perRound) + 1);
      expect(SCOPE_IDS as readonly string[]).toContain(op.scopeId);
      expect(op.targetId.length).toBeGreaterThan(0);
      expect(op.payloadDigest).toMatch(/^[0-9a-f]{64}$/);
    });
  });

  test("always emits at least one edit per round even at tiny fractions", () => {
    const ops: ChurnOperation[] = generateDeterministicChurnStream({
      seed: 5,
      corpusSize: 10,
      scopeIds: SCOPE_IDS,
      rounds: 5,
      editFractionPerRound: 0,
    });
    expect(ops.length).toBe(5);
  });
});

describe("auditPostChurnFreshness", () => {
  test("passes with fresh checks and p95 within 1.25x of clean", () => {
    const audit = auditPostChurnFreshness({
      checks: [
        { targetId: "doc-1", expectedState: "present", observedState: "present" },
        {
          targetId: "doc-2",
          expectedState: "superseded",
          observedState: "superseded",
        },
        { targetId: "doc-3", expectedState: "deleted", observedState: "deleted" },
      ],
      cleanP95Ms: 100,
      postChurnP95Ms: 120,
    });

    expect(audit.schema).toBe(P80_CHURN_STREAM_SCHEMA);
    expect(audit.ok).toBe(true);
    expect(audit.staleHitCount).toBe(0);
    expect(audit.p95RatioVsClean).toBeCloseTo(1.2);
    expect(audit.staleDuringPausedMaintenance).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test("counts stale hits and flags paused-maintenance staleness", () => {
    const audit = auditPostChurnFreshness({
      checks: [
        {
          targetId: "doc-1",
          expectedState: "superseded",
          observedState: "present",
        },
        { targetId: "doc-2", expectedState: "deleted", observedState: "deleted" },
      ],
      cleanP95Ms: 100,
      postChurnP95Ms: 110,
      maintenancePaused: true,
    });

    expect(audit.ok).toBe(false);
    expect(audit.staleHitCount).toBe(1);
    expect(audit.staleDuringPausedMaintenance).toBe(true);
    expect(audit.reasons.length).toBeGreaterThanOrEqual(2);
  });

  test("fails when p95 ratio exceeds 1.25", () => {
    const audit = auditPostChurnFreshness({
      checks: [
        { targetId: "doc-1", expectedState: "present", observedState: "present" },
      ],
      cleanP95Ms: 100,
      postChurnP95Ms: 126,
    });

    expect(audit.ok).toBe(false);
    expect(audit.staleHitCount).toBe(0);
    expect(audit.p95RatioVsClean).toBeCloseTo(1.26);
    expect(audit.reasons.length).toBe(1);
  });

  test("treats zero clean p95 as infinite ratio and fails", () => {
    const audit = auditPostChurnFreshness({
      checks: [],
      cleanP95Ms: 0,
      postChurnP95Ms: 50,
    });

    expect(audit.p95RatioVsClean).toBe(Number.POSITIVE_INFINITY);
    expect(audit.ok).toBe(false);
  });
});
