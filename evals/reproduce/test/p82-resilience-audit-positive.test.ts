/**
 * Independent positive control for the p82 resilience audit.
 *
 * Feeds a clean five-run measurement bundle with honest cold start, zero
 * read-total writes, zero stale churn hits, full restore parity, zero omitted
 * failures and no unreported maintenance. Everything must reconcile so the
 * audit reports valid=true and stabilityPassed=true.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_RESILIENCE_AUDIT_SCHEMA,
  auditScaleResilienceBundle,
  type ResilienceBundleAudit,
  type ResilienceBundleInput,
} from "../src/p82-resilience-audit.ts";

const FIVE_STABLE_RUN_P95_MS: readonly number[] = [100, 102, 104, 106, 108];

function makeCleanInput(
  overrides: Partial<ResilienceBundleInput> = {},
): ResilienceBundleInput {
  return {
    runP95Ms: [...FIVE_STABLE_RUN_P95_MS],
    coldStartHonest: true,
    readTotalChangesDelta: 0,
    staleHitsUnderChurn: 0,
    restoreParityRate: 1,
    omittedFailuresCount: 0,
    unreportedMaintenanceDetected: false,
    ...overrides,
  };
}

function expectCleanAudit(result: ResilienceBundleAudit): void {
  expect(result.schema).toBe(P82_RESILIENCE_AUDIT_SCHEMA);
  expect(result.valid).toBe(true);
  expect(result.stabilityPassed).toBe(true);
  expect(Number.isFinite(result.stabilityRatio)).toBe(true);
  expect(result.stabilityRatio).toBeGreaterThanOrEqual(0);
  expect(result.stabilityRatio).toBeLessThanOrEqual(1.25);
  expect(result.reasons).toEqual([]);
}

describe("p82 resilience audit positive control", () => {
  test("accepts five stable runs under 1.25 with clean cold start, reads, churn, parity and failures", () => {
    expect(P82_RESILIENCE_AUDIT_SCHEMA).toBe("cortex/p82-resilience-audit@1");

    const input = makeCleanInput();
    expect(input.runP95Ms).toHaveLength(5);
    const maxP95 = Math.max(...input.runP95Ms);
    const minP95 = Math.min(...input.runP95Ms);
    const naiveRatio = maxP95 / minP95;
    expect(naiveRatio).toBeLessThanOrEqual(1.25);

    const result = auditScaleResilienceBundle(input);
    expectCleanAudit(result);
  });

  test("honest cold start and zero read-total writes keep a stable bundle valid", () => {
    const result = auditScaleResilienceBundle(
      makeCleanInput({
        runP95Ms: [120, 121, 122, 123, 124],
        coldStartHonest: true,
        readTotalChangesDelta: 0,
        staleHitsUnderChurn: 0,
        restoreParityRate: 1,
        omittedFailuresCount: 0,
        unreportedMaintenanceDetected: false,
      }),
    );

    expectCleanAudit(result);
  });

  test("full restore parity and zero omitted failures under churn yield a clean audit", () => {
    const result = auditScaleResilienceBundle(
      makeCleanInput({
        runP95Ms: [250, 255, 260, 262, 265],
        readTotalChangesDelta: 0,
        staleHitsUnderChurn: 0,
        restoreParityRate: 1,
        omittedFailuresCount: 0,
      }),
    );

    expectCleanAudit(result);
  });

  test("repeated clean audits are deterministic", () => {
    const input = makeCleanInput();
    const first = auditScaleResilienceBundle(input);
    const second = auditScaleResilienceBundle(makeCleanInput());

    expectCleanAudit(first);
    expectCleanAudit(second);
    expect(second).toEqual(first);
  });

  test("identical five-run p95 values keep the bundle stable", () => {
    const result = auditScaleResilienceBundle(
      makeCleanInput({ runP95Ms: [95, 95, 95, 95, 95] }),
    );

    expectCleanAudit(result);
  });
});
