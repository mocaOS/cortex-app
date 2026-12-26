/**
 * Wave 80 — independent positive control for contention accounting.
 *
 * Imports only the frozen contract symbols and asserts that fully reconciled
 * arrivals, zero lost writes (accepted writes === retained independent facts)
 * and five stable p95 runs pass accounting and stability.
 */

import { describe, expect, test } from "bun:test";

import {
  P80_CONTENTION_SCHEMA,
  summarizeContentionAccounting,
  type ContentionAccountingReport,
  type ContentionLoadObservation,
} from "../src/p80-contention-accounting.ts";

const STABLE_FIVE_RUN_P95_MS = [200, 204, 208, 202, 206] as const;

function reconciledObservation(
  overrides: Partial<ContentionLoadObservation> = {},
): ContentionLoadObservation {
  return {
    offeredArrivals: 1_000,
    completedOk: 800,
    rejectedAdmission: 100,
    timedOut: 40,
    cancelled: 35,
    errored: 25,
    acceptedWrites: 800,
    retainedIndependentFacts: 800,
    runP95Ms: STABLE_FIVE_RUN_P95_MS,
    ...overrides,
  };
}

describe("Wave 80 — contention accounting positive control", () => {
  test("reconciles offered arrivals across all admitted and rejected outcomes", () => {
    const observation = reconciledObservation();
    expect(
      observation.completedOk +
        observation.rejectedAdmission +
        observation.timedOut +
        observation.cancelled +
        observation.errored,
    ).toBe(observation.offeredArrivals);

    const report = summarizeContentionAccounting(observation);
    expect(report.schema).toBe(P80_CONTENTION_SCHEMA);
    expect(report.accountedArrivals).toBe(observation.offeredArrivals);
    expect(report.lostArrivalsCount).toBe(0);
  });

  test("keeps zero lost writes when accepted writes equal retained independent facts", () => {
    const observation = reconciledObservation({
      completedOk: 620,
      rejectedAdmission: 200,
      timedOut: 80,
      cancelled: 60,
      errored: 40,
      acceptedWrites: 620,
      retainedIndependentFacts: 620,
    });
    expect(observation.acceptedWrites).toBe(observation.retainedIndependentFacts);

    const report = summarizeContentionAccounting(observation);
    expect(report.lostWritesCount).toBe(0);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.accountedArrivals).toBe(observation.offeredArrivals);
  });

  test("accepts five stable runs with stability ratio at or below 1.25", () => {
    const observation = reconciledObservation();
    expect(observation.runP95Ms).toHaveLength(5);

    const report = summarizeContentionAccounting(observation);
    expect(report.runStabilityRatio).toBeLessThanOrEqual(1.25);
    expect(report.stabilityPassed).toBe(true);
  });

  test("yields ok true and stabilityPassed true for a fully reconciled, write-preserving, stable run", () => {
    // Reconciliation alone tolerates rejected/cancelled arrivals, but timeouts
    // and errors fail accounting; this positive control has neither while all
    // 1_000 offered arrivals remain accounted for.
    const observation: ContentionLoadObservation = reconciledObservation({
      completedOk: 865,
      timedOut: 0,
      errored: 0,
    });
    const report: ContentionAccountingReport =
      summarizeContentionAccounting(observation);

    expect(report.schema).toBe(P80_CONTENTION_SCHEMA);
    expect(report.accountedArrivals).toBe(1_000);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.lostWritesCount).toBe(0);
    expect(report.runStabilityRatio).toBeLessThanOrEqual(1.25);
    expect(report.stabilityPassed).toBe(true);
    expect(report.ok).toBe(true);
    expect(Array.isArray(report.reasons)).toBe(true);
  });

  test("passes a contention run with no rejected, timed-out, cancelled or errored arrivals", () => {
    const observation = reconciledObservation({
      offeredArrivals: 500,
      completedOk: 500,
      rejectedAdmission: 0,
      timedOut: 0,
      cancelled: 0,
      errored: 0,
      acceptedWrites: 500,
      retainedIndependentFacts: 500,
    });
    const report = summarizeContentionAccounting(observation);

    expect(report.accountedArrivals).toBe(500);
    expect(report.lostArrivalsCount).toBe(0);
    expect(report.lostWritesCount).toBe(0);
    expect(report.stabilityPassed).toBe(true);
    expect(report.ok).toBe(true);
  });
});
