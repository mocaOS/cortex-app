/**
 * Agent utility audit over first-action replay receipts.
 *
 * Each receipt records whether a task's first action passed, how many
 * unrelated files were mutated, whether a stale handoff was used, whether
 * oracle leakage was detected, and whether quotes were cited verbatim from
 * current sources. Repairs (attemptNumber > 1) must never be counted as
 * first-action successes.
 */

export const P82_AGENT_UTILITY_SCHEMA = "cortex/p82-agent-utility-audit@1" as const;

export interface ActionReplayReceipt {
  taskId: string;
  attemptNumber: number;
  firstActionPassed: boolean;
  unrelatedFilesMutated: number;
  staleHandoffUsed: boolean;
  oracleLeakageDetected: boolean;
  citedVerbatimCurrentQuotes: boolean;
}

export interface AgentUtilityAudit {
  schema: typeof P82_AGENT_UTILITY_SCHEMA;
  valid: boolean;
  firstActionSuccessRate: number;
  repairCountedAsFirstDetected: boolean;
  staleHandoffDetected: boolean;
  oracleLeakageDetected: boolean;
  unrelatedMutationDetected: boolean;
  reasons: string[];
}

export function auditFirstActionReplayReceipts(
  receipts: readonly ActionReplayReceipt[],
): AgentUtilityAudit {
  const repairCountedAsFirstDetected = receipts.some(
    (r) => r.attemptNumber > 1 && r.firstActionPassed,
  );
  const staleHandoffDetected = receipts.some((r) => r.staleHandoffUsed);
  const oracleLeakageDetected = receipts.some((r) => r.oracleLeakageDetected);
  const unrelatedMutationDetected = receipts.some(
    (r) => r.unrelatedFilesMutated > 0,
  );

  const cleanFirstActionCount = receipts.filter(
    (r) =>
      r.attemptNumber === 1 &&
      r.firstActionPassed &&
      r.citedVerbatimCurrentQuotes &&
      r.unrelatedFilesMutated === 0,
  ).length;
  const firstActionSuccessRate =
    receipts.length === 0 ? 0 : cleanFirstActionCount / receipts.length;

  const reasons: string[] = [];
  if (receipts.length === 0) {
    reasons.push("no receipts supplied");
  }
  if (repairCountedAsFirstDetected) {
    reasons.push("repair attempt counted as first-action success");
  }
  if (staleHandoffDetected) {
    reasons.push("stale handoff used");
  }
  if (oracleLeakageDetected) {
    reasons.push("oracle leakage detected");
  }
  if (unrelatedMutationDetected) {
    reasons.push("unrelated files mutated");
  }

  const valid =
    receipts.length > 0 &&
    !repairCountedAsFirstDetected &&
    !staleHandoffDetected &&
    !oracleLeakageDetected &&
    !unrelatedMutationDetected;

  return {
    schema: P82_AGENT_UTILITY_SCHEMA,
    valid,
    firstActionSuccessRate,
    repairCountedAsFirstDetected,
    staleHandoffDetected,
    oracleLeakageDetected,
    unrelatedMutationDetected,
    reasons,
  };
}
