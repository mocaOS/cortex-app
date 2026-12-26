/**
 * Independent positive control for engine-level graph ablation evidence.
 *
 * Imports only the frozen contract symbols from ../src/p78-engine-ablation.ts.
 * Proves that:
 * 1. An engine-backed (engineBacked: true, simulatorBypassed: false) trace whose
 *    traversed bridge appears in finalSupportIds verifies as authentic with
 *    bridgeInFinalSupport true.
 * 2. summarizeEngineGraphAblation on engine-backed rows reports a positive
 *    1,024-token AllSupport@5 gain over text_only_hybrid, positive drops against
 *    shuffled_predicates and removed_bridge, and singleHopLossPp <= 1.
 */

import { describe, expect, test } from "bun:test";

import {
  P78_ENGINE_ABLATION_SCHEMA,
  summarizeEngineGraphAblation,
  verifyEngineGraphArmAuthentic,
  type EngineGraphAblationArm,
  type EngineGraphAblationReport,
  type EngineGraphAblationRow,
  type EngineGraphArmSummary,
  type EngineGraphTrace,
} from "../src/p78-engine-ablation.ts";

const BRIDGE_ALPHA = "bridge:vendor-to-obligation";
const BRIDGE_BETA = "bridge:obligation-to-renewal";

function engineTrace(input: {
  traversedBridgeIds?: readonly string[];
  finalSupportIds: readonly string[];
}): EngineGraphTrace {
  return {
    engineBacked: true,
    simulatorBypassed: false,
    traversedBridgeIds: input.traversedBridgeIds ?? [],
    finalSupportIds: input.finalSupportIds,
  };
}

function makeRow(
  arm: EngineGraphAblationArm,
  queryId: string,
  isSingleHop: boolean,
  allSupportAt5: boolean,
  trace: EngineGraphTrace,
  tokensUsed = 1024,
): EngineGraphAblationRow {
  return {
    queryId,
    arm,
    budgetTokens: 1024,
    isSingleHop,
    allSupportAt5,
    tokensUsed,
    trace,
  };
}

function buildEngineBackedRows(): readonly EngineGraphAblationRow[] {
  const rows: EngineGraphAblationRow[] = [];

  // Multi-hop q1/q2: current_graph and pact_graph traverse real bridges that
  // remain in finalSupportIds; text_only_hybrid misses both; shuffled recovers
  // only q1; removed_bridge misses both.
  const multiHop: ReadonlyArray<{
    queryId: string;
    bridgeId: string;
    currentHit: boolean;
    pactHit: boolean;
    shuffledHit: boolean;
    removedHit: boolean;
  }> = [
    {
      queryId: "multi:alpha",
      bridgeId: BRIDGE_ALPHA,
      currentHit: true,
      pactHit: true,
      shuffledHit: true,
      removedHit: false,
    },
    {
      queryId: "multi:beta",
      bridgeId: BRIDGE_BETA,
      currentHit: true,
      pactHit: true,
      shuffledHit: false,
      removedHit: false,
    },
  ];

  for (const item of multiHop) {
    rows.push(
      makeRow(
        "text_only_hybrid",
        item.queryId,
        false,
        false,
        engineTrace({
          finalSupportIds: [`support:${item.queryId}:text`],
        }),
        620,
      ),
      makeRow(
        "current_graph",
        item.queryId,
        false,
        item.currentHit,
        engineTrace({
          traversedBridgeIds: [item.bridgeId],
          finalSupportIds: [
            `support:${item.queryId}:hop1`,
            item.bridgeId,
            `support:${item.queryId}:hop2`,
          ],
        }),
        880,
      ),
      makeRow(
        "shuffled_predicates",
        item.queryId,
        false,
        item.shuffledHit,
        engineTrace({
          traversedBridgeIds: [item.bridgeId],
          finalSupportIds: [
            `support:${item.queryId}:hop1`,
            item.bridgeId,
            `support:${item.queryId}:hop2`,
          ],
        }),
        870,
      ),
      makeRow(
        "removed_bridge",
        item.queryId,
        false,
        item.removedHit,
        engineTrace({
          finalSupportIds: [`support:${item.queryId}:hop1`],
        }),
        700,
      ),
      makeRow(
        "pact_graph",
        item.queryId,
        false,
        item.pactHit,
        engineTrace({
          traversedBridgeIds: [item.bridgeId],
          finalSupportIds: [
            `support:${item.queryId}:hop1`,
            item.bridgeId,
            `support:${item.queryId}:hop2`,
          ],
        }),
        910,
      ),
    );
  }

  // Single-hop controls: every arm recovers both controls, so regression is 0.
  const singleHopQueries = ["single:alpha", "single:beta"] as const;
  const arms: readonly EngineGraphAblationArm[] = [
    "text_only_hybrid",
    "current_graph",
    "shuffled_predicates",
    "removed_bridge",
    "pact_graph",
  ];
  for (const queryId of singleHopQueries) {
    for (const arm of arms) {
      rows.push(
        makeRow(
          arm,
          queryId,
          true,
          true,
          engineTrace({
            finalSupportIds: [`support:${queryId}:direct`],
          }),
          arm === "text_only_hybrid" ? 280 : 300,
        ),
      );
    }
  }

  return rows;
}

