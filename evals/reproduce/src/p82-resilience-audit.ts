/**
 * P82 scale resilience audit.
 * Pure in-memory reconciliation of five-run latency stability, cold-start
 * honesty, read-cost change, stale reads under churn, restore parity,
 * omitted failures and unreported maintenance.
 */

export const P82_RESILIENCE_AUDIT_SCHEMA = "cortex/p82-resilience-audit@1" as const;

export interface ResilienceBundleInput {
  runP95Ms: readonly number[];
  coldStartHonest: boolean;
  readTotalChangesDelta: number;
  staleHitsUnderChurn: number;
  restoreParityRate: number;
  omittedFailuresCount: number;
  unreportedMaintenanceDetected: boolean;
}

export interface ResilienceBundleAudit {
  schema: typeof P82_RESILIENCE_AUDIT_SCHEMA;
  valid: boolean;
  stabilityRatio: number;
  stabilityPassed: boolean;
  reasons: string[];
}

export function auditScaleResilienceBundle(input: ResilienceBundleInput): ResilienceBundleAudit {
  const min = input.runP95Ms.length >= 2 ? Math.min(...input.runP95Ms) : 0;
  const max = input.runP95Ms.length >= 2 ? Math.max(...input.runP95Ms) : 0;
  const stabilityRatio =
    input.runP95Ms.length >= 2 && min > 0 ? max / min : Number.POSITIVE_INFINITY;
  const stabilityPassed = input.runP95Ms.length >= 5 && stabilityRatio <= 1.25;

  const reasons: string[] = [];
  if (!stabilityPassed) {
    reasons.push(
      `p95 stability failed: ${input.runP95Ms.length} runs, ratio ${String(stabilityRatio)}`,
    );
  }
  if (!input.coldStartHonest) {
    reasons.push("cold start measurement is not honest");
  }
  if (input.readTotalChangesDelta > 0) {
    reasons.push(`read totalChanges delta must be zero, got ${String(input.readTotalChangesDelta)}`);
  }
  if (input.staleHitsUnderChurn > 0) {
    reasons.push(`stale hits under churn must be zero, got ${String(input.staleHitsUnderChurn)}`);
  }
  if (input.restoreParityRate < 1) {
    reasons.push(`restore parity rate must be 1, got ${String(input.restoreParityRate)}`);
  }
  if (input.omittedFailuresCount > 0) {
    reasons.push(`omitted failures must be zero, got ${String(input.omittedFailuresCount)}`);
  }
  if (input.unreportedMaintenanceDetected) {
    reasons.push("unreported maintenance detected");
  }

  return {
    schema: P82_RESILIENCE_AUDIT_SCHEMA,
    valid: reasons.length === 0,
    stabilityRatio,
    stabilityPassed,
    reasons,
  };
}
