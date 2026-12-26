/**
 * Contention accounting for offered load, admission outcomes, writer
 * retention and run-to-run p95 stability (`cortex/p80-contention@1`).
 *
 * Pure and deterministic: every denominator is derived directly from the
 * observed counts without reading clocks, environment or I/O.
 */

export const P80_CONTENTION_SCHEMA = "cortex/p80-contention@1" as const;

export interface ContentionLoadObservation {
  offeredArrivals: number;
  completedOk: number;
  rejectedAdmission: number;
  timedOut: number;
  cancelled: number;
  errored: number;
  acceptedWrites: number;
  retainedIndependentFacts: number;
  runP95Ms: readonly number[];
}

export interface ContentionAccountingReport {
  schema: typeof P80_CONTENTION_SCHEMA;
  ok: boolean;
  accountedArrivals: number;
  lostArrivalsCount: number;
  lostWritesCount: number;
  runStabilityRatio: number;
  stabilityPassed: boolean;
  reasons: string[];
}

const MIN_STABLE_RUNS = 5;
const MAX_STABLE_P95_RATIO = 1.25;

function stabilityRatio(runP95Ms: readonly number[]): number {
  if (runP95Ms.length < 2) return Infinity;
  const min = Math.min(...runP95Ms);
  const max = Math.max(...runP95Ms);
  if (!(min > 0)) return Infinity;
  return max / min;
}

/**
 * Reconciles offered arrivals, terminal outcomes, accepted versus retained
 * writes and repeat-run p95 stability into an explicit OK/reasons report.
 */
export function summarizeContentionAccounting(
  obs: ContentionLoadObservation,
): ContentionAccountingReport {
  const accountedArrivals =
    obs.completedOk +
    obs.rejectedAdmission +
    obs.timedOut +
    obs.cancelled +
    obs.errored;
  const lostArrivalsCount = Math.abs(obs.offeredArrivals - accountedArrivals);
  const lostWritesCount = Math.max(
    0,
    obs.acceptedWrites - obs.retainedIndependentFacts,
  );
  const runStabilityRatio = stabilityRatio(obs.runP95Ms);
  const stabilityPassed =
    obs.runP95Ms.length >= MIN_STABLE_RUNS &&
    runStabilityRatio <= MAX_STABLE_P95_RATIO;

  const reasons: string[] = [];
  if (lostArrivalsCount !== 0) reasons.push("lost_arrivals");
  if (lostWritesCount !== 0) reasons.push("lost_writes");
  if (obs.runP95Ms.length < MIN_STABLE_RUNS) reasons.push("insufficient_runs");
  if (runStabilityRatio > MAX_STABLE_P95_RATIO) {
    reasons.push("unstable_p95_ratio");
  }
  if (obs.timedOut !== 0) reasons.push("timeouts_observed");
  if (obs.errored !== 0) reasons.push("errors_observed");

  const ok =
    lostArrivalsCount === 0 &&
    lostWritesCount === 0 &&
    stabilityPassed &&
    obs.timedOut === 0 &&
    obs.errored === 0;

  return {
    schema: P80_CONTENTION_SCHEMA,
    ok,
    accountedArrivals,
    lostArrivalsCount,
    lostWritesCount,
    runStabilityRatio,
    stabilityPassed,
    reasons,
  };
}
