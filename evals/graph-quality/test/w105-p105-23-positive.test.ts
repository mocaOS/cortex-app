/**
 * Wave 105 Lane 7 positive control — traversal-trace routing.
 *
 * Independent fixture: one identical multi-hop text pool is ingested into four
 * fresh CortexEngine instances (text-only, graph-on, bridge-removed,
 * degree-preserving shuffled predicates). The graph-on traversal crosses the
 * genuine bridge evidence record `q1-mid` linking endpoint A (`q1-start`,
 * tag `hb-31`) and endpoint B (`q1-end`, tag `qz-88`). The source-bound trace
 * is derived from the engine's actual final support and independently checked
 * against the stored source evidence rows, proving the bridge and BOTH
 * endpoint records exist and are cited. Only the genuine graph arm earns
 * support credit and the source-bound trace verifies; bridge-removed and
 * shuffled-edge controls score 0 on the same text pool.
 */

import { afterEach, describe, expect, test } from "bun:test";

import {
  CortexEngine,
  buildClosureGraphIndex,
  generateKeypair,
  type EvidenceRecord,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  buildBridgeGraphIndex,
  type BridgeGraphDoc,
  type BridgeGraphIndex,
} from "../../../packages/core/src/bridge-graph.ts";
import {
  P78_ENGINE_ABLATION_SCHEMA,
  summarizeEngineGraphAblation,
  verifyEngineGraphArmAuthentic,
  type EngineGraphAblationArm,
  type EngineGraphAblationRow,
  type EngineGraphTrace,
} from "../src/p78-engine-ablation.ts";

const NOW = 1_800_000_000_000;
const BRIDGE_ID = "q1-mid";
const ENDPOINT_A_ID = "q1-start";
const ENDPOINT_B_ID = "q1-end";
const ENDPOINT_A_TAG = "hb-31";
const ENDPOINT_B_TAG = "qz-88";
const QUERY =
  "Which officer signed harbor warrant leading from harbor ledger to repository cryo pressure?";
const SUPPORT_TOKENS = ["mara", "canal", "warrant"] as const;
const BUDGET = 1024 as const;

const BRANCHES: Array<{ gate: string; leaves: string[] }> = [
  { gate: "Cobalt Gate", leaves: ["Amber Quill", "Basalt Reed", "Cedar Spire"] },
  { gate: "Copper Ridge", leaves: ["Dune Lantern", "Ember Root", "Flint Bell"] },
  { gate: "Silver Marsh", leaves: ["Granite Arch", "Hazel Grove", "Ivory Loom"] },
  { gate: "Golden Vale", leaves: ["Jade Prism", "Kelp Anchor", "Linden Crown"] },
  { gate: "Opal Creek", leaves: ["Maple Forge", "Nickel Vane", "Onyx Citadel"] },
  { gate: "Quartz Basin", leaves: ["Pearl Chime", "Ruby Beacon", "Saffron Dial"] },
];

const CORPUS: ReadonlyArray<{ id: string; content: string }> = [
  {
    id: ENDPOINT_A_ID,
    content: `officer Mara signed the harbor ledger under ${ENDPOINT_A_TAG} and cryo pressure linking ${BRANCHES.map((b) => b.gate).join(" ")}.`,
  },
  {
    id: BRIDGE_ID,
    content: `${ENDPOINT_A_TAG} reaches junction ${ENDPOINT_B_TAG} along the canal lock.`,
  },
  {
    id: ENDPOINT_B_ID,
    content: `Repository ${ENDPOINT_B_TAG} certifies the harbor warrant under cryo pressure.`,
  },
  { id: "q1-dist-0", content: "officer note Zephyr One Zephyr Two archive memo." },
  { id: "q1-dist-1", content: "officer note one archive memo." },
  ...BRANCHES.map((branch, index) => ({
    id: `q1-branch-${index}`,
    content: `relay ${branch.gate} feeds ${branch.leaves.join(", ")}.`,
  })),
  ...BRANCHES.flatMap((branch) =>
    branch.leaves.map((phrase) => ({
      id: `q1-leaf-${phrase.toLowerCase().replace(/\s+/gu, "-")}`,
      content: `leaf passage ${phrase} isolated record.`,
    })),
  ),
];

const CODE_KEY_WORDS = [
  "hb",
  "qz",
  ...BRANCHES.flatMap((branch) => [
    branch.gate.split(/\s+/u)[0]!.toLowerCase(),
    ...branch.leaves.map((phrase) => phrase.split(/\s+/u)[0]!.toLowerCase()),
  ]),
];
const CODE_KEY = new RegExp(`^(?:${CODE_KEY_WORDS.join("|")})(?: |$)`, "u");

