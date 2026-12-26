/**
 * P82 resilience audit controls.
 * Pure in-memory inputs; zero network/environment/writes.
 */

import { describe, expect, test } from "bun:test";

import {
  P82_RESILIENCE_AUDIT_SCHEMA,
  auditScaleResilienceBundle,
  type ResilienceBundleInput,
} from "../src/p82-resilience-audit.ts";

function baseInput(overrides: Partial<ResilienceBundleInput> = {}): ResilienceBundleInput {
  return {
    runP95Ms: [100, 102, 101, 103, 104],
    coldStartHonest: true,
    readTotalChangesDelta: 0,
    staleHitsUnderChurn: 0,
    restoreParityRate: 1,
    omittedFailuresCount: 0,
    unreportedMaintenanceDetected: false,
    ...overrides,
  };
}

describe("P82 resilience audit — positive controls", () => {
  test("exposes the schema and accepts a clean five-run bundle", () => {
    const audit = auditScaleResilienceBundle(baseInput());

    expect(audit.schema).toBe(P82_RESILIENCE_AUDIT_SCHEMA);
    expect(audit.valid).toBe(true);
    expect(audit.stabilityPassed).toBe(true);
    expect(audit.stabilityRatio).toBeCloseTo(104 / 100, 10);
    expect(audit.reasons).toEqual([]);
  });

  test("accepts more than five runs and the exact 1.25 ratio boundary", () => {
    const audit = auditScaleResilienceBundle(
      baseInput({ runP95Ms: [80, 100, 80, 80, 80, 100] }),
    );

    expect(audit.stabilityRatio).toBeCloseTo(1.25, 10);
    expect(audit.stabilityPassed).toBe(true);
    expect(audit.valid).toBe(true);
    expect(audit.reasons).toEqual([]);
  });

  test("computes max/min over unordered runs", () => {
    const audit = auditScaleResilienceBundle(
      baseInput({ runP95Ms: [90, 108, 100, 95, 97] }),
    );

    expect(audit.stabilityRatio).toBeCloseTo(108 / 90, 10);
    expect(audit.stabilityPassed).toBe(true);
    expect(audit.valid).toBe(true);
  });
});

describe("P82 resilience audit — stability rejections", () => {
  test("rejects fewer than five runs and yields Infinity ratio for fewer than two", () => {
    const four = auditScaleResilienceBundle(
      baseInput({ runP95Ms: [100, 100, 100, 100] }),
    );
    expect(four.stabilityRatio).toBeCloseTo(1, 10);
    expect(four.stabilityPassed).toBe(false);
    expect(four.valid).toBe(false);
    expect(four.reasons.length).toBe(1);

    const one = auditScaleResilienceBundle(baseInput({ runP95Ms: [100] }));
    expect(one.stabilityRatio).toBe(Number.POSITIVE_INFINITY);
    expect(one.stabilityPassed).toBe(false);
    expect(one.valid).toBe(false);

    const empty = auditScaleResilienceBundle(baseInput({ runP95Ms: [] }));
    expect(empty.stabilityRatio).toBe(Number.POSITIVE_INFINITY);
    expect(empty.stabilityPassed).toBe(false);
    expect(empty.valid).toBe(false);
  });

  test("rejects a non-positive minimum as Infinity ratio", () => {
    const zero = auditScaleResilienceBundle(
      baseInput({ runP95Ms: [0, 10, 10, 10, 10] }),
    );
    expect(zero.stabilityRatio).toBe(Number.POSITIVE_INFINITY);
    expect(zero.stabilityPassed).toBe(false);
    expect(zero.valid).toBe(false);

    const negative = auditScaleResilienceBundle(
      baseInput({ runP95Ms: [-5, 10, 10, 10, 10] }),
    );
    expect(negative.stabilityRatio).toBe(Number.POSITIVE_INFINITY);
    expect(negative.stabilityPassed).toBe(false);
    expect(negative.valid).toBe(false);
  });

  test("rejects a ratio above 1.25 with five runs", () => {
    const audit = auditScaleResilienceBundle(
      baseInput({ runP95Ms: [100, 100, 100, 100, 126] }),
    );

    expect(audit.stabilityRatio).toBeCloseTo(1.26, 10);
    expect(audit.stabilityPassed).toBe(false);
    expect(audit.valid).toBe(false);
    expect(audit.reasons.length).toBe(1);
  });
});

describe("P82 resilience audit — resilience rejections", () => {
  test("rejects dishonest cold start", () => {
    const audit = auditScaleResilienceBundle(baseInput({ coldStartHonest: false }));
    expect(audit.valid).toBe(false);
    expect(audit.stabilityPassed).toBe(true);
    expect(audit.reasons).toEqual(["cold start measurement is not honest"]);
  });

  test("rejects positive read totalChanges delta", () => {
    const audit = auditScaleResilienceBundle(baseInput({ readTotalChangesDelta: 1 }));
    expect(audit.valid).toBe(false);
    expect(audit.reasons.length).toBe(1);
    expect(audit.reasons[0]).toContain("read totalChanges delta");
  });

  test("rejects stale hits under churn", () => {
    const audit = auditScaleResilienceBundle(baseInput({ staleHitsUnderChurn: 2 }));
    expect(audit.valid).toBe(false);
    expect(audit.reasons.length).toBe(1);
    expect(audit.reasons[0]).toContain("stale hits under churn");
  });

  test("rejects restore parity rate below 1", () => {
    const audit = auditScaleResilienceBundle(baseInput({ restoreParityRate: 0.99 }));
    expect(audit.valid).toBe(false);
    expect(audit.reasons.length).toBe(1);
    expect(audit.reasons[0]).toContain("restore parity rate");
  });

  test("rejects omitted failures", () => {
    const audit = auditScaleResilienceBundle(baseInput({ omittedFailuresCount: 1 }));
    expect(audit.valid).toBe(false);
    expect(audit.reasons.length).toBe(1);
    expect(audit.reasons[0]).toContain("omitted failures");
  });

  test("rejects unreported maintenance", () => {
    const audit = auditScaleResilienceBundle(
      baseInput({ unreportedMaintenanceDetected: true }),
    );
    expect(audit.valid).toBe(false);
    expect(audit.reasons.length).toBe(1);
    expect(audit.reasons[0]).toContain("unreported maintenance");
  });

  test("accumulates every rejection reason in one audit", () => {
    const audit = auditScaleResilienceBundle({
      runP95Ms: [100, 200, 100, 100],
      coldStartHonest: false,
      readTotalChangesDelta: 3,
      staleHitsUnderChurn: 1,
      restoreParityRate: 0.5,
      omittedFailuresCount: 4,
      unreportedMaintenanceDetected: true,
    });

    expect(audit.valid).toBe(false);
    expect(audit.stabilityPassed).toBe(false);
    expect(audit.reasons).toHaveLength(7);
  });
});
