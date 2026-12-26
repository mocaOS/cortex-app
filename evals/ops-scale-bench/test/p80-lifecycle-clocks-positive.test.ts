/**
 * Independent positive control for the p80 lifecycle clock contract.
 *
 * Exercises only the frozen symbols from ../src/p80-lifecycle-clocks.ts.
 * Every case is an honest cold start whose end-to-end cold measurement covers
 * the full phase sum (endToEndColdMs >= phaseSumMs), so the audit must report
 * honest: true, prewarmExcludedFromColdClaim: false and reasons: [].
 */

import { describe, expect, test } from "bun:test";

import {
  P80_LIFECYCLE_CLOCKS_SCHEMA,
  auditColdStartHonesty,
  type StartupClockAudit,
  type StartupPhaseTimings,
} from "../src/p80-lifecycle-clocks.ts";

function phaseSum(timings: StartupPhaseTimings): number {
  return (
    timings.processStartMs +
    timings.storeOpenMs +
    timings.constructorPrewarmMs +
    timings.explicitPrewarmMs +
    timings.firstReadMs
  );
}

function expectHonest(
  timings: StartupPhaseTimings,
  options?: { toleranceMs?: number },
): StartupClockAudit {
  const audit = auditColdStartHonesty(timings, options);
  const expectedSum = phaseSum(timings);
  const expectedDelta = timings.endToEndColdMs - expectedSum;

  expect(timings.endToEndColdMs).toBeGreaterThanOrEqual(expectedSum);
  expect(audit.schema).toBe(P80_LIFECYCLE_CLOCKS_SCHEMA);
  expect(audit.schema).toBe("cortex/p80-lifecycle-clocks@1");
  expect(audit.phaseSumMs).toBe(expectedSum);
  expect(audit.reconciliationDeltaMs).toBe(expectedDelta);
  expect(audit.reconciliationDeltaMs).toBeGreaterThanOrEqual(0);
  expect(audit.honest).toBe(true);
  expect(audit.prewarmExcludedFromColdClaim).toBe(false);
  expect(Array.isArray(audit.reasons)).toBe(true);
  expect(audit.reasons).toEqual([]);
  return audit;
}