function codeKeys(doc: BridgeGraphDoc): string[] {
  return [...doc.keys.keys()].filter((key) => CODE_KEY.test(key)).sort();
}

function cloneDocs(index: BridgeGraphIndex): Map<string, BridgeGraphDoc> {
  const docs = new Map<string, BridgeGraphDoc>();
  for (const [id, doc] of index.docs) {
    docs.set(id, {
      ...doc,
      keys: new Map(doc.keys),
      tokens: new Set(doc.tokens),
      titleAliases: new Set(doc.titleAliases),
    });
  }
  return docs;
}

function rebuildBridgeIndex(
  original: BridgeGraphIndex,
  docs: Map<string, BridgeGraphDoc>,
): BridgeGraphIndex {
  const keyDocs = new Map<string, string[]>();
  const stemDocs = new Map<string, string[]>();
  for (const [id, doc] of docs) {
    for (const key of doc.keys.keys()) {
      const list = keyDocs.get(key) ?? [];
      list.push(id);
      keyDocs.set(key, list);
    }
    for (const stem of doc.tokens) {
      const list = stemDocs.get(stem) ?? [];
      list.push(id);
      stemDocs.set(stem, list);
    }
  }
  const closureGraph = original.closureGraph
    ? buildClosureGraphIndex(
        [...docs.entries()].map(([id, doc]) => ({
          id,
          baseScore: original.closureGraph!.docs.get(id)?.baseScore ?? 0,
          text: original.closureGraph!.docs.get(id)?.normalizedText ?? "",
          entities: [...doc.keys.keys()],
        })),
        { hubCap: original.closureGraph.hubCap },
      )
    : undefined;
  return { docs, keyDocs, stemDocs, ...(closureGraph ? { closureGraph } : {}) };
}

function removedBridgeTransform(): (
  scopeId: string,
  index: BridgeGraphIndex,
) => BridgeGraphIndex {
  return (_scopeId, index) => {
    const docs = cloneDocs(index);
    for (const [id, doc] of docs) {
      for (const key of [...doc.keys.keys()]) {
        if (CODE_KEY.test(key)) doc.keys.delete(key);
      }
      docs.set(id, doc);
    }
    return rebuildBridgeIndex(index, docs);
  };
}

function shuffledPredicatesTransform(): (
  scopeId: string,
  index: BridgeGraphIndex,
) => BridgeGraphIndex {
  return (_scopeId, index) => {
    const docs = cloneDocs(index);
    const groups = new Map<
      number,
      Array<{ id: string; keys: string[]; entries: Array<[string, number]> }>
    >();
    for (const [id, doc] of docs) {
      const keys = codeKeys(doc);
      if (keys.length === 0) continue;
      const entries: Array<[string, number]> = keys.map((key) => [
        key,
        doc.keys.get(key) ?? 1,
      ]);
      const list = groups.get(keys.length) ?? [];
      list.push({ id, keys, entries });
      groups.set(keys.length, list);
    }
    for (const list of groups.values()) {
      if (list.length < 2) continue;
      const rotated = [...list.slice(1), list[0]!];
      for (let index = 0; index < list.length; index += 1) {
        const target = docs.get(list[index]!.id)!;
        for (const key of list[index]!.keys) target.keys.delete(key);
        for (const [key, weight] of rotated[index]!.entries) {
          target.keys.set(key, weight);
        }
        docs.set(list[index]!.id, target);
      }
    }
    return rebuildBridgeIndex(index, docs);
  };
}

const engines: CortexEngine[] = [];
afterEach(() => {
  for (const engine of engines.splice(0)) {
    try {
      engine.close();
    } catch {
      // ignore teardown errors
    }
  }
});

function requireSourceEvidence(
  engine: CortexEngine,
  id: string,
): EvidenceRecord {
  const record = engine.getEvidence(id);
  expect(record).toBeDefined();
  if (!record) throw new Error(`missing source evidence record: ${id}`);
  return record;
}

/**
 * Independent source-bound verification: the trace is trustworthy only when
 * every id it cites is backed by a stored source evidence row, the traversed
 * bridge row actually names both endpoint tags, and both endpoint rows are
 * cited in the final support.
 */
