/**
 * Engine-level graph-on / graph-off ablation contract.
 *
 * Rows are only admissible engine evidence when the real graph engine drove the
 * arm (`engineBacked === true`) and no simulator fallback replaced it
 * (`simulatorBypassed === false`). Any bridge traversed by the engine must also
 * be visible in the final support list, otherwise the graph contribution is not
 * traceable to the returned evidence.
 */

export const P78_ENGINE_ABLATION_SCHEMA = "cortex/p78-engine-ablation@1" as const;

export type EngineGraphAblationArm =
  | "text_only_hybrid"
  | "current_graph"
  | "shuffled_predicates"
  | "removed_bridge"
  | "pact_graph";

export const ENGINE_GRAPH_ABLATION_ARMS: readonly EngineGraphAblationArm[] = [
  "text_only_hybrid",
  "current_graph",
  "shuffled_predicates",
  "removed_bridge",
  "pact_graph",
];

export interface EngineGraphTrace {
  engineBacked: boolean;
  simulatorBypassed: boolean;
  traversedBridgeIds: readonly string[];
  finalSupportIds: readonly string[];
}

export interface EngineGraphAblationRow {
  queryId: string;
  arm: EngineGraphAblationArm;
  budgetTokens: 512 | 1024 | 4096;
  isSingleHop: boolean;
  allSupportAt5: boolean;
  tokensUsed: number;
  trace: EngineGraphTrace;
}

export interface EngineGraphArmSummary {
  arm: EngineGraphAblationArm;
  count: number;
  allSupportAt5: number;
  singleHopRecallAt5: number;
  avgTokensUsed: number;
  authenticEngineRows: number;
  bridgeVisibleRate: number;
}

export interface EngineGraphAblationReport {
  schema: typeof P78_ENGINE_ABLATION_SCHEMA;
  authentic: boolean;
  rejectedSimulatorCount: number;
  summaries: Record<string, EngineGraphArmSummary>;
  gain1024PpVsText: number;
  shuffledDropPp: number;
  removedBridgeDropPp: number;
  singleHopLossPp: number;
  issues: string[];
}

export function verifyEngineGraphArmAuthentic(
  trace: EngineGraphTrace,
): { authentic: boolean; bridgeInFinalSupport: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (trace.engineBacked !== true) {
    reasons.push("simulator_not_engine_evidence");
  }
  if (trace.simulatorBypassed !== false) {
    reasons.push("bypassed_branch");
  }
  const authentic = trace.engineBacked === true && trace.simulatorBypassed === false;
  const bridgeInFinalSupport =
    trace.traversedBridgeIds.length === 0 ||
    trace.traversedBridgeIds.some((id) => trace.finalSupportIds.includes(id));
  if (!bridgeInFinalSupport) {
    reasons.push("bridge_missing_from_final_support");
  }
  return { authentic, bridgeInFinalSupport, reasons };
}

function round6(value: number): number {
  const rounded = Number(value.toFixed(6));
  return rounded === 0 ? 0 : rounded;
}

function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let total = 0;
  for (const value of values) total += value;
  return total / values.length;
}

function summarizeArm(
  arm: EngineGraphAblationArm,
  rows: readonly EngineGraphAblationRow[],
): EngineGraphArmSummary {
  const singleHop = rows.filter((row) => row.isSingleHop);
  let authenticEngineRows = 0;
  let bridgeVisible = 0;
  for (const row of rows) {
    const verification = verifyEngineGraphArmAuthentic(row.trace);
    if (verification.authentic) authenticEngineRows += 1;
    if (verification.bridgeInFinalSupport) bridgeVisible += 1;
  }
  return {
    arm,
    count: rows.length,
    allSupportAt5: round6(mean(rows.map((row) => (row.allSupportAt5 ? 1 : 0)))),
    singleHopRecallAt5: round6(mean(singleHop.map((row) => (row.allSupportAt5 ? 1 : 0)))),
    avgTokensUsed: round6(mean(rows.map((row) => row.tokensUsed))),
    authenticEngineRows,
    bridgeVisibleRate: round6(rows.length === 0 ? 0 : bridgeVisible / rows.length),
  };
}

function armRateAtBudget(
  rows: readonly EngineGraphAblationRow[],
  arm: EngineGraphAblationArm,
  budgetTokens: 512 | 1024 | 4096,
  singleHopOnly = false,
): number {
  const matching = rows.filter(
    (row) =>
      row.arm === arm &&
      row.budgetTokens === budgetTokens &&
      (!singleHopOnly || row.isSingleHop),
  );
  return mean(matching.map((row) => (row.allSupportAt5 ? 1 : 0)));
}

export function summarizeEngineGraphAblation(
  rows: readonly EngineGraphAblationRow[],
): EngineGraphAblationReport {
  const issues: string[] = [];
  let rejectedSimulatorCount = 0;

  for (const row of rows) {
    const verification = verifyEngineGraphArmAuthentic(row.trace);
    if (!verification.authentic) {
      rejectedSimulatorCount += 1;
    }
    if (verification.reasons.length > 0) {
      issues.push(
        `${row.queryId}:${row.arm}:${verification.reasons.join(",")}`,
      );
    }
  }

  const summaries: Record<string, EngineGraphArmSummary> = {};
  for (const arm of ENGINE_GRAPH_ABLATION_ARMS) {
    summaries[arm] = summarizeArm(
      arm,
      rows.filter((row) => row.arm === arm),
    );
  }

  const pactRate = armRateAtBudget(rows, "pact_graph", 1024);
  const currentRate = armRateAtBudget(rows, "current_graph", 1024);
  const bestGraphRate = Math.max(pactRate, currentRate);
  const textRate = armRateAtBudget(rows, "text_only_hybrid", 1024);
  const shuffledRate = armRateAtBudget(rows, "shuffled_predicates", 1024);
  const removedBridgeRate = armRateAtBudget(rows, "removed_bridge", 1024);
  const textSingleHopRate = armRateAtBudget(rows, "text_only_hybrid", 1024, true);
  const pactSingleHopRate = armRateAtBudget(rows, "pact_graph", 1024, true);
  const currentSingleHopRate = armRateAtBudget(rows, "current_graph", 1024, true);
  const bestGraphSingleHopRate = Math.max(pactSingleHopRate, currentSingleHopRate);

  const authentic = rejectedSimulatorCount === 0 && rows.length > 0;
  if (rows.length === 0) {
    issues.push("no_ablation_rows");
  }

  return {
    schema: P78_ENGINE_ABLATION_SCHEMA,
    authentic,
    rejectedSimulatorCount,
    summaries,
    gain1024PpVsText: round6((bestGraphRate - textRate) * 100),
    shuffledDropPp: round6((bestGraphRate - shuffledRate) * 100),
    removedBridgeDropPp: round6((bestGraphRate - removedBridgeRate) * 100),
    singleHopLossPp: round6((textSingleHopRate - bestGraphSingleHopRate) * 100),
    issues,
  };
}
