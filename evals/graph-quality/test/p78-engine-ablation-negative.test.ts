/**
 * Independent negative/failure controls for engine graph ablation evidence.
 *
 * Imports only the frozen contract from ../src/p78-engine-ablation.ts.
 * Proves that simulator-backed (engineBacked: false) and bypassed
 * (simulatorBypassed: true) traces are rejected as engine evidence by both
 * verifyEngineGraphArmAuthentic and summarizeEngineGraphAblation.
 */

import { describe, expect, test } from "bun:test";

import {
  P78_ENGINE_ABLATION_SCHEMA,
  summarizeEngineGraphAblation,
  verifyEngineGraphArmAuthentic,
  type EngineGraphAblationArm,
  type EngineGraphAblationReport,
  type EngineGraphAblationRow,
  type EngineGraphTrace,
} from "../src/p78-engine-ablation.ts";

const ARMS: readonly EngineGraphAblationArm[] = [
  "text_only_hybrid",
  "current_graph",
  "shuffled_predicates",
  "removed_bridge",
  "pact_graph",
];

function makeTrace(input: {
  engineBacked: boolean;
  simulatorBypassed: boolean;
  bridgeVisible?: boolean;
}): EngineGraphTrace {
  const bridgeVisible = input.bridgeVisible ?? true;
  return {
    engineBacked: input.engineBacked,
    simulatorBypassed: input.simulatorBypassed,
    traversedBridgeIds: ["bridge:alpha"],
    finalSupportIds: bridgeVisible
      ? ["passage:alpha", "bridge:alpha", "passage:beta"]
      : ["passage:alpha", "passage:beta"],
  };
}

function makeRow(input: {
  queryId: string;
  arm: EngineGraphAblationArm;
  engineBacked: boolean;
  simulatorBypassed: boolean;
  bridgeVisible?: boolean;
}): EngineGraphAblationRow {
  return {
    queryId: input.queryId,
    arm: input.arm,
    budgetTokens: 1024,
    isSingleHop: false,
    allSupportAt5: true,
    tokensUsed: 256,
    trace: makeTrace(input),
  };
}

function makeRows(input: {
  queryPrefix: string;
  engineBacked: boolean;
  simulatorBypassed: boolean;
}): EngineGraphAblationRow[] {
  return ARMS.map((arm) =>
    makeRow({
      queryId: `${input.queryPrefix}:${arm}`,
      arm,
      engineBacked: input.engineBacked,
      simulatorBypassed: input.simulatorBypassed,
    }),
  );
}

describe("p78 engine-ablation independent negative controls", () => {
  test("verifyEngineGraphArmAuthentic rejects simulator (engineBacked: false) trace", () => {
    const trace = makeTrace({
      engineBacked: false,
      simulatorBypassed: false,
      bridgeVisible: true,
    });
    const result = verifyEngineGraphArmAuthentic(trace);

    expect(result.authentic).toBe(false);
    expect(typeof result.bridgeInFinalSupport).toBe("boolean");
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  test("verifyEngineGraphArmAuthentic rejects bypassed (simulatorBypassed: true) trace", () => {
    const trace = makeTrace({
      engineBacked: true,
      simulatorBypassed: true,
      bridgeVisible: true,
    });
    const result = verifyEngineGraphArmAuthentic(trace);

    expect(result.authentic).toBe(false);
    expect(typeof result.bridgeInFinalSupport).toBe("boolean");
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  test("verifyEngineGraphArmAuthentic rejects trace that is both simulator and bypassed", () => {
    const trace = makeTrace({
      engineBacked: false,
      simulatorBypassed: true,
      bridgeVisible: true,
    });
    const result = verifyEngineGraphArmAuthentic(trace);

    expect(result.authentic).toBe(false);
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  test("summarizeEngineGraphAblation rejects a simulator-only row set", () => {
    const rows = makeRows({
      queryPrefix: "simulator",
      engineBacked: false,
      simulatorBypassed: false,
    });
    const report: EngineGraphAblationReport =
      summarizeEngineGraphAblation(rows);

    expect(report.schema).toBe(P78_ENGINE_ABLATION_SCHEMA);
    expect(report.authentic).toBe(false);
    expect(report.rejectedSimulatorCount).toBeGreaterThanOrEqual(1);
    expect(report.issues.length).toBeGreaterThan(0);
    for (const summary of Object.values(report.summaries)) {
      expect(summary.authenticEngineRows).toBe(0);
    }
  });

  test("summarizeEngineGraphAblation rejects a bypassed-only row set", () => {
    const rows = makeRows({
      queryPrefix: "bypassed",
      engineBacked: true,
      simulatorBypassed: true,
    });
    const report: EngineGraphAblationReport =
      summarizeEngineGraphAblation(rows);

    expect(report.schema).toBe(P78_ENGINE_ABLATION_SCHEMA);
    expect(report.authentic).toBe(false);
    expect(report.rejectedSimulatorCount).toBeGreaterThanOrEqual(1);
    expect(report.issues.length).toBeGreaterThan(0);
    for (const summary of Object.values(report.summaries)) {
      expect(summary.authenticEngineRows).toBe(0);
    }
  });

  test("summarizeEngineGraphAblation rejects mixed authentic rows with simulator and bypassed rows", () => {
    const authenticRows = makeRows({
      queryPrefix: "authentic",
      engineBacked: true,
      simulatorBypassed: false,
    });
    const simulatorRow = makeRow({
      queryId: "bad:simulator:current_graph",
      arm: "current_graph",
      engineBacked: false,
      simulatorBypassed: false,
    });
    const bypassedRow = makeRow({
      queryId: "bad:bypassed:removed_bridge",
      arm: "removed_bridge",
      engineBacked: true,
      simulatorBypassed: true,
    });
    const report: EngineGraphAblationReport = summarizeEngineGraphAblation([
      ...authenticRows,
      simulatorRow,
      bypassedRow,
    ]);

    expect(report.schema).toBe(P78_ENGINE_ABLATION_SCHEMA);
    expect(report.authentic).toBe(false);
    expect(report.rejectedSimulatorCount).toBeGreaterThanOrEqual(2);
    expect(report.issues.length).toBeGreaterThan(0);
    for (const summary of Object.values(report.summaries)) {
      expect(summary.authenticEngineRows).toBeLessThanOrEqual(summary.count);
    }
  });

  test("summarizeEngineGraphAblation accepts an all-authentic control and counts zero rejects", () => {
    const rows = makeRows({
      queryPrefix: "authentic-control",
      engineBacked: true,
      simulatorBypassed: false,
    });
    const report: EngineGraphAblationReport =
      summarizeEngineGraphAblation(rows);

    expect(report.schema).toBe(P78_ENGINE_ABLATION_SCHEMA);
    expect(report.authentic).toBe(true);
    expect(report.rejectedSimulatorCount).toBe(0);
  });
});