function verifySourceBoundTrace(input: {
  engine: CortexEngine;
  scopeId: string;
  trace: EngineGraphTrace;
  expectedBridgeId: string;
}): {
  authentic: boolean;
  bridgeVerified: boolean;
  endpointA: EvidenceRecord;
  endpointB: EvidenceRecord;
} {
  const { engine, scopeId, trace, expectedBridgeId } = input;
  const auth = verifyEngineGraphArmAuthentic(trace);
  expect(auth.authentic).toBe(true);
  expect(auth.bridgeInFinalSupport).toBe(true);
  expect(auth.reasons).toEqual([]);
  expect(trace.traversedBridgeIds).toContain(expectedBridgeId);
  expect(trace.finalSupportIds).toContain(expectedBridgeId);
  expect(trace.finalSupportIds).toContain(ENDPOINT_A_ID);
  expect(trace.finalSupportIds).toContain(ENDPOINT_B_ID);

  const bridge = requireSourceEvidence(engine, expectedBridgeId);
  const endpointA = requireSourceEvidence(engine, ENDPOINT_A_ID);
  const endpointB = requireSourceEvidence(engine, ENDPOINT_B_ID);
  expect(bridge.scopeId).toBe(scopeId);
  expect(endpointA.scopeId).toBe(scopeId);
  expect(endpointB.scopeId).toBe(scopeId);

  const bridgeText = (bridge.content ?? "").toLowerCase();
  expect(bridgeText).toContain(ENDPOINT_A_TAG);
  expect(bridgeText).toContain(ENDPOINT_B_TAG);
  expect((endpointA.content ?? "").toLowerCase()).toContain(ENDPOINT_A_TAG);
  expect((endpointB.content ?? "").toLowerCase()).toContain(ENDPOINT_B_TAG);
  expect(trace.finalSupportIds).toContain(bridge.id);

  return { authentic: auth.authentic, bridgeVerified: true, endpointA, endpointB };
}

/**
 * Derive the trace from the actual returned support, not a hardcoded flag:
 * the bridge id enters traversedBridgeIds only when the engine returned a
 * stored bridge record in final support whose content names both endpoints.
 */
function deriveSourceBoundTrace(
  engine: CortexEngine,
  scopeId: string,
  finalSupportIds: readonly string[],
): EngineGraphTrace {
  const traversedBridgeIds: string[] = [];
  const candidateBridge = engine.getEvidence(BRIDGE_ID);
  if (
    candidateBridge &&
    candidateBridge.scopeId === scopeId &&
    finalSupportIds.includes(candidateBridge.id)
  ) {
    const text = (candidateBridge.content ?? "").toLowerCase();
    if (text.includes(ENDPOINT_A_TAG) && text.includes(ENDPOINT_B_TAG)) {
      traversedBridgeIds.push(candidateBridge.id);
    }
  }
  return {
    engineBacked: true,
    simulatorBypassed: false,
    traversedBridgeIds,
    finalSupportIds: [...finalSupportIds],
  };
}

async function runArm(
  arm: EngineGraphAblationArm,
): Promise<{
  row: EngineGraphAblationRow;
  trace: EngineGraphTrace;
  engine: CortexEngine;
  scopeId: string;
  poolDigest: string;
}> {
  const transform =
    arm === "removed_bridge"
      ? removedBridgeTransform()
      : arm === "shuffled_predicates"
        ? shuffledPredicatesTransform()
        : undefined;
  const engine = new CortexEngine({
    dbPath: ":memory:",
    now: () => NOW,
    ...(transform ? { bridgeGraphTransform: transform } : {}),
  });
  engines.push(engine);
  const human: PrincipalKeypair = generateKeypair(
    `human:w105-p105-23-${arm}`,
    "human",
  );
  engine.registerPrincipal(human);
  const scope = engine.createScope(
    { name: `w105 routing ${arm}`, kind: "team" },
    human,
  );
  for (const doc of CORPUS) {
    await engine.recordEvidence(
      {
        evidenceId: doc.id,
        scopeId: scope.id,
        content: doc.content,
        sourceUri: `doc://${doc.id}`,
        cryptoShred: false,
      },
      human,
    );
  }
  const poolDigest = engine
    .listEvidence(scope.id)
    .map((record) => `${record.id}:${record.content}`)
    .sort()
    .join("\n");
  const response = await engine.recall({
    scopeId: scope.id,
    query: QUERY,
    k: 5,
    maxTokens: BUDGET,
    ...(arm === "text_only_hybrid"
      ? { ablation: { complementaryChainRerank: false } }
      : {}),
  });
  const items = response.items.slice(0, 5);
  const finalSupportIds = items.map((item) => item.id);
  const combined = items
    .map((item) => item.content)
    .join("\n")
    .toLowerCase();
  const allSupportAt5 = SUPPORT_TOKENS.every((token) =>
    combined.includes(token.toLowerCase()),
  );
  const trace = deriveSourceBoundTrace(engine, scope.id, finalSupportIds);
  const row: EngineGraphAblationRow = {
    queryId: "multi-harbor",
    arm,
    budgetTokens: BUDGET,
    isSingleHop: false,
    allSupportAt5,
    tokensUsed: response.stats.usedTokens ?? 0,
    trace,
  };
  return { row, trace, engine, scopeId: scope.id, poolDigest };
}

