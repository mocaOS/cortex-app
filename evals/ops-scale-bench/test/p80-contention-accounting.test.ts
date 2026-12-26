import { describe, expect, test } from "bun:test";

import {
  P80_CONTENTION_SCHEMA,
  summarizeContentionAccounting,
  type ContentionLoadObservation,
} from "../src/p80-contention-accounting.ts";

function healthyObservation(
  overrides: Partial<ContentionLoadObservation> = {},
): ContentionLoadObservation {
  return {
    offeredArrivals: 20,
    completedOk: 14,
    rejectedAdmission: 4,
    timedOut: 0,
    cancelled: 2,
    errored: 0,
    acceptedWrites: 12,
    retainedIndependentFacts: 12,
    runP95Ms: [40, 42, 44, 46, 48],
    ...overrides,
  };
}

describe("contention accounting", () => {
  test("emits the cortex schema and passes a fully reconciled stable run", () => {
    const report = summarizeContentionAccounting(healthyObservation());

    expect(report.schema).toBe(P80_CONTENTION_SCHEMA);
    expect(report.schema).toBe("cortex/p80-contention@1");
    expect(report).toEqual({
      schema: "cortex/p80-contention@1",
      ok: true,
      accountedArrivals: 20,
      lostArrivalsCount: 0,
      lostWritesCount: 0,
      runStabilityRatio: 1.2,
      stabilityPassed: true,
      reasons: [],
    });
  });

  test("accounts every terminal arrival outcome", () => {
    const report = summarizeContentionAccounting(
      healthyObservation({
        offeredArrivals: 10,
        completedOk: 3,
        rejectedAdmission: 2,
        timedOut: 2,
        cancelled: 1,
        errored: 2,
        runP95Ms: [25, 25, 25, 25, 25],
      }),
    );

    expect(report.accountedArrivals).toBe(10);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.ok).toBe(false);
    expect(report.reasons).toEqual([
      "timeouts_observed",
      "errors_observed",
    ]);
  });

  test("reports both under-accounted and over-accounted arrival deltas", () => {
    const under = summarizeContentionAccounting(
      healthyObservation({ offeredArrivals: 23 }),
    );
    expect(under.accountedArrivals).toBe(20);
    expect(under.lostArrivalsCount).toBe(3);
    expect(under.ok).toBe(false);
    expect(under.reasons).toContain("lost_arrivals");

    const over = summarizeContentionAccounting(
      healthyObservation({ offeredArrivals: 17 }),
    );
    expect(over.accountedArrivals).toBe(20);
    expect(over.lostArrivalsCount).toBe(3);
    expect(over.ok).toBe(false);
    expect(over.reasons).toContain("lost_arrivals");
  });

  test("clamps lost writes at zero and flags accepted-but-not-retained writes", () => {
    const lost = summarizeContentionAccounting(
      healthyObservation({
        acceptedWrites: 15,
        retainedIndependentFacts: 11,
      }),
    );
    expect(lost.lostWritesCount).toBe(4);
    expect(lost.ok).toBe(false);
    expect(lost.reasons).toEqual(["lost_writes"]);

    const duplicated = summarizeContentionAccounting(
      healthyObservation({
        acceptedWrites: 8,
        retainedIndependentFacts: 12,
      }),
    );
    expect(duplicated.lostWritesCount).toBe(0);
    expect(duplicated.ok).toBe(true);
    expect(duplicated.reasons).toEqual([]);
  });

  test("requires at least five runs for stability", () => {
    const fourStable = summarizeContentionAccounting(
      healthyObservation({ runP95Ms: [30, 30, 30, 30] }),
    );
    expect(fourStable.runStabilityRatio).toBe(1);
    expect(fourStable.stabilityPassed).toBe(false);
    expect(fourStable.ok).toBe(false);
    expect(fourStable.reasons).toEqual(["insufficient_runs"]);

    const oneRun = summarizeContentionAccounting(
      healthyObservation({ runP95Ms: [30] }),
    );
    expect(oneRun.runStabilityRatio).toBe(Infinity);
    expect(oneRun.stabilityPassed).toBe(false);
    expect(oneRun.ok).toBe(false);
    expect(oneRun.reasons).toContain("insufficient_runs");

    const noRuns = summarizeContentionAccounting(
      healthyObservation({ runP95Ms: [] }),
    );
    expect(noRuns.runStabilityRatio).toBe(Infinity);
    expect(noRuns.stabilityPassed).toBe(false);
    expect(noRuns.ok).toBe(false);
    expect(noRuns.reasons).toContain("insufficient_runs");
  });

  test("computes max/min p95 ratio and enforces the 1.25 ceiling", () => {
    const atLimit = summarizeContentionAccounting(
      healthyObservation({ runP95Ms: [40, 45, 50, 48, 42] }),
    );
    expect(atLimit.runStabilityRatio).toBeCloseTo(1.25, 12);
    expect(atLimit.stabilityPassed).toBe(true);
    expect(atLimit.ok).toBe(true);
    expect(atLimit.reasons).toEqual([]);

    const overLimit = summarizeContentionAccounting(
      healthyObservation({ runP95Ms: [40, 41, 42, 43, 50.01] }),
    );
    expect(overLimit.runStabilityRatio).toBeGreaterThan(1.25);
    expect(overLimit.stabilityPassed).toBe(false);
    expect(overLimit.ok).toBe(false);
    expect(overLimit.reasons).toEqual(["unstable_p95_ratio"]);

    const fractional = summarizeContentionAccounting(
      healthyObservation({ runP95Ms: [80, 80, 80, 80, 100] }),
    );
    expect(fractional.runStabilityRatio).toBe(1.25);
    expect(fractional.stabilityPassed).toBe(true);
  });

  test("treats a non-positive p95 minimum as unstable", () => {
    const report = summarizeContentionAccounting(
      healthyObservation({ runP95Ms: [0, 10, 20, 30, 40] }),
    );
    expect(report.runStabilityRatio).toBe(Infinity);
    expect(report.stabilityPassed).toBe(false);
    expect(report.ok).toBe(false);
    expect(report.reasons).toEqual(["unstable_p95_ratio"]);
  });

  test("lists every failed invariant explicitly", () => {
    const report = summarizeContentionAccounting({
      offeredArrivals: 50,
      completedOk: 10,
      rejectedAdmission: 5,
      timedOut: 2,
      cancelled: 1,
      errored: 3,
      acceptedWrites: 9,
      retainedIndependentFacts: 6,
      runP95Ms: [10, 20, 30, 40, 50],
    });

    expect(report.ok).toBe(false);
    expect(report.accountedArrivals).toBe(21);
    expect(report.lostArrivalsCount).toBe(29);
    expect(report.lostWritesCount).toBe(3);
    expect(report.runStabilityRatio).toBe(5);
    expect(report.stabilityPassed).toBe(false);
    expect(report.reasons).toEqual([
      "lost_arrivals",
      "lost_writes",
      "unstable_p95_ratio",
      "timeouts_observed",
      "errors_observed",
    ]);
  });

  test("does not mutate the supplied observation", () => {
    const obs = healthyObservation();
    const snapshot = structuredClone(obs);

    summarizeContentionAccounting(obs);

    expect(obs).toEqual(snapshot);
  });
});
