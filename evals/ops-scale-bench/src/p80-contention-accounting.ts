/**
 * Contention accounting for offered load, admission outcomes, writer
 * retention and run-to-run p95 stability (`cortex/p80-contention@1`).
 *
 * Pure and deterministic: every denominator is derived directly from the
 * observed counts without reading clocks, environment or I/O.
 */

export const P80_CONTENTION_SCHEMA = "cortex/p80-contention@1" as const;

export const CONTENTION_TIMING_BUCKETS = [
  "statement",
  "lockWait",
  "wal",
  "build",
  "search",
  "queue",
] as const;

export interface ContentionTimingObservation {
  statementMs: number;
  lockWaitMs: number;
  walMs: number;
  buildMs: number;
  searchMs: number;
  queueMs: number;
}

export function emptyContentionTimings(): ContentionTimingObservation {
  return { statementMs: 0, lockWaitMs: 0, walMs: 0, buildMs: 0, searchMs: 0, queueMs: 0 };
}

export function normalizeContentionTimings(
  input: Partial<ContentionTimingObservation>,
): { timings: ContentionTimingObservation; invalidBuckets: string[] } {
  const timings = emptyContentionTimings();
  const invalidBuckets: string[] = [];
  for (const bucket of CONTENTION_TIMING_BUCKETS) {
    const key = `${bucket}Ms` as keyof ContentionTimingObservation;
    const raw = input[key];
    if (raw === undefined) continue;
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
      timings[key] = Number(raw.toFixed(3));
    } else {
      invalidBuckets.push(bucket);
    }
  }
  return { timings, invalidBuckets };
}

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
  timings?: Partial<ContentionTimingObservation>;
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
  timings?: ContentionTimingObservation;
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

  let timings: ContentionTimingObservation | undefined;
  if (obs.timings !== undefined) {
    const normalized = normalizeContentionTimings(obs.timings);
    timings = normalized.timings;
    if (normalized.invalidBuckets.length > 0) reasons.push("invalid_timings");
  }

  const ok =
    lostArrivalsCount === 0 &&
    lostWritesCount === 0 &&
    stabilityPassed &&
    obs.timedOut === 0 &&
    obs.errored === 0 &&
    !reasons.includes("invalid_timings");

  return {
    schema: P80_CONTENTION_SCHEMA,
    ok,
    accountedArrivals,
    lostArrivalsCount,
    lostWritesCount,
    runStabilityRatio,
    stabilityPassed,
    reasons,
    ...(timings !== undefined ? { timings } : {}),
  };
}
