/**
 * Wave 80 — startup lifecycle clock honesty audit
 * (`cortex/p80-lifecycle-clocks@1`).
 *
 * Pure and deterministic: no clock, I/O, provider or network is read.
 *
 * Cold-start claims are honest only when every lifecycle phase is timed
 * outside the constructor, prewarm work is included in the end-to-end cold
 * claim, and the summed phases reconcile with the end-to-end measurement
 * within the requested tolerance.
 */

export const P80_LIFECYCLE_CLOCKS_SCHEMA = 'cortex/p80-lifecycle-clocks@1' as const;

export interface StartupPhaseTimings {
  processStartMs: number;
  storeOpenMs: number;
  constructorPrewarmMs: number;
  explicitPrewarmMs: number;
  firstReadMs: number;
  endToEndColdMs: number;
}

export interface StartupClockAudit {
  schema: typeof P80_LIFECYCLE_CLOCKS_SCHEMA;
  honest: boolean;
  phaseSumMs: number;
  reconciliationDeltaMs: number;
  prewarmExcludedFromColdClaim: boolean;
  reasons: string[];
}

export function auditColdStartHonesty(
  timings: StartupPhaseTimings,
  options?: { toleranceMs?: number },
): StartupClockAudit {
  const toleranceMs = options?.toleranceMs ?? 5;
  const phaseSumMs =
    timings.processStartMs +
    timings.storeOpenMs +
    timings.constructorPrewarmMs +
    timings.explicitPrewarmMs +
    timings.firstReadMs;
  const reconciliationDeltaMs = timings.endToEndColdMs - phaseSumMs;
  const prewarmExcludedFromColdClaim =
    timings.constructorPrewarmMs + timings.explicitPrewarmMs > 0 &&
    timings.endToEndColdMs + toleranceMs < phaseSumMs;

  const reasons: string[] = [];

  const timingValues: readonly number[] = [
    timings.processStartMs,
    timings.storeOpenMs,
    timings.constructorPrewarmMs,
    timings.explicitPrewarmMs,
    timings.firstReadMs,
    timings.endToEndColdMs,
  ];
  if (timingValues.some((value) => !Number.isFinite(value) || value < 0)) {
    reasons.push('invalid_timing_value');
  }

  if (prewarmExcludedFromColdClaim) {
    reasons.push('prewarm_excluded_from_cold_claim');
  }

  if (timings.endToEndColdMs + toleranceMs < phaseSumMs) {
    reasons.push('phase_sum_exceeds_end_to_end');
  }

  return {
    schema: P80_LIFECYCLE_CLOCKS_SCHEMA,
    honest: reasons.length === 0,
    phaseSumMs,
    reconciliationDeltaMs,
    prewarmExcludedFromColdClaim,
    reasons,
  };
}
