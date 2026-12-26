/**
 * Wave 80 — hermetic tests for startup lifecycle clock honesty auditing:
 * phase-sum reconciliation, prewarm exclusion detection and invalid timing
 * values.
 */

import { describe, expect, test } from 'bun:test';

import {
  P80_LIFECYCLE_CLOCKS_SCHEMA,
  auditColdStartHonesty,
  type StartupPhaseTimings,
} from '../src/p80-lifecycle-clocks.ts';

function timings(overrides: Partial<StartupPhaseTimings> = {}): StartupPhaseTimings {
  return {
    processStartMs: 10,
    storeOpenMs: 20,
    constructorPrewarmMs: 0,
    explicitPrewarmMs: 0,
    firstReadMs: 15,
    endToEndColdMs: 45,
    ...overrides,
  };
}

describe('auditColdStartHonesty', () => {
  test('honest when phases sum exactly to end-to-end cold time', () => {
    const audit = auditColdStartHonesty(timings());
    expect(audit.schema).toBe(P80_LIFECYCLE_CLOCKS_SCHEMA);
    expect(audit.honest).toBe(true);
    expect(audit.phaseSumMs).toBe(45);
    expect(audit.reconciliationDeltaMs).toBe(0);
    expect(audit.prewarmExcludedFromColdClaim).toBe(false);
    expect(audit.reasons).toEqual([]);
  });

  test('honest when phases are included and end-to-end is within default tolerance', () => {
    const audit = auditColdStartHonesty(
      timings({
        constructorPrewarmMs: 30,
        explicitPrewarmMs: 5,
        firstReadMs: 15,
        endToEndColdMs: 78,
      }),
    );
    expect(audit.phaseSumMs).toBe(80);
    expect(audit.reconciliationDeltaMs).toBe(-2);
    expect(audit.prewarmExcludedFromColdClaim).toBe(false);
    expect(audit.honest).toBe(true);
    expect(audit.reasons).toEqual([]);
  });

  test('prewarm excluded from cold claim is flagged and dishonest', () => {
    const audit = auditColdStartHonesty(
      timings({
        constructorPrewarmMs: 40,
        endToEndColdMs: 45,
      }),
    );
    expect(audit.phaseSumMs).toBe(85);
    expect(audit.prewarmExcludedFromColdClaim).toBe(true);
    expect(audit.honest).toBe(false);
    expect(audit.reasons).toContain('prewarm_excluded_from_cold_claim');
    expect(audit.reasons).toContain('phase_sum_exceeds_end_to_end');
  });

  test('explicit prewarm excluded from cold claim is flagged', () => {
    const audit = auditColdStartHonesty(
      timings({
        explicitPrewarmMs: 25,
        endToEndColdMs: 45,
      }),
    );
    expect(audit.prewarmExcludedFromColdClaim).toBe(true);
    expect(audit.honest).toBe(false);
  });

  test('phase sum exceeding end-to-end without prewarm is still dishonestly reconciled', () => {
    const audit = auditColdStartHonesty(
      timings({
        endToEndColdMs: 30,
      }),
    );
    expect(audit.phaseSumMs).toBe(45);
    expect(audit.reconciliationDeltaMs).toBe(-15);
    expect(audit.prewarmExcludedFromColdClaim).toBe(false);
    expect(audit.honest).toBe(false);
    expect(audit.reasons).toEqual(['phase_sum_exceeds_end_to_end']);
  });

  test('custom tolerance controls the phase reconciliation boundary', () => {
    const excluded = auditColdStartHonesty(
      timings({
        constructorPrewarmMs: 10,
        explicitPrewarmMs: 0,
        endToEndColdMs: 45,
      }),
      { toleranceMs: 5 },
    );
    expect(excluded.honest).toBe(false);

    const tolerated = auditColdStartHonesty(
      timings({
        constructorPrewarmMs: 10,
        explicitPrewarmMs: 0,
        endToEndColdMs: 45,
      }),
      { toleranceMs: 12 },
    );
    expect(tolerated.phaseSumMs).toBe(55);
    expect(tolerated.prewarmExcludedFromColdClaim).toBe(false);
    expect(tolerated.reconciliationDeltaMs).toBe(-10);
    expect(tolerated.honest).toBe(true);
    expect(tolerated.reasons).toEqual([]);
  });

  test('rejects negative and non-finite timing values', () => {
    const cases: Partial<StartupPhaseTimings>[] = [
      { processStartMs: -1 },
      { storeOpenMs: Number.NaN },
      { constructorPrewarmMs: Number.POSITIVE_INFINITY },
      { explicitPrewarmMs: Number.NEGATIVE_INFINITY },
      { firstReadMs: -0.5 },
      { endToEndColdMs: Number.NaN },
    ];
    for (const override of cases) {
      const audit = auditColdStartHonesty(timings(override));
      expect(audit.schema).toBe(P80_LIFECYCLE_CLOCKS_SCHEMA);
      expect(audit.honest).toBe(false);
      expect(audit.reasons).toContain('invalid_timing_value');
      expect(audit.reasons.filter((reason) => reason === 'invalid_timing_value')).toHaveLength(1);
    }
  });

  test('zero prewarm with phase excess reports only reconciliation reason', () => {
    const audit = auditColdStartHonesty(
      timings({
        constructorPrewarmMs: 0,
        explicitPrewarmMs: 0,
        endToEndColdMs: 0,
      }),
    );
    expect(audit.phaseSumMs).toBe(45);
    expect(audit.reconciliationDeltaMs).toBe(-45);
    expect(audit.prewarmExcludedFromColdClaim).toBe(false);
    expect(audit.reasons).toEqual(['phase_sum_exceeds_end_to_end']);
    expect(audit.honest).toBe(false);
  });
});
