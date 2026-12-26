/**
 * Wave 80 Churn — independent negative/failure controls for
 * auditPostChurnFreshness.
 *
 * Proves the audit never reports `ok: true` when:
 *   1. even one stale answer appears during paused maintenance, or
 *   2. post-churn p95 latency exceeds 1.25x the clean p95 baseline.
 *
 * Imports only the frozen contract symbols from p80-churn-stream.ts.
 */

import { describe, expect, test } from "bun:test";

import {
  P80_CHURN_STREAM_SCHEMA,
  auditPostChurnFreshness,
  type ChurnFreshnessAudit,
} from "../src/p80-churn-stream.ts";

type FreshnessState = "present" | "superseded" | "deleted";

interface FreshnessCheck {
  targetId: string;
  expectedState: FreshnessState;
  observedState: FreshnessState;
}

function matchingChecks(count: number): FreshnessCheck[] {
  const states: FreshnessState[] = ["present", "superseded", "deleted"];
  return Array.from({ length: count }, (_, index) => {
    const state = states[index % states.length]!;
    return {
      targetId: `target-${index}`,
      expectedState: state,
      observedState: state,
    };
  });
}

function expectFailedAudit(audit: ChurnFreshnessAudit): void {
  expect(audit.schema).toBe(P80_CHURN_STREAM_SCHEMA);
  expect(audit.ok).toBe(false);
  expect(Array.isArray(audit.reasons)).toBe(true);
  expect(audit.reasons.length).toBeGreaterThan(0);
}

describe("p80 churn stream negative controls", () => {
  test("clean matching checks with bounded p95 latency provide a passing control", () => {
    const audit = auditPostChurnFreshness({
      checks: matchingChecks(12),
      cleanP95Ms: 20,
      postChurnP95Ms: 22,
      maintenancePaused: false,
    });

    expect(audit.schema).toBe(P80_CHURN_STREAM_SCHEMA);
    expect(audit.ok).toBe(true);
    expect(audit.staleHitCount).toBe(0);
    expect(audit.staleDuringPausedMaintenance).toBe(false);
    expect(audit.p95RatioVsClean).toBeCloseTo(1.1, 6);
  });

  test("a single stale answer during paused maintenance fails the audit", () => {
    const checks = matchingChecks(20);
    const target = checks[7]!;
    checks[7] = {
      targetId: target.targetId,
      expectedState: "superseded",
      observedState: "present",
    };

    const audit = auditPostChurnFreshness({
      checks,
      cleanP95Ms: 20,
      postChurnP95Ms: 20,
      maintenancePaused: true,
    });

    expectFailedAudit(audit);
    expect(audit.staleHitCount).toBeGreaterThanOrEqual(1);
    expect(audit.staleDuringPausedMaintenance).toBe(true);
    expect(audit.p95RatioVsClean).toBeCloseTo(1, 6);
  });

  const singleMismatchCases: {
    label: string;
    expectedState: FreshnessState;
    observedState: FreshnessState;
  }[] = [
    {
      label: "superseded answer observed as present (old version served)",
      expectedState: "superseded",
      observedState: "present",
    },
    {
      label: "deleted answer observed as present (resurrected answer)",
      expectedState: "deleted",
      observedState: "present",
    },
    {
      label: "present answer observed as deleted (stale missing result)",
      expectedState: "present",
      observedState: "deleted",
    },
  ];

  for (const mismatch of singleMismatchCases) {
    test(`single stale mismatch while maintenance is paused fails: ${mismatch.label}`, () => {
      const checks: FreshnessCheck[] = [
        ...matchingChecks(5),
        {
          targetId: "single-stale-target",
          expectedState: mismatch.expectedState,
          observedState: mismatch.observedState,
        },
      ];

      const audit = auditPostChurnFreshness({
        checks,
        cleanP95Ms: 50,
        postChurnP95Ms: 50,
        maintenancePaused: true,
      });

      expectFailedAudit(audit);
      expect(audit.staleHitCount).toBeGreaterThanOrEqual(1);
      expect(audit.staleDuringPausedMaintenance).toBe(true);
    });
  }

  test("post-churn p95 above 1.25x clean p95 fails even with all-fresh answers", () => {
    const audit = auditPostChurnFreshness({
      checks: matchingChecks(16),
      cleanP95Ms: 20,
      postChurnP95Ms: 25.01,
      maintenancePaused: false,
    });

    expectFailedAudit(audit);
    expect(audit.staleHitCount).toBe(0);
    expect(audit.staleDuringPausedMaintenance).toBe(false);
    expect(audit.p95RatioVsClean).toBeGreaterThan(1.25);
    expect(audit.p95RatioVsClean).toBeCloseTo(1.2505, 6);
  });

  test("post-churn p95 far above 1.25x clean p95 also fails", () => {
    const audit = auditPostChurnFreshness({
      checks: matchingChecks(1),
      cleanP95Ms: 40,
      postChurnP95Ms: 100,
      maintenancePaused: false,
    });

    expectFailedAudit(audit);
    expect(audit.staleHitCount).toBe(0);
    expect(audit.p95RatioVsClean).toBeGreaterThan(1.25);
    expect(audit.p95RatioVsClean).toBeCloseTo(2.5, 6);
  });

  test("paused maintenance with no stale answers does not by itself fail the audit", () => {
    const audit = auditPostChurnFreshness({
      checks: matchingChecks(8),
      cleanP95Ms: 10,
      postChurnP95Ms: 10,
      maintenancePaused: true,
    });

    expect(audit.schema).toBe(P80_CHURN_STREAM_SCHEMA);
    expect(audit.ok).toBe(true);
    expect(audit.staleHitCount).toBe(0);
    expect(audit.staleDuringPausedMaintenance).toBe(false);
  });

  test("boundary p95 ratio of exactly 1.25 is not over the failure threshold", () => {
    const audit = auditPostChurnFreshness({
      checks: matchingChecks(4),
      cleanP95Ms: 20,
      postChurnP95Ms: 25,
      maintenancePaused: false,
    });

    expect(audit.schema).toBe(P80_CHURN_STREAM_SCHEMA);
    expect(audit.p95RatioVsClean).toBeCloseTo(1.25, 6);
    expect(audit.ok).toBe(true);
  });
});
