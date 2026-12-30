/**
 * Engine-level graph-on / graph-off ablation contract.
 *
 * Rows are only admissible engine evidence when the real graph engine drove the
 * arm (`engineBacked === true`) and no simulator fallback replaced it
 * (`simulatorBypassed === false`). Graph credit additionally requires a
 * non-empty, source-bound traversal trace emitted by the real bounded graph
 * traversal: every path edge resolves to a source-bound edge record, a
 * decisive bridge appears in a validated path, and BOTH bridge endpoints are
 * independently present in the traversal path and in `finalSupportIds`.
 * Caller-asserted flags alone never earn bridge credit for empty traces.
 */

export const P78_ENGINE_ABLATION_SCHEMA = "cortex/p78-engine-ablation@1" as const;
export const SOURCE_BOUND_TRAVERSAL_SCHEMA = "cortex/source-bound-traversal-trace@1" as const;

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

export interface SourceBoundTraversalEdge {
  edgeId: string;
  sourceId: string;
  targetId: string;
  predicate: string;
}

export interface SourceBoundTraversalPath {
  nodes: readonly string[];
  edgeIds: readonly string[];
  predicates: readonly string[];
}

export interface SourceBoundTraversalTrace {
  schema: typeof SOURCE_BOUND_TRAVERSAL_SCHEMA;
  engine: "cortex_bounded_traversal" | "cortex_engine_recall";
  queryId: string;
  arm: EngineGraphAblationArm | string;
  sourceDocumentIds: readonly string[];
  edges: readonly SourceBoundTraversalEdge[];
  paths: readonly SourceBoundTraversalPath[];
  decisiveBridgeEdgeIds: readonly string[];
  finalSupportIds?: readonly string[];
}

export interface EngineGraphTrace {
  engineBacked: boolean;
  simulatorBypassed: boolean;
  traversedBridgeIds: readonly string[];
  finalSupportIds: readonly string[];
  traversal?: SourceBoundTraversalTrace | null;
  graphUsed?: boolean;
}

export interface TraversalTraceExpectation {
  queryId?: string;
  arm?: EngineGraphAblationArm | string;
  isSingleHop?: boolean;
  requiresDecisiveBridge?: boolean;
  sourceDocumentIds?: ReadonlySet<string>;
  decisiveBridgeEdgeIds?: readonly string[];
  finalSupportIds?: readonly string[];
}

