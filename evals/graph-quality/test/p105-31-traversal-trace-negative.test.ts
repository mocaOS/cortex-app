/**
 * Wave 105 p105-31 — Traversal-trace routing negative controls (matched recovery).
 *
 * Counterexamples:
 *   C1: Removing the decisive bridge edge while keeping the exact same text
 *       pool must earn ZERO bridge/traversal credit for removed_bridge.
 *   C2: Shuffling graph edges on the same text pool must not earn genuine
 *       traversal credit for shuffled_predicates, even if its trace claims a
 *       bridge id that appears in final support.
 *   C3: An asserted boolean `graphUsed: true` with an EMPTY traversal trace
 *       must score zero bridge/traversal credit and zero graph gain.
 *
 * Matched recovery controls restore the decisive bridge / unshuffled trace and
 * prove genuine traversal credit is still granted on the identical text pool.
 */

import { describe, expect, test } from "bun:test";

import {
  P78_ENGINE_ABLATION_SCHEMA,
  summarizeEngineGraphAblation,
  verifyEngineGraphArmAuthentic,
  type EngineGraphAblationArm,
  type EngineGraphAblationRow,
  type EngineGraphTrace,
} from "../src/p78-engine-ablation.ts";

const BRIDGE_ID = "bridge:harbor-ledger->canal-lock";
const TEXT_POOL = [
  "doc:harbor-ledger",
  "doc:canal-lock",
  "doc:harbor-warrant",
] as const;

interface TraceInput {
  engineBacked?: boolean;
  simulatorBypassed?: boolean;
  graphUsed?: boolean;
  traversedBridgeIds?: readonly string[];
  finalSupportIds: readonly string[];
}

function buildTrace(input: TraceInput): EngineGraphTrace {
  const raw: Record<string, unknown> = {
    engineBacked: input.engineBacked ?? true,
    simulatorBypassed: input.simulatorBypassed ?? false,
    traversedBridgeIds: [...(input.traversedBridgeIds ?? [])],
    finalSupportIds: [...input.finalSupportIds],
  };
  if (input.graphUsed !== undefined) raw.graphUsed = input.graphUsed;
  return raw as unknown as EngineGraphTrace;
}

function buildRow(input: {
  queryId: string;
  arm: EngineGraphAblationArm;
  allSupportAt5: boolean;
  trace: EngineGraphTrace;
  isSingleHop?: boolean;
}): EngineGraphAblationRow {
  const raw: Record<string, unknown> = {
    queryId: input.queryId,
    arm: input.arm,
    budgetTokens: 1024,
    isSingleHop: input.isSingleHop ?? false,
    allSupportAt5: input.allSupportAt5,
    tokensUsed: 512,
    trace: input.trace,
  };
  return raw as unknown as EngineGraphAblationRow;
}

function bridgeCreditOf(
  result: ReturnType<typeof verifyEngineGraphArmAuthentic>,
): number {
  const record = result as unknown as Record<string, unknown>;
  for (const key of [
    "bridgeCredit",
    "traversalCredit",
    "genuineTraversalCredit",
  ]) {
    const value = record[key];
    if (typeof value === "number") return value;
  }
  return record.bridgeInFinalSupport === true ? 1 : 0;
}

const removedBridgeTrace = buildTrace({
  graphUsed: false,
  traversedBridgeIds: [],
  finalSupportIds: TEXT_POOL,
});

const restoredBridgeTrace = buildTrace({
  graphUsed: true,
  traversedBridgeIds: [BRIDGE_ID],
  finalSupportIds: [...TEXT_POOL, BRIDGE_ID],
});

const graphUsedEmptyTrace = buildTrace({
  graphUsed: true,
  traversedBridgeIds: [],
  finalSupportIds: TEXT_POOL,
});

const populatedTraversalTrace = buildTrace({
  graphUsed: true,
  traversedBridgeIds: [BRIDGE_ID],
  finalSupportIds: [...TEXT_POOL, BRIDGE_ID],
});

