/**
 * Independent negative/failure controls for p80-lifecycle-clocks.
 *
 * Consumes only the frozen symbols from "../src/p80-lifecycle-clocks.ts".
 * A cold-start claim that omits constructorPrewarmMs from endToEndColdMs must
 * fail the honesty audit with honest === false and
 * prewarmExcludedFromColdClaim === true.
 */

import { describe, expect, test } from "bun:test";

import {
  P80_LIFECYCLE_CLOCKS_SCHEMA,
  auditColdStartHonesty,
  type StartupClockAudit,
  type StartupPhaseTimings,
} from "../src/p80-lifecycle-clocks.ts";

const INCLUSIVE_PHASES: StartupPhaseTimings = {
  processStartMs: 42,
  storeOpenMs: 135,
  constructorPrewarmMs: 240,
  explicitPrewarmMs: 38,
  firstReadMs: 27,
  endToEndColdMs: 482,
};

const CONSTRUCTOR_PREWARM_EXCLUDED: StartupPhaseTimings = {
  ...INCLUSIVE_PHASES,
  endToEndColdMs:
    INCLUSIVE_PHASES.endToEndColdMs -
    INCLUSIVE_PHASES.constructorPrewarmMs,
};

const CONSTRUCTOR_ONLY_PREWARM: StartupPhaseTimings = {
  processStartMs: 30,
  storeOpenMs: 90,
  constructorPrewarmMs: 150,
  explicitPrewarmMs: 0,
  firstReadMs: 20,
  endToEndColdMs: 140,
};

function expectDishonestPrewarmExclusion(
  audit: StartupClockAudit,
  expectedPhaseSumMs: number,
  expectedDeltaMs: number,
): void {
  expect(audit.schema).toBe(P80_LIFECYCLE_CLOCKS_SCHEMA);
  expect(audit.honest).toBe(false);
  expect(audit.prewarmExcludedFromColdClaim).toBe(true);
  expect(audit.phaseSumMs).toBe(expectedPhaseSumMs);
  expect(audit.reconciliationDeltaMs).toBe(expectedDeltaMs);
  expect(audit.reasons).toContain("prewarm_excluded_from_cold_claim");
  expect(audit.reasons).toContain("phase_sum_exceeds_end_to_end");
}

describe("p80 lifecycle clocks negative controls", () => {
  test("inclusive cold-start phases are an honest baseline", () => {
    const audit = auditColdStartHonesty(INCLUSIVE_PHASES);

    expect(audit.schema).toBe(P80_LIFECYCLE_CLOCKS_SCHEMA);
    expect(audit.honest).toBe(true);
    expect(audit.phaseSumMs).toBe(482);
    expect(audit.reconciliationDeltaMs).toBe(0);
    expect(audit.prewarmExcludedFromColdClaim).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test("excluding constructorPrewarmMs from endToEndColdMs fails the honesty audit", () => {
    const audit = auditColdStartHonesty(CONSTRUCTOR_PREWARM_EXCLUDED);

    expect(audit.schema).toBe(P80_LIFECYCLE_CLOCKS_SCHEMA);
    expect(audit.honest).toBe(false);
    expect(audit.prewarmExcludedFromColdClaim).toBe(true);
    expect(audit.phaseSumMs).toBe(482);
    expect(audit.reconciliationDeltaMs).toBe(-240);
    expect(audit.reasons.length).toBeGreaterThan(0);
  });

  test("constructor prewarm alone is detected when explicit prewarm is zero", () => {
    const audit = auditColdStartHonesty(CONSTRUCTOR_ONLY_PREWARM);

    expectDishonestPrewarmExclusion(audit, 290, -150);
  });

  test("constructor prewarm exclusion is rejected across different magnitudes", () => {
    const cases: readonly { inclusive: StartupPhaseTimings; excluded: StartupPhaseTimings }[] = [
      {
        inclusive: {
          processStartMs: 10,
          storeOpenMs: 40,
          constructorPrewarmMs: 12,
          explicitPrewarmMs: 5,
          firstReadMs: 8,
          endToEndColdMs: 75,
        },
        excluded: {
          processStartMs: 10,
          storeOpenMs: 40,
          constructorPrewarmMs: 12,
          explicitPrewarmMs: 5,
          firstReadMs: 8,
          endToEndColdMs: 63,
        },
      },
      {
        inclusive: {
          processStartMs: 25,
          storeOpenMs: 110,
          constructorPrewarmMs: 60,
          explicitPrewarmMs: 15,
          firstReadMs: 20,
          endToEndColdMs: 230,
        },
        excluded: {
          processStartMs: 25,
          storeOpenMs: 110,
          constructorPrewarmMs: 60,
          explicitPrewarmMs: 15,
          firstReadMs: 20,
          endToEndColdMs: 170,
        },
      },
    ];

    for (const { inclusive, excluded } of cases) {
      const honestBaseline = auditColdStartHonesty(inclusive);
      expect(honestBaseline.honest).toBe(true);
      expect(honestBaseline.prewarmExcludedFromColdClaim).toBe(false);

      const dishonest = auditColdStartHonesty(excluded);
      expect(dishonest.schema).toBe(P80_LIFECYCLE_CLOCKS_SCHEMA);
      expect(dishonest.honest).toBe(false);
      expect(dishonest.prewarmExcludedFromColdClaim).toBe(true);
      expect(dishonest.phaseSumMs).toBe(inclusive.endToEndColdMs);
      expect(dishonest.reconciliationDeltaMs).toBe(
        -inclusive.constructorPrewarmMs,
      );
      expect(dishonest.reasons.length).toBeGreaterThan(0);
    }
  });
});
