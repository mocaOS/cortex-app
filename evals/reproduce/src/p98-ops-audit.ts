/**
 * P98 operations service-trace verifier.
 * Recomputes per-size run independence, latency stability, churn, durability,
 * restore parity and cost-claim admissibility from raw trace records.
 */

export const P98_OPS_AUDIT_SCHEMA = "cortex/p98-ops-audit@1" as const;

export type OpsServiceSize = "10k" | "60k";

export interface OpsServiceRun {
  runId: string;
  size: OpsServiceSize;
  distinctQueries: number;
  warmP95Ms: number;
  cleanP95Ms: number;
  churnP95Ms: number;
  lostWrites: number;
  restoreParity: boolean;
  timedOutMissing: number;
  costKnown: boolean;
  costUsd: number | null;
}

export interface OpsServiceAudit {
  ok: boolean;
  errors: string[];
}

const SIZES: readonly OpsServiceSize[] = ["10k", "60k"];
const MIN_RUNS_PER_SIZE = 5;
const MIN_DISTINCT_QUERIES = 100;
const MAX_P95_STABILITY_RATIO = 1.25;
const MAX_WARM_P95_MS = 500;
const MAX_CHURN_RATIO = 1.25;

function isNonNegativeFinite(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

function isPositiveFinite(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

export function verifyOpsServiceTraces(runs: readonly OpsServiceRun[]): OpsServiceAudit {
  const errors: string[] = [];
  if (!Array.isArray(runs)) return { ok: false, errors: ["runs must be an array"] };

  const bySize = new Map<OpsServiceSize, OpsServiceRun[]>();
  for (const size of SIZES) bySize.set(size, []);
  const seenRunIds = new Set<string>();

  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index];
    if (
      run === undefined ||
      run === null ||
      typeof run !== "object" ||
      Array.isArray(run)
    ) {
      errors.push(`run[${index}]: missing run record`);
      continue;
    }
    const runId = typeof run.runId === "string" ? run.runId.trim() : "";
    const label = runId.length > 0 ? runId : `run[${index}]`;

    if (runId.length === 0) errors.push(`${label}: missing runId`);
    else if (seenRunIds.has(runId)) errors.push(`${label}: duplicate runId, runs are not independent`);
    else seenRunIds.add(runId);

    const bucket = bySize.get(run.size);
    if (bucket === undefined) errors.push(`${label}: unsupported size ${String(run.size)}`);
    else bucket.push(run);

    if (
      !Number.isInteger(run.distinctQueries) ||
      run.distinctQueries < MIN_DISTINCT_QUERIES
    ) {
      errors.push(`${label}: distinctQueries must be an integer >= ${MIN_DISTINCT_QUERIES}`);
    }
    if (!isPositiveFinite(run.warmP95Ms)) {
      errors.push(`${label}: warmP95Ms must be a positive finite number (> 0)`);
    } else if (run.warmP95Ms > MAX_WARM_P95_MS) {
      errors.push(`${label}: warmP95Ms ${String(run.warmP95Ms)} exceeds ${MAX_WARM_P95_MS}ms`);
    }
    if (!isNonNegativeFinite(run.cleanP95Ms)) {
      errors.push(`${label}: cleanP95Ms must be a non-negative finite number`);
    }
    if (!isNonNegativeFinite(run.churnP95Ms)) {
      errors.push(`${label}: churnP95Ms must be a non-negative finite number`);
    } else if (
      isNonNegativeFinite(run.cleanP95Ms) &&
      run.churnP95Ms > MAX_CHURN_RATIO * run.cleanP95Ms
    ) {
      errors.push(
        `${label}: churnP95Ms ${String(run.churnP95Ms)} exceeds ${MAX_CHURN_RATIO}x cleanP95Ms ${String(run.cleanP95Ms)}`,
      );
    }
    if (run.lostWrites !== 0) {
      errors.push(`${label}: lostWrites must be 0, got ${String(run.lostWrites)}`);
    }
    if (run.restoreParity !== true) {
      errors.push(`${label}: restoreParity must be true (100% restore parity)`);
    }
    if (!Number.isInteger(run.timedOutMissing) || run.timedOutMissing < 0) {
      errors.push(`${label}: timedOutMissing must be a non-negative integer`);
    } else if (run.timedOutMissing > 0) {
      errors.push(`${label}: cost claim blocked: ${run.timedOutMissing} timed-out failure(s) dropped`);
    }
    if (run.costKnown !== true) errors.push(`${label}: cost claim blocked: costKnown must be true`);
    if (run.costUsd === null) errors.push(`${label}: cost claim blocked: costUsd is null (unknown price)`);
    else if (
      typeof run.costUsd !== "number" ||
      !Number.isFinite(run.costUsd) ||
      run.costUsd < 0
    ) {
      errors.push(`${label}: invalid costUsd ${String(run.costUsd)}`);
    }
  }

  for (const size of SIZES) {
    const group = bySize.get(size) ?? [];

    const distinctRunIds = new Set<string>();
    for (const run of group) {
      if (typeof run.runId === "string" && run.runId.trim().length > 0) {
        distinctRunIds.add(run.runId.trim());
      }
    }
    if (distinctRunIds.size < MIN_RUNS_PER_SIZE) {
      errors.push(
        `size ${size}: requires >= ${MIN_RUNS_PER_SIZE} distinct independent runs, got ${distinctRunIds.size}`,
      );
    }

    let minWarm = Number.POSITIVE_INFINITY;
    let maxWarm = Number.NEGATIVE_INFINITY;
    let finiteWarmCount = 0;
    for (const run of group) {
      if (!Number.isFinite(run.warmP95Ms)) continue;
      finiteWarmCount += 1;
      minWarm = Math.min(minWarm, run.warmP95Ms);
      maxWarm = Math.max(maxWarm, run.warmP95Ms);
    }
    if (
      finiteWarmCount > 0 &&
      (minWarm <= 0 || maxWarm > MAX_P95_STABILITY_RATIO * minWarm)
    ) {
      const ratio = minWarm <= 0 ? Number.POSITIVE_INFINITY : maxWarm / minWarm;
      errors.push(
        `size ${size}: warm p95 max/min ratio ${String(ratio)} exceeds ${MAX_P95_STABILITY_RATIO} (minimum must be > 0)`,
      );
    }
  }

  return { ok: errors.length === 0, errors };
}