describe("p80 lifecycle clocks positive control", () => {
  test("reports an honest exact reconciliation when end-to-end equals the phase sum", () => {
    const timings: StartupPhaseTimings = {
      processStartMs: 42,
      storeOpenMs: 18.5,
      constructorPrewarmMs: 126.25,
      explicitPrewarmMs: 33.75,
      firstReadMs: 9.5,
      endToEndColdMs: 230,
    };

    const audit = expectHonest(timings);
    expect(audit.phaseSumMs).toBe(230);
    expect(audit.reconciliationDeltaMs).toBe(0);
  });

  test("accepts positive end-to-end slack over the phase sum within tolerance", () => {
    const moderate: StartupPhaseTimings = {
      processStartMs: 55,
      storeOpenMs: 21,
      constructorPrewarmMs: 310,
      explicitPrewarmMs: 90,
      firstReadMs: 14,
      endToEndColdMs: 512,
    };
    const moderateAudit = expectHonest(moderate, { toleranceMs: 25 });
    expect(moderateAudit.phaseSumMs).toBe(490);
    expect(moderateAudit.reconciliationDeltaMs).toBe(22);

    const largeSlack: StartupPhaseTimings = {
      processStartMs: 55,
      storeOpenMs: 21,
      constructorPrewarmMs: 310,
      explicitPrewarmMs: 90,
      firstReadMs: 14,
      endToEndColdMs: 600,
    };
    const largeSlackAudit = expectHonest(largeSlack, { toleranceMs: 120 });
    expect(largeSlackAudit.phaseSumMs).toBe(490);
    expect(largeSlackAudit.reconciliationDeltaMs).toBe(110);
  });

  test("treats zero tolerance as honest when end-to-end exactly reconciles", () => {
    const timings: StartupPhaseTimings = {
      processStartMs: 75.5,
      storeOpenMs: 24.25,
      constructorPrewarmMs: 410.5,
      explicitPrewarmMs: 115.75,
      firstReadMs: 30.0,
      endToEndColdMs: 656,
    };

    const audit = expectHonest(timings, { toleranceMs: 0 });
    expect(audit.phaseSumMs).toBe(656);
    expect(audit.reconciliationDeltaMs).toBe(0);
  });

  test("honors honest cold starts dominated by constructor prewarm", () => {
    const timings: StartupPhaseTimings = {
      processStartMs: 120,
      storeOpenMs: 45,
      constructorPrewarmMs: 820,
      explicitPrewarmMs: 0,
      firstReadMs: 65,
      endToEndColdMs: 1050,
    };

    const audit = expectHonest(timings);
    expect(audit.phaseSumMs).toBe(1050);
    expect(audit.reconciliationDeltaMs).toBe(0);
    expect(audit.prewarmExcludedFromColdClaim).toBe(false);
  });

  test("honors honest cold starts dominated by explicit prewarm", () => {
    const timings: StartupPhaseTimings = {
      processStartMs: 80,
      storeOpenMs: 30.5,
      constructorPrewarmMs: 0,
      explicitPrewarmMs: 420.25,
      firstReadMs: 25.25,
      endToEndColdMs: 558,
    };

    const audit = expectHonest(timings, { toleranceMs: 3 });
    expect(audit.phaseSumMs).toBe(556);
    expect(audit.reconciliationDeltaMs).toBe(2);
    expect(audit.prewarmExcludedFromColdClaim).toBe(false);
  });

  test("honors honest cold starts with no prewarm phases at all", () => {
    const timings: StartupPhaseTimings = {
      processStartMs: 35,
      storeOpenMs: 12.5,
      constructorPrewarmMs: 0,
      explicitPrewarmMs: 0,
      firstReadMs: 7.5,
      endToEndColdMs: 55,
    };

    const audit = expectHonest(timings);
    expect(audit.phaseSumMs).toBe(55);
    expect(audit.reconciliationDeltaMs).toBe(0);
    expect(audit.prewarmExcludedFromColdClaim).toBe(false);
  });

  test("reconciles a deterministic grid of realistic honest cold-start profiles", () => {
    for (let index = 0; index < 12; index += 1) {
      const timings: StartupPhaseTimings = {
        processStartMs: 10 + index,
        storeOpenMs: 2.5 + (index % 3) * 0.5,
        constructorPrewarmMs: index % 2 === 0 ? 118.25 : 0,
        explicitPrewarmMs: (index % 3) * 17.5,
        firstReadMs: 4.5 + (index % 4) * 0.25,
        endToEndColdMs: 0,
      };
      const slack = index * 0.25;
      timings.endToEndColdMs = phaseSum(timings) + slack;

      const audit = expectHonest(timings, { toleranceMs: 3 });
      expect(audit.phaseSumMs).toBe(phaseSum(timings));
      expect(audit.reconciliationDeltaMs).toBe(slack);
    }
  });

  test("reconciles a large 60k-style honest cold start with prewarm included", () => {
    const timings: StartupPhaseTimings = {
      processStartMs: 310,
      storeOpenMs: 85,
      constructorPrewarmMs: 1420,
      explicitPrewarmMs: 260,
      firstReadMs: 118,
      endToEndColdMs: 2201.5,
    };

    const audit = expectHonest(timings, { toleranceMs: 10 });
    expect(audit.phaseSumMs).toBe(2193);
    expect(audit.reconciliationDeltaMs).toBe(8.5);
    expect(audit.honest).toBe(true);
    expect(audit.prewarmExcludedFromColdClaim).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test("is deterministic and leaves the input timings unmutated", () => {
    const timings: StartupPhaseTimings = {
      processStartMs: 64,
      storeOpenMs: 19.5,
      constructorPrewarmMs: 275.25,
      explicitPrewarmMs: 88.75,
      firstReadMs: 12.5,
      endToEndColdMs: 462,
    };
    const snapshot: StartupPhaseTimings = { ...timings };

    const first = auditColdStartHonesty(timings, { toleranceMs: 4 });
    const second = auditColdStartHonesty(timings, { toleranceMs: 4 });

    expect(timings).toEqual(snapshot);
    expect(first).toEqual(second);
    expectHonest(timings, { toleranceMs: 4 });
    expect(first.schema).toBe(P80_LIFECYCLE_CLOCKS_SCHEMA);
    expect(first.phaseSumMs).toBe(460);
    expect(first.reconciliationDeltaMs).toBe(2);
    expect(first.honest).toBe(true);
    expect(first.prewarmExcludedFromColdClaim).toBe(false);
    expect(first.reasons).toEqual([]);
  });
});