describe("p105-31 traversal-trace routing negative controls", () => {
  test("counterexample C1: removed decisive bridge earns zero bridge credit on the same text pool", () => {
    expect(bridgeCreditOf(verifyEngineGraphArmAuthentic(removedBridgeTrace))).toBe(0);

    const rows = [
      buildRow({
        queryId: "c1:text_only_hybrid",
        arm: "text_only_hybrid",
        allSupportAt5: true,
        trace: buildTrace({ finalSupportIds: TEXT_POOL }),
      }),
      buildRow({
        queryId: "c1:removed_bridge",
        arm: "removed_bridge",
        allSupportAt5: true,
        trace: removedBridgeTrace,
      }),
      buildRow({
        queryId: "c1:current_graph",
        arm: "current_graph",
        allSupportAt5: true,
        trace: restoredBridgeTrace,
      }),
    ];
    const report = summarizeEngineGraphAblation(rows);

    expect(report.schema).toBe(P78_ENGINE_ABLATION_SCHEMA);
    expect(report.summaries.removed_bridge!.bridgeVisibleRate).toBe(0);
    expect(report.summaries.current_graph!.bridgeVisibleRate).toBe(1);
  });

  test("counterexample C2: shuffled graph edges on the same text pool earn zero genuine traversal credit", () => {
    const shuffledClaimTrace = buildTrace({
      graphUsed: true,
      traversedBridgeIds: [BRIDGE_ID],
      finalSupportIds: [...TEXT_POOL, BRIDGE_ID],
    });
    const rows = [
      buildRow({
        queryId: "c2:text_only_hybrid",
        arm: "text_only_hybrid",
        allSupportAt5: true,
        trace: buildTrace({ finalSupportIds: TEXT_POOL }),
      }),
      buildRow({
        queryId: "c2:shuffled_predicates",
        arm: "shuffled_predicates",
        allSupportAt5: true,
        trace: shuffledClaimTrace,
      }),
      buildRow({
        queryId: "c2:current_graph",
        arm: "current_graph",
        allSupportAt5: true,
        trace: restoredBridgeTrace,
      }),
    ];
    const report = summarizeEngineGraphAblation(rows);

    expect(report.summaries.shuffled_predicates!.bridgeVisibleRate).toBe(0);
    expect(report.summaries.current_graph!.bridgeVisibleRate).toBe(1);
  });

  test("counterexample C3: asserted graphUsed true with an empty traversal trace scores zero credit", () => {
    expect(bridgeCreditOf(verifyEngineGraphArmAuthentic(graphUsedEmptyTrace))).toBe(0);

    const rows = [
      buildRow({
        queryId: "c3:text_only_hybrid",
        arm: "text_only_hybrid",
        allSupportAt5: false,
        trace: buildTrace({ finalSupportIds: TEXT_POOL }),
      }),
      buildRow({
        queryId: "c3:current_graph",
        arm: "current_graph",
        allSupportAt5: true,
        trace: graphUsedEmptyTrace,
      }),
      buildRow({
        queryId: "c3:shuffled_predicates",
        arm: "shuffled_predicates",
        allSupportAt5: false,
        trace: buildTrace({ finalSupportIds: TEXT_POOL }),
      }),
      buildRow({
        queryId: "c3:removed_bridge",
        arm: "removed_bridge",
        allSupportAt5: false,
        trace: buildTrace({ finalSupportIds: TEXT_POOL }),
      }),
    ];
    const report = summarizeEngineGraphAblation(rows);

    expect(report.summaries.current_graph!.bridgeVisibleRate).toBe(0);
    expect(report.gain1024PpVsText).toBe(0);
  });

  test("matched recovery control C1: restoring the decisive bridge earns bridge credit on the same text pool", () => {
    expect(bridgeCreditOf(verifyEngineGraphArmAuthentic(restoredBridgeTrace))).toBe(1);

    const rows = [
      buildRow({
        queryId: "recovery-c1:text_only_hybrid",
        arm: "text_only_hybrid",
        allSupportAt5: true,
        trace: buildTrace({ finalSupportIds: TEXT_POOL }),
      }),
      buildRow({
        queryId: "recovery-c1:current_graph",
        arm: "current_graph",
        allSupportAt5: true,
        trace: restoredBridgeTrace,
      }),
    ];
    const report = summarizeEngineGraphAblation(rows);

    expect(report.summaries.current_graph!.bridgeVisibleRate).toBe(1);
  });

  test("matched recovery control C2: unshuffled graph edges on the same text pool earn genuine traversal credit", () => {
    const rows = [
      buildRow({
        queryId: "recovery-c2:text_only_hybrid",
        arm: "text_only_hybrid",
        allSupportAt5: true,
        trace: buildTrace({ finalSupportIds: TEXT_POOL }),
      }),
      buildRow({
        queryId: "recovery-c2:current_graph",
        arm: "current_graph",
        allSupportAt5: true,
        trace: restoredBridgeTrace,
      }),
    ];
    const report = summarizeEngineGraphAblation(rows);

    expect(report.summaries.current_graph!.bridgeVisibleRate).toBe(1);
    expect(report.summaries.current_graph!.authenticEngineRows).toBe(1);
  });

  test("matched recovery control C3: populated traversal trace with graphUsed true earns credit and graph gain", () => {
    expect(bridgeCreditOf(verifyEngineGraphArmAuthentic(populatedTraversalTrace))).toBe(1);

    const rows = [
      buildRow({
        queryId: "recovery-c3:text_only_hybrid",
        arm: "text_only_hybrid",
        allSupportAt5: false,
        trace: buildTrace({ finalSupportIds: TEXT_POOL }),
      }),
      buildRow({
        queryId: "recovery-c3:current_graph",
        arm: "current_graph",
        allSupportAt5: true,
        trace: populatedTraversalTrace,
      }),
    ];
    const report = summarizeEngineGraphAblation(rows);

    expect(report.summaries.current_graph!.bridgeVisibleRate).toBe(1);
    expect(report.gain1024PpVsText).toBe(100);
  });
});
