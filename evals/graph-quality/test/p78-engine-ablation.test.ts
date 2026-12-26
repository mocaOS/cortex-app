import { describe, expect, test } from "bun:test";

import {
  P78_ENGINE_ABLATION_SCHEMA,
  summarizeEngineGraphAblation,
  verifyEngineGraphArmAuthentic,
  type EngineGraphAblationRow,
  type EngineGraphTrace,
} from "../src/p78-engine-ablation.ts";

function authenticTrace(
  overrides: Partial<EngineGraphTrace> = {},
): EngineGraphTrace {
  return {
    engineBacked: true,
    simulatorBypassed: false,
    traversedBridgeIds: [],
    finalSupportIds: ["d1"],
    ...overrides,
  };
}

function row(
  arm: EngineGraphAblationRow["arm"],
  allSupportAt5: boolean,
  overrides: Partial<EngineGraphAblationRow> = {},
): EngineGraphAblationRow {
  return {
    queryId: `${arm}-${allSupportAt5 ? "hit" : "miss"}`,
    arm,
    budgetTokens: 1024,
    isSingleHop: false,
    allSupportAt5,
    tokensUsed: 1024,
    trace: authenticTrace(),
    ...overrides,
  };
}

describe("verifyEngineGraphArmAuthentic", () => {
  test("accepts engine-backed non-bypassed trace with no bridge", () => {
    const result = verifyEngineGraphArmAuthentic(authenticTrace());
    expect(result.authentic).toBe(true);
    expect(result.bridgeInFinalSupport).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  test("accepts when a traversed bridge appears in final support", () => {
    const result = verifyEngineGraphArmAuthentic(
      authenticTrace({
        traversedBridgeIds: ["bridge-1"],
        finalSupportIds: ["doc-a", "bridge-1"],
      }),
    );
    expect(result.authentic).toBe(true);
    expect(result.bridgeInFinalSupport).toBe(true);
    expect(result.reasons).toEqual([]);
  });

  test("rejects simulator-only evidence", () => {
    const result = verifyEngineGraphArmAuthentic(
      authenticTrace({ engineBacked: false }),
    );
    expect(result.authentic).toBe(false);
    expect(result.reasons).toContain("simulator_not_engine_evidence");
  });

  test("rejects bypassed branch and missing bridge support", () => {
    const result = verifyEngineGraphArmAuthentic(
      authenticTrace({
        simulatorBypassed: true,
        traversedBridgeIds: ["bridge-1"],
        finalSupportIds: ["doc-a"],
      }),
    );
    expect(result.authentic).toBe(false);
    expect(result.bridgeInFinalSupport).toBe(false);
    expect(result.reasons).toContain("bypassed_branch");
    expect(result.reasons).toContain("bridge_missing_from_final_support");
  });

  test("missing bridge support is reported without failing engine authenticity", () => {
    const result = verifyEngineGraphArmAuthentic(
      authenticTrace({
        traversedBridgeIds: ["bridge-1"],
        finalSupportIds: ["doc-a"],
      }),
    );
    expect(result.authentic).toBe(true);
    expect(result.bridgeInFinalSupport).toBe(false);
    expect(result.reasons).toEqual(["bridge_missing_from_final_support"]);
  });
});

describe("summarizeEngineGraphAblation", () => {
  test("builds per-arm summaries and paired deltas at 1024 tokens", () => {
    const rows: EngineGraphAblationRow[] = [
      row("text_only_hybrid", false),
      row("current_graph", true),
      row("pact_graph", true),
      row("pact_graph", true, { queryId: "pact-q2" }),
      row("shuffled_predicates", false),
      row("removed_bridge", false),
    ];
    const report = summarizeEngineGraphAblation(rows);
    expect(report.schema).toBe(P78_ENGINE_ABLATION_SCHEMA);
    expect(report.authentic).toBe(true);
    expect(report.rejectedSimulatorCount).toBe(0);

    expect(report.summaries.pact_graph).toMatchObject({
      arm: "pact_graph",
      count: 2,
      allSupportAt5: 1,
      avgTokensUsed: 1024,
      authenticEngineRows: 2,
      bridgeVisibleRate: 1,
    });
    expect(report.summaries.text_only_hybrid!.allSupportAt5).toBe(0);
    expect(report.summaries.current_graph!.allSupportAt5).toBe(1);
    expect(report.summaries.shuffled_predicates!.allSupportAt5).toBe(0);
    expect(report.summaries.removed_bridge!.allSupportAt5).toBe(0);

    expect(report.gain1024PpVsText).toBe(100);
    expect(report.shuffledDropPp).toBe(100);
    expect(report.removedBridgeDropPp).toBe(100);
  });

  test("uses only 1024-token rows for headline deltas", () => {
    const rows: EngineGraphAblationRow[] = [
      row("text_only_hybrid", true, { budgetTokens: 512 }),
      row("pact_graph", false, { budgetTokens: 512 }),
      row("text_only_hybrid", false, { budgetTokens: 1024 }),
      row("pact_graph", true, { budgetTokens: 1024 }),
      row("shuffled_predicates", false, { budgetTokens: 1024 }),
      row("removed_bridge", false, { budgetTokens: 1024 }),
    ];
    const report = summarizeEngineGraphAblation(rows);
    expect(report.gain1024PpVsText).toBe(100);
    expect(report.shuffledDropPp).toBe(100);
    expect(report.removedBridgeDropPp).toBe(100);
  });

  test("computes single-hop recall and loss against text baseline", () => {
    const rows: EngineGraphAblationRow[] = [
      row("text_only_hybrid", true, { isSingleHop: true }),
      row("pact_graph", true, { isSingleHop: true }),
      row("pact_graph", false, { isSingleHop: true, queryId: "pact-sh-miss" }),
      row("current_graph", true, { isSingleHop: true }),
    ];
    const report = summarizeEngineGraphAblation(rows);
    expect(report.summaries.pact_graph!.singleHopRecallAt5).toBe(0.5);
    expect(report.summaries.current_graph!.singleHopRecallAt5).toBe(1);
    expect(report.singleHopLossPp).toBe(0);
  });

  test("counts simulator rows and issues, marking report unauthentic", () => {
    const rows: EngineGraphAblationRow[] = [
      row("pact_graph", true),
      row("pact_graph", true, {
        queryId: "sim-q",
        trace: authenticTrace({ engineBacked: false }),
      }),
      row("pact_graph", true, {
        queryId: "bypass-q",
        trace: authenticTrace({ simulatorBypassed: true }),
      }),
      row("pact_graph", true, {
        queryId: "bridge-q",
        trace: authenticTrace({
          traversedBridgeIds: ["b1"],
          finalSupportIds: ["d1"],
        }),
      }),
    ];
    const report = summarizeEngineGraphAblation(rows);
    expect(report.authentic).toBe(false);
    expect(report.rejectedSimulatorCount).toBe(2);
    expect(report.summaries.pact_graph!.authenticEngineRows).toBe(2);
    expect(report.summaries.pact_graph!.bridgeVisibleRate).toBe(0.75);
    expect(report.issues.some((issue) => issue.includes("simulator_not_engine_evidence"))).toBe(true);
    expect(report.issues.some((issue) => issue.includes("bypassed_branch"))).toBe(true);
    expect(report.issues.some((issue) => issue.includes("bridge_missing_from_final_support"))).toBe(true);
  });

  test("empty input is unauthentic", () => {
    const report = summarizeEngineGraphAblation([]);
    expect(report.authentic).toBe(false);
    expect(report.rejectedSimulatorCount).toBe(0);
    expect(report.gain1024PpVsText).toBe(0);
    expect(report.shuffledDropPp).toBe(0);
    expect(report.removedBridgeDropPp).toBe(0);
    expect(report.singleHopLossPp).toBe(0);
  });
});