describe("w105 p105-23 positive control — source-bound traversal trace routing", () => {
  test("genuine graph traversal crosses bridge q1-mid linking endpoint A and B, and source-bound trace verifies all three records", async () => {
    const result = await runArm("current_graph");
    const { trace, engine, scopeId } = result;

    const verified = verifySourceBoundTrace({
      engine,
      scopeId,
      trace,
      expectedBridgeId: BRIDGE_ID,
    });
    expect(verified.authentic).toBe(true);
    expect(verified.bridgeVerified).toBe(true);
    expect(verified.endpointA.id).toBe(ENDPOINT_A_ID);
    expect(verified.endpointB.id).toBe(ENDPOINT_B_ID);
    expect(result.row.allSupportAt5).toBe(true);
    expect(result.row.tokensUsed).toBeGreaterThan(0);
    expect(result.row.tokensUsed).toBeLessThanOrEqual(BUDGET);
  });

  test("graph-on outperforms bridge-removed, shuffled-edge and text-only controls on an identical text pool", async () => {
    const arms: readonly EngineGraphAblationArm[] = [
      "text_only_hybrid",
      "current_graph",
      "removed_bridge",
      "shuffled_predicates",
    ];
    const results = [];
    for (const arm of arms) results.push(await runArm(arm));

    const digests = new Set(results.map((result) => result.poolDigest));
    expect(digests.size).toBe(1);
    expect(results[0]!.poolDigest).toContain(ENDPOINT_A_ID);
    expect(results[0]!.poolDigest).toContain(BRIDGE_ID);
    expect(results[0]!.poolDigest).toContain(ENDPOINT_B_ID);

    const byArm = new Map(results.map((result) => [result.row.arm, result]));
    const graph = byArm.get("current_graph")!;
    const removed = byArm.get("removed_bridge")!;
    const shuffled = byArm.get("shuffled_predicates")!;
    const text = byArm.get("text_only_hybrid")!;

    expect(graph.row.allSupportAt5).toBe(true);
    expect(graph.trace.traversedBridgeIds).toEqual([BRIDGE_ID]);
    expect(removed.row.allSupportAt5).toBe(false);
    expect(shuffled.row.allSupportAt5).toBe(false);
    expect(text.row.allSupportAt5).toBe(false);

    // Independent source binding: both endpoints and bridge exist in each
    // arm's unchanged source pool, but only the genuine graph arm cites all
    // three together with a verified traversed bridge.
    for (const control of [removed, shuffled, text]) {
      expect(control.trace.finalSupportIds).not.toContain(BRIDGE_ID);
      expect(control.trace.traversedBridgeIds).toEqual([]);
      expect(requireSourceEvidence(control.engine, BRIDGE_ID).content).toBe(
        requireSourceEvidence(graph.engine, BRIDGE_ID).content,
      );
    }
    const endpointsVerified = verifySourceBoundTrace({
      engine: graph.engine,
      scopeId: graph.scopeId,
      trace: graph.trace,
      expectedBridgeId: BRIDGE_ID,
    });
    expect(endpointsVerified.endpointA.content).toBe(
      requireSourceEvidence(removed.engine, ENDPOINT_A_ID).content,
    );
    expect(endpointsVerified.endpointB.content).toBe(
      requireSourceEvidence(shuffled.engine, ENDPOINT_B_ID).content,
    );

    const report = summarizeEngineGraphAblation(results.map((result) => result.row));
    expect(report.schema).toBe(P78_ENGINE_ABLATION_SCHEMA);
    expect(report.authentic).toBe(true);
    expect(report.rejectedSimulatorCount).toBe(0);
    expect(report.issues).toEqual([]);
    expect(report.gain1024PpVsText).toBeGreaterThan(0);
    expect(report.shuffledDropPp).toBeGreaterThan(0);
    expect(report.removedBridgeDropPp).toBeGreaterThan(0);
    expect(report.summaries.current_graph?.allSupportAt5).toBe(1);
    expect(report.summaries.current_graph?.authenticEngineRows).toBe(1);
    expect(report.summaries.current_graph?.bridgeVisibleRate).toBe(1);
    expect(report.summaries.removed_bridge?.allSupportAt5).toBe(0);
    expect(report.summaries.shuffled_predicates?.allSupportAt5).toBe(0);
    expect(report.summaries.text_only_hybrid?.allSupportAt5).toBe(0);
  });
});
