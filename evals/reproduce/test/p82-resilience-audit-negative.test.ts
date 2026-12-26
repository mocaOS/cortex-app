/**
 * Independent negative/failure controls for the resilience bundle audit.
 *
 * Imports only the frozen contract symbols from
 * "../src/p82-resilience-audit.ts".
 *
 * Proves auditScaleResilienceBundle rejects (valid === false with non-empty
 * reasons) a bundle whose five-run p95 history is stable, cold start is
 * honest and restore parity is complete, when any one of these defects is
 * injected:
 *   1. omitted failures (omittedFailuresCount > 0);
 *   2. stale reads under churn (staleHitsUnderChurn > 0);
 *   3. unreported maintenance (unreportedMaintenanceDetected === true);
 *   4. read-path SQLite writes (readTotalChangesDelta > 0).
 */

import { describe, expect, test } from "bun:test";

import {
  P82_RESILIENCE_AUDIT_SCHEMA,
  auditScaleResilienceBundle,
  type ResilienceBundleAudit,
  type ResilienceBundleInput,
} from "../src/p82-resilience-audit.ts";

const STABLE_RUN_P95_MS = [100, 102, 104, 101, 103] as const;

function baselineInput(
  overrides: Partial<ResilienceBundleInput> = {},
): ResilienceBundleInput {
  return {
    runP95Ms: [...STABLE_RUN_P95_MS],
    coldStartHonest: true,
    readTotalChangesDelta: 0,
    staleHitsUnderChurn: 0,
    restoreParityRate: 1,
    omittedFailuresCount: 0,
    unreportedMaintenanceDetected: false,
    ...overrides,
  };
}

function assertAuditShape(audit: ResilienceBundleAudit): void {
  expect(audit.schema).toBe(P82_RESILIENCE_AUDIT_SCHEMA);
  expect(audit.schema).toBe("cortex/p82-resilience-audit@1");
  expect(typeof audit.valid).toBe("boolean");
  expect(typeof audit.stabilityRatio).toBe("number");
  expect(typeof audit.stabilityPassed).toBe("boolean");
  expect(Array.isArray(audit.reasons)).toBe(true);
  for (const reason of audit.reasons) {
    expect(typeof reason).toBe("string");
    expect(reason.length).toBeGreaterThan(0);
  }
}

function expectRejected(input: ResilienceBundleInput): ResilienceBundleAudit {
  const audit = auditScaleResilienceBundle(input);
  assertAuditShape(audit);
  expect(audit.valid).toBe(false);
  expect(audit.reasons.length).toBeGreaterThan(0);
  return audit;
}

describe("auditScaleResilienceBundle independent negative controls", () => {
  test("clean stable five-run bundle passes as the control baseline", () => {
    const audit = auditScaleResilienceBundle(baselineInput());

    assertAuditShape(audit);
    expect(audit.valid).toBe(true);
    expect(audit.stabilityPassed).toBe(true);
    expect(Number.isFinite(audit.stabilityRatio)).toBe(true);
    expect(audit.stabilityRatio).toBeGreaterThan(0);
    expect(audit.reasons).toEqual([]);
  });

  test("omitted failures reject an otherwise stable bundle", () => {
    for (const omitted of [1, 3]) {
      expectRejected(baselineInput({ omittedFailuresCount: omitted }));
    }
  });

  test("stale reads under churn reject an otherwise stable bundle", () => {
    for (const staleHits of [1, 4]) {
      expectRejected(baselineInput({ staleHitsUnderChurn: staleHits }));
    }
  });

  test("unreported maintenance rejects an otherwise stable bundle", () => {
    expectRejected(
      baselineInput({ unreportedMaintenanceDetected: true }),
    );
  });

  test("read-path SQLite writes reject an otherwise stable bundle", () => {
    for (const readDelta of [1, 5]) {
      expectRejected(baselineInput({ readTotalChangesDelta: readDelta }));
    }
  });

  test("all four resilience faults combined are rejected", () => {
    expectRejected(
      baselineInput({
        readTotalChangesDelta: 2,
        staleHitsUnderChurn: 3,
        omittedFailuresCount: 2,
        unreportedMaintenanceDetected: true,
      }),
    );
  });
});