describe("p78 engine-ablation positive control", () => {
  test("verifyEngineGraphArmAuthentic accepts an engine-backed trace whose traversed bridge appears in finalSupportIds", () => {
    const trace: EngineGraphTrace = {
      engineBacked: true,
      simulatorBypassed: false,
      traversedBridgeIds: [BRIDGE_ALPHA, BRIDGE_BETA],
      finalSupportIds: [
        "support:multi:alpha:hop1",
        BRIDGE_ALPHA,
        "support:multi:alpha:hop2",
      ],
    };

    const result = verifyEngineGraphArmAuthentic(trace);

    expect(result.authentic).toBe(true);
    expect(result.bridgeInFinalSupport).toBe(true);
    expect(Array.isArray(result.reasons)).toBe(true);
    expect(result.reasons.length).toBe(0);
  });

  test("summarizeEngineGraphAblation reports positive 1024-token gain, positive shuffled/removed-bridge drops, and single-hop loss <= 1pp", () => {
    const rows = buildEngineBackedRows();
    const report: EngineGraphAblationReport = summarizeEngineGraphAblation(rows);

    expect(report.schema).toBe(P78_ENGINE_ABLATION_SCHEMA);
    expect(report.authentic).toBe(true);
    expect(report.rejectedSimulatorCount).toBe(0);
    expect(report.issues).toEqual([]);

    expect(report.gain1024PpVsText).toBeGreaterThan(0);
    expect(report.shuffledDropPp).toBeGreaterThan(0);
    expect(report.removedBridgeDropPp).toBeGreaterThan(0);
    expect(report.singleHopLossPp).toBeLessThanOrEqual(1);
  });

  test("per-arm summaries count every engine-backed row as authentic and surface bridge visibility", () => {
    const rows = buildEngineBackedRows();
    const report: EngineGraphAblationReport = summarizeEngineGraphAblation(rows);

    const current: EngineGraphArmSummary = report.summaries.current_graph!;
    expect(current.arm).toBe("current_graph");
    expect(current.count).toBe(4);
    expect(current.allSupportAt5).toBe(1);
    expect(current.singleHopRecallAt5).toBe(1);
    expect(current.authenticEngineRows).toBe(4);
    expect(current.bridgeVisibleRate).toBeGreaterThan(0);

    const text: EngineGraphArmSummary = report.summaries.text_only_hybrid!;
    expect(text.arm).toBe("text_only_hybrid");
    expect(text.count).toBe(4);
    expect(text.allSupportAt5).toBe(0.5);
    expect(text.singleHopRecallAt5).toBe(1);
    expect(text.authenticEngineRows).toBe(4);

    const shuffled: EngineGraphArmSummary = report.summaries.shuffled_predicates!;
    expect(shuffled.allSupportAt5).toBe(0.75);

    const removed: EngineGraphArmSummary = report.summaries.removed_bridge!;
    expect(removed.allSupportAt5).toBe(0.5);

    const pact: EngineGraphArmSummary = report.summaries.pact_graph!;
    expect(pact.allSupportAt5).toBe(1);
    expect(pact.authenticEngineRows).toBe(4);
  });

  test("current_graph rows with traversed bridges in finalSupportIds verify authentic and bridge-visible", () => {
    const rows = buildEngineBackedRows().filter(
      (row) => row.arm === "current_graph",
    );
    expect(rows.length).toBe(4);

    const multiHopWithBridges = rows.filter(
      (row) => !row.isSingleHop && row.trace.traversedBridgeIds.length > 0,
    );
    expect(multiHopWithBridges.length).toBe(2);

    for (const row of multiHopWithBridges) {
      const result = verifyEngineGraphArmAuthentic(row.trace);
      expect(result.authentic).toBe(true);
      expect(result.bridgeInFinalSupport).toBe(true);
      for (const bridgeId of row.trace.traversedBridgeIds) {
        expect(row.trace.finalSupportIds).toContain(bridgeId);
      }
    }

    for (const row of rows) {
      expect(verifyEngineGraphArmAuthentic(row.trace).authentic).toBe(true);
    }
  });
});