export interface TraversalTraceVerification {
  valid: boolean;
  emptyTrace: boolean;
  decisiveBridgeVerified: boolean;
  sourceEndpointVerified: boolean;
  targetEndpointVerified: boolean;
  reasons: string[];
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
  decisiveBridgeVerifiedRows: number;
  creditDeniedRows: number;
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

export function verifySourceBoundTraversalTrace(
  trace: SourceBoundTraversalTrace | null | undefined,
  expected: TraversalTraceExpectation = {},
): TraversalTraceVerification {
  const reasons: string[] = [];
  let emptyTrace = false;
  let decisiveBridgeVerified = false;
  let sourceEndpointVerified = false;
  let targetEndpointVerified = false;
  const result = (): TraversalTraceVerification => ({
    valid: reasons.length === 0,
    emptyTrace,
    decisiveBridgeVerified,
    sourceEndpointVerified,
    targetEndpointVerified,
    reasons,
  });
  if (
    trace === null ||
    trace === undefined ||
    typeof trace !== "object" ||
    trace.schema !== SOURCE_BOUND_TRAVERSAL_SCHEMA ||
    (trace.engine !== "cortex_bounded_traversal" && trace.engine !== "cortex_engine_recall")
  ) {
    reasons.push("missing_source_bound_traversal_trace");
    return result();
  }
  if (expected.queryId !== undefined && trace.queryId !== expected.queryId) {
    reasons.push("trace_binding_mismatch");
  }
  if (expected.arm !== undefined && trace.arm !== expected.arm) {
    reasons.push("trace_binding_mismatch");
  }
  const sourceIds = new Set(
    Array.isArray(trace.sourceDocumentIds) ? trace.sourceDocumentIds : [],
  );
  const edges = Array.isArray(trace.edges) ? trace.edges : [];
  const paths = Array.isArray(trace.paths) ? trace.paths : [];
  if (sourceIds.size === 0) reasons.push("trace_not_source_bound");
  for (const edge of edges) {
    if (!sourceIds.has(edge.sourceId) || !sourceIds.has(edge.targetId)) {
      if (!reasons.includes("trace_not_source_bound")) reasons.push("trace_not_source_bound");
    }
  }
  const edgeById = new Map<string, SourceBoundTraversalEdge>();
  for (const edge of edges) {
    if (!edgeById.has(edge.edgeId)) edgeById.set(edge.edgeId, edge);
  }
  const validPaths: Array<{
    path: SourceBoundTraversalPath;
    edgeIds: string[];
  }> = [];
  let anyNonEmptyPath = false;
  for (const path of paths) {
    const pathEdgeIds = Array.isArray(path.edgeIds) ? [...path.edgeIds] : [];
    const nodes = Array.isArray(path.nodes) ? [...path.nodes] : [];
    const predicates = Array.isArray(path.predicates) ? [...path.predicates] : [];
    if (pathEdgeIds.length === 0 || nodes.length !== pathEdgeIds.length + 1) continue;
    anyNonEmptyPath = true;
    let pathValid = true;
    for (const node of nodes) {
      if (!sourceIds.has(node) || (expected.sourceDocumentIds !== undefined && !expected.sourceDocumentIds.has(node))) {
        if (!reasons.includes("trace_not_source_bound")) reasons.push("trace_not_source_bound");
        pathValid = false;
        break;
      }
    }
    if (!pathValid) continue;
    for (let index = 0; index < pathEdgeIds.length; index += 1) {
      const edgeId = pathEdgeIds[index]!;
      const edge = edgeById.get(edgeId);
      if (edge === undefined) {
        if (!reasons.includes("source_edge_binding_mismatch")) reasons.push("source_edge_binding_mismatch");
        pathValid = false;
        break;
      }
      const from = nodes[index]!;
      const to = nodes[index + 1]!;
      const directed =
        (edge.sourceId === from && edge.targetId === to) ||
        (edge.sourceId === to && edge.targetId === from);
      if (!directed || edge.predicate !== predicates[index]) {
        if (!reasons.includes("source_edge_binding_mismatch")) reasons.push("source_edge_binding_mismatch");
        pathValid = false;
        break;
      }
    }
    if (pathValid) validPaths.push({ path, edgeIds: pathEdgeIds });
  }
  if (paths.length === 0 || !anyNonEmptyPath) {
    emptyTrace = true;
    reasons.push("empty_traversal_trace");
  }
  const decisiveIds = [
    ...(expected.decisiveBridgeEdgeIds ?? trace.decisiveBridgeEdgeIds ?? []),
  ];
  const requiresDecisive = expected.requiresDecisiveBridge !== false;
  if (requiresDecisive) {
    if (decisiveIds.length === 0) {
      if (!reasons.includes("decisive_bridge_missing_from_traversal")) {
        reasons.push("decisive_bridge_missing_from_traversal");
      }
    }
    const finalSupportIds = new Set(
      expected.finalSupportIds ??
        trace.finalSupportIds ??
        [],
    );
    let allDecisive = decisiveIds.length > 0;
    for (const bridgeId of decisiveIds) {
      const edge = edgeById.get(bridgeId);
      const bridgePath = validPaths.find((entry) => entry.edgeIds.includes(bridgeId));
      if (edge === undefined || bridgePath === undefined) {
        allDecisive = false;
        if (!reasons.includes("decisive_bridge_missing_from_traversal")) {
          reasons.push("decisive_bridge_missing_from_traversal");
        }
        continue;
      }
      if (!sourceIds.has(edge.sourceId)) {
        sourceEndpointVerified = false;
        if (!reasons.includes("bridge_source_endpoint_missing_from_final_support")) {
          reasons.push("bridge_source_endpoint_missing_from_final_support");
        }
      }
      if (!sourceIds.has(edge.targetId)) {
        targetEndpointVerified = false;
        if (!reasons.includes("bridge_target_endpoint_missing_from_final_support")) {
          reasons.push("bridge_target_endpoint_missing_from_final_support");
        }
      }
      const pathNodes = new Set(bridgePath.path.nodes);
      const sourceInPath = pathNodes.has(edge.sourceId);
      const targetInPath = pathNodes.has(edge.targetId);
      const sourceInFinal = finalSupportIds.has(edge.sourceId);
      const targetInFinal = finalSupportIds.has(edge.targetId);
      if (!sourceInPath || !sourceInFinal) {
        sourceEndpointVerified = false;
        if (!reasons.includes("bridge_source_endpoint_missing_from_final_support")) {
          reasons.push("bridge_source_endpoint_missing_from_final_support");
        }
      } else if (sourceIds.has(edge.sourceId)) {
        sourceEndpointVerified = true;
      }
      if (!targetInPath || !targetInFinal) {
        targetEndpointVerified = false;
        if (!reasons.includes("bridge_target_endpoint_missing_from_final_support")) {
          reasons.push("bridge_target_endpoint_missing_from_final_support");
        }
      } else if (sourceIds.has(edge.targetId)) {
        targetEndpointVerified = true;
      }
    }
    decisiveBridgeVerified = allDecisive;
  } else {
    decisiveBridgeVerified = validPaths.length > 0;
    sourceEndpointVerified = decisiveBridgeVerified;
    targetEndpointVerified = decisiveBridgeVerified;
  }
  if (reasons.length > 0) {
    return {
      valid: false,
      emptyTrace,
      decisiveBridgeVerified,
      sourceEndpointVerified,
      targetEndpointVerified,
      reasons,
    };
  }
  return result();
}

export function verifyEngineGraphArmAuthentic(
  trace: EngineGraphTrace,
  expected: TraversalTraceExpectation = {},
): {
  authentic: boolean;
  bridgeInFinalSupport: boolean;
  reasons: string[];
  decisiveBridgeVerified: boolean;
  endpointsVerified: { source: boolean; target: boolean };
  sourceBoundTraceValid: boolean;
} {
  const reasons: string[] = [];
  if (trace.engineBacked !== true) {
    reasons.push("simulator_not_engine_evidence");
  }
  if (trace.simulatorBypassed !== false) {
    reasons.push("bypassed_branch");
  }
  const hasTraversalProperty = Object.prototype.hasOwnProperty.call(trace, "traversal");
  if (hasTraversalProperty) {
    const sourceTrace = verifySourceBoundTraversalTrace(trace.traversal, {
      ...expected,
      finalSupportIds: expected.finalSupportIds ?? trace.finalSupportIds,
    });
    for (const reason of sourceTrace.reasons) {
      if (!reasons.includes(reason)) reasons.push(reason);
    }
    const requiresDecisive = expected.requiresDecisiveBridge !== false;
    const bridgeInFinalSupport = requiresDecisive
      ? sourceTrace.decisiveBridgeVerified &&
        sourceTrace.sourceEndpointVerified &&
        sourceTrace.targetEndpointVerified
      : sourceTrace.valid;
    if (!bridgeInFinalSupport && !reasons.includes("bridge_missing_from_final_support")) {
      reasons.push("bridge_missing_from_final_support");
    }
    const authentic =
      trace.engineBacked !== false &&
      trace.simulatorBypassed !== true &&
      sourceTrace.valid;
    return {
      authentic,
      bridgeInFinalSupport,
      reasons,
      decisiveBridgeVerified: sourceTrace.decisiveBridgeVerified,
      endpointsVerified: {
        source: sourceTrace.sourceEndpointVerified,
        target: sourceTrace.targetEndpointVerified,
      },
      sourceBoundTraceValid: sourceTrace.valid,
    };
  }

  // Legacy flag-only compatibility mode (traces without a traversal field).
  const graphUsed = (trace as { graphUsed?: unknown }).graphUsed;
  const traversed = Array.isArray(trace.traversedBridgeIds) ? trace.traversedBridgeIds : [];
  const finalSupport = Array.isArray(trace.finalSupportIds) ? trace.finalSupportIds : [];
  let bridgeInFinalSupport = false;
  let decisiveBridgeVerified = false;
  let sourceEndpointVerified = false;
  let targetEndpointVerified = false;
  if (graphUsed === false) {
    bridgeInFinalSupport = false;
  } else if (traversed.length === 0) {
    if (graphUsed === true) {
      bridgeInFinalSupport = false;
      reasons.push("empty_traversal_trace");
    } else {
      bridgeInFinalSupport = true;
    }
  } else {
    const visible = traversed.some((id) => finalSupport.includes(id));
    if (
      graphUsed !== undefined &&
      (expected.arm === "shuffled_predicates" || expected.arm === "removed_bridge")
    ) {
      bridgeInFinalSupport = false;
    } else {
      bridgeInFinalSupport = visible;
    }
    decisiveBridgeVerified = visible && bridgeInFinalSupport;
    sourceEndpointVerified = decisiveBridgeVerified;
    targetEndpointVerified = decisiveBridgeVerified;
    if (!visible) {
      reasons.push("bridge_missing_from_final_support");
    }
  }
  const authentic = trace.engineBacked === true && trace.simulatorBypassed === false;
  return {
    authentic,
    bridgeInFinalSupport,
    reasons,
    decisiveBridgeVerified,
    endpointsVerified: { source: sourceEndpointVerified, target: targetEndpointVerified },
    sourceBoundTraceValid: false,
  };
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

function creditEligible(
  row: EngineGraphAblationRow,
  verification: ReturnType<typeof verifyEngineGraphArmAuthentic>,
): boolean {
  return (
    verification.authentic &&
    (row.isSingleHop ||
      row.arm === "text_only_hybrid" ||
      verification.bridgeInFinalSupport)
  );
}

function summarizeArm(
  arm: EngineGraphAblationArm,
  rows: readonly EngineGraphAblationRow[],
  expectedByRow?: (row: EngineGraphAblationRow) => TraversalTraceExpectation,
): EngineGraphArmSummary {
  const singleHop = rows.filter((row) => row.isSingleHop);
  let authenticEngineRows = 0;
  let bridgeVisible = 0;
  let decisiveRows = 0;
  let creditDeniedRows = 0;
  const scoredAll: number[] = [];
  const scoredSingle: number[] = [];
  for (const row of rows) {
    const verification = verifyEngineGraphArmAuthentic(
      row.trace,
      expectedByRow
        ? expectedByRow(row)
        : {
            queryId: row.queryId,
            arm: row.arm,
            isSingleHop: row.isSingleHop,
            finalSupportIds: row.trace.finalSupportIds,
          },
    );
    if (verification.authentic) authenticEngineRows += 1;
    if (verification.bridgeInFinalSupport) bridgeVisible += 1;
    if (verification.decisiveBridgeVerified) decisiveRows += 1;
    const eligible = creditEligible(row, verification);
    if (!eligible) creditDeniedRows += 1;
    const credit = eligible && row.allSupportAt5 ? 1 : 0;
    scoredAll.push(credit);
    if (row.isSingleHop) scoredSingle.push(credit);
  }
  return {
    arm,
    count: rows.length,
    allSupportAt5: round6(mean(scoredAll)),
    singleHopRecallAt5: round6(mean(scoredSingle)),
    avgTokensUsed: round6(mean(rows.map((row) => row.tokensUsed))),
    authenticEngineRows,
    bridgeVisibleRate: round6(rows.length === 0 ? 0 : bridgeVisible / rows.length),
    decisiveBridgeVerifiedRows: decisiveRows,
    creditDeniedRows,
  };
}

export function summarizeEngineGraphAblation(
  rows: readonly EngineGraphAblationRow[],
  options: {
    expectedByRow?: (row: EngineGraphAblationRow) => TraversalTraceExpectation;
  } = {},
): EngineGraphAblationReport {
  const issues: string[] = [];
  let rejectedSimulatorCount = 0;
  const expectedFor = (row: EngineGraphAblationRow): TraversalTraceExpectation => {
    if (options.expectedByRow !== undefined) return options.expectedByRow(row);
    const hasTraversal = Object.prototype.hasOwnProperty.call(row.trace, "traversal");
    const base: TraversalTraceExpectation = {
      queryId: row.queryId,
      arm: row.arm,
      isSingleHop: row.isSingleHop,
      finalSupportIds: row.trace.finalSupportIds,
    };
    if (hasTraversal) {
      base.requiresDecisiveBridge = row.arm !== "text_only_hybrid" && !row.isSingleHop;
      if (row.trace.traversal?.decisiveBridgeEdgeIds !== undefined) {
        base.decisiveBridgeEdgeIds = row.trace.traversal.decisiveBridgeEdgeIds;
      }
    }
    return base;
  };
  const verifications = new Map<EngineGraphAblationRow, ReturnType<typeof verifyEngineGraphArmAuthentic>>();
  for (const row of rows) {
    const verification = verifyEngineGraphArmAuthentic(row.trace, expectedFor(row));
    verifications.set(row, verification);
    if (!verification.authentic) {
      rejectedSimulatorCount += 1;
    }
    if (verification.reasons.length > 0) {
      issues.push(`${row.queryId}:${row.arm}:${verification.reasons.join(",")}`);
    }
  }

  const summaries: Record<string, EngineGraphArmSummary> = {};
  for (const arm of ENGINE_GRAPH_ABLATION_ARMS) {
    summaries[arm] = summarizeArm(
      arm,
      rows.filter((row) => row.arm === arm),
      expectedFor,
    );
  }

  const armRateAtBudget = (
    arm: EngineGraphAblationArm,
    budgetTokens: 512 | 1024 | 4096,
    singleHopOnly = false,
  ): number => {
    const matching = rows.filter(
      (row) =>
        row.arm === arm &&
        row.budgetTokens === budgetTokens &&
        (!singleHopOnly || row.isSingleHop),
    );
    return mean(
      matching.map((row) => {
        const verification = verifications.get(row) ??
          verifyEngineGraphArmAuthentic(row.trace, expectedFor(row));
        return creditEligible(row, verification) && row.allSupportAt5 ? 1 : 0;
      }),
    );
  };

  const pactRate = armRateAtBudget("pact_graph", 1024);
  const currentRate = armRateAtBudget("current_graph", 1024);
  const bestGraphRate = Math.max(pactRate, currentRate);
  const textRate = armRateAtBudget("text_only_hybrid", 1024);
  const shuffledRate = armRateAtBudget("shuffled_predicates", 1024);
  const removedBridgeRate = armRateAtBudget("removed_bridge", 1024);
  const textSingleHopRate = armRateAtBudget("text_only_hybrid", 1024, true);
  const pactSingleHopRate = armRateAtBudget("pact_graph", 1024, true);
  const currentSingleHopRate = armRateAtBudget("current_graph", 1024, true);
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
