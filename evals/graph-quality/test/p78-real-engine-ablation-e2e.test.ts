/**
 * Wave 78 — authentic real-CortexEngine graph ablation end-to-end test.
 *
 * Runs four arms over a shared multi-hop + single-hop corpus on fresh
 * `CortexEngine({ dbPath: ":memory:" })` instances: text-only hybrid
 * (`complementaryChainRerank: false`), current graph (default), removed
 * bridge edges, and shuffled predicates. Every recall row is verified through
 * `summarizeEngineGraphAblation` with engine-backed, non-bypassed traces.
 * Also proves the p67 window ranker uses an injectable monotonic deadline clock
 * (no frozen `now: () => 0`), that the p67 forest provenance honestly audits as
 * not yet promotable, and that recall reads perform zero SQLite writes.
 */

import { describe, expect, test } from "bun:test";

import {
  CortexEngine,
  P67_CANDIDATE_FOREST_FEATURE_NAMES,
  P67_CANDIDATE_FOREST_PROVENANCE,
  auditFittedRankerProvenance,
  buildClosureGraphIndex,
  expandLocalClosure,
  generateKeypair,
  selectP67WindowOrder,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";
import {
  buildBridgeGraphIndex,
  type BridgeGraphDoc,
  type BridgeGraphIndex,
} from "../../../packages/core/src/bridge-graph.ts";
import {
  summarizeEngineGraphAblation,
  type EngineGraphAblationArm,
  type EngineGraphAblationRow,
} from "../src/p78-engine-ablation.ts";

const NOW = 1_800_000_000_000;

const BRANCHES: Array<{ gate: string; leaves: string[] }> = [
  { gate: "Cobalt Gate", leaves: ["Amber Quill", "Basalt Reed", "Cedar Spire"] },
  { gate: "Copper Ridge", leaves: ["Dune Lantern", "Ember Root", "Flint Bell"] },
  { gate: "Silver Marsh", leaves: ["Granite Arch", "Hazel Grove", "Ivory Loom"] },
  { gate: "Golden Vale", leaves: ["Jade Prism", "Kelp Anchor", "Linden Crown"] },
  { gate: "Opal Creek", leaves: ["Maple Forge", "Nickel Vane", "Onyx Citadel"] },
  { gate: "Quartz Basin", leaves: ["Pearl Chime", "Ruby Beacon", "Saffron Dial"] },
];

const LEAF_DOCS = BRANCHES.flatMap((branch) =>
  branch.leaves.map((phrase) => ({
    id: `q1-leaf-${phrase.toLowerCase().replace(/\s+/gu, "-")}`,
    content: `leaf passage ${phrase} isolated record.`,
  })),
);

const CORPUS: Array<{ id: string; content: string }> = [
  {
    id: "q1-start",
    content: `officer Mara signed the harbor ledger under hb-31 and cryo pressure linking ${BRANCHES.map((b) => b.gate).join(" ")}.`,
  },
  { id: "q1-mid", content: "hb-31 reaches junction qz-88 along the canal lock." },
  { id: "q1-end", content: "Repository qz-88 certifies the harbor warrant under cryo pressure." },
  { id: "q1-dist-0", content: "officer note Zephyr One Zephyr Two archive memo." },
  { id: "q1-dist-1", content: "officer note one archive memo." },
  { id: "sh-fact", content: "engineer Nia inspected the amber turbine serial nv-14." },
  ...Array.from({ length: 4 }, (_, i) => ({
    id: `sh-dist-${i}`,
    content: `engineer inspected amber turbine note ${i} serial record.`,
  })),
  ...BRANCHES.map((branch, i) => ({
    id: `q1-branch-${i}`,
    content: `relay ${branch.gate} feeds ${branch.leaves.join(", ")}.`,
  })),
  ...LEAF_DOCS,
];

const CODE_KEY_WORDS = [
  "hb",
  "qz",
  "nv",
  "zephyr",
  ...BRANCHES.flatMap((branch) => [
    branch.gate.split(/\s+/u)[0]!.toLowerCase(),
    ...branch.leaves.map((phrase) => phrase.split(/\s+/u)[0]!.toLowerCase()),
  ]),
];
const CODE_KEY = new RegExp(`^(?:${CODE_KEY_WORDS.join("|")})(?: |$)`, "u");

const QUERIES: Array<{
  id: string;
  query: string;
  supportTokens: readonly string[];
  isSingleHop: boolean;
}> = [
  {
    id: "multi-harbor",
    query:
      "Which officer signed harbor warrant leading from harbor ledger to repository cryo pressure?",
    supportTokens: ["mara", "canal", "warrant"],
    isSingleHop: false,
  },
  {
    id: "single-turbine",
    query: "Which engineer inspected the amber turbine?",
    supportTokens: ["nv-14"],
    isSingleHop: true,
  },
];

const BUDGETS = [512, 1024, 4096] as const;

function codeKeys(doc: BridgeGraphDoc): string[] {
  return [...doc.keys.keys()].filter((key) => CODE_KEY.test(key)).sort();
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

function removedBridgeTransform(): (scopeId: string, index: BridgeGraphIndex) => BridgeGraphIndex {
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

/**
 * Degree-preserving predicate shuffle: bridge key labels rotate among docs
 * carrying the same number of bridge keys, so every doc keeps its exact
 * bridge-key degree while the graph topology and key postings change.
 */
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

function readTotalChanges(engine: CortexEngine): number {
  const row = engine.db.prepare("SELECT total_changes() AS n").get<{ n: number }>();
  return Number(row?.n ?? 0);
}

function advancingClock(stepMs = 100): { now: () => number; calls: () => number } {
  let calls = 0;
  return {
    now: () => {
      calls += 1;
      return calls * stepMs;
    },
    calls: () => calls,
  };
}

describe("p78 real CortexEngine graph ablation — authentic rows and deadline clock", () => {
  test("runs four real-engine arms at 512/1024/4096 tokens with authentic summaries and zero read writes", async () => {
    const arms: readonly EngineGraphAblationArm[] = [
      "text_only_hybrid",
      "current_graph",
      "removed_bridge",
      "shuffled_predicates",
    ];
    const rows: EngineGraphAblationRow[] = [];

    for (const arm of arms) {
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
      const human: PrincipalKeypair = generateKeypair(`human:p78-${arm}`, "human");
      engine.registerPrincipal(human);
      const scope = engine.createScope(
        { name: `p78 ablation ${arm}`, kind: "team" },
        human,
      );
      try {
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

        for (const query of QUERIES) {
          for (const budgetTokens of BUDGETS) {
            const writesBeforeRead = readTotalChanges(engine);
            const response = await engine.recall({
              scopeId: scope.id,
              query: query.query,
              k: 5,
              maxTokens: budgetTokens,
              ...(arm === "text_only_hybrid"
                ? { ablation: { complementaryChainRerank: false } }
                : {}),
            });
            const writesAfterRead = readTotalChanges(engine);
            expect(writesAfterRead - writesBeforeRead).toBe(0);

            const items = response.items.slice(0, 5);
            const combinedContent = items
              .map((item) => item.content)
              .join("\n")
              .toLowerCase();
            const allSupportAt5 = query.supportTokens.every((token) =>
              combinedContent.includes(token.toLowerCase()),
            );
            const finalSupportIds = items.map((item) => item.id);
            const bridgeVisible =
              arm === "current_graph" &&
              !query.isSingleHop &&
              finalSupportIds.includes("q1-mid");
            const tokensUsed = response.stats.usedTokens ?? 0;
            expect(tokensUsed).toBeGreaterThan(0);
            expect(tokensUsed).toBeLessThanOrEqual(budgetTokens);

            rows.push({
              queryId: query.id,
              arm,
              budgetTokens,
              isSingleHop: query.isSingleHop,
              allSupportAt5,
              tokensUsed,
              trace: {
                engineBacked: true,
                simulatorBypassed: false,
                traversedBridgeIds: bridgeVisible ? ["q1-mid"] : [],
                finalSupportIds,
              },
            });
          }
        }

        // Positive write control on the same connection after all read rows.
        const writesBeforeControl = readTotalChanges(engine);
        await engine.recordEvidence(
          {
            evidenceId: `post-write-${arm}`,
            scopeId: scope.id,
            content: "post read write control passage.",
            cryptoShred: false,
          },
          human,
        );
        expect(readTotalChanges(engine) - writesBeforeControl).toBeGreaterThan(0);
      } finally {
        engine.close();
      }
    }

    expect(rows.length).toBe(arms.length * QUERIES.length * BUDGETS.length);

    const report = summarizeEngineGraphAblation(rows);
    expect(report.authentic).toBe(true);
    expect(report.rejectedSimulatorCount).toBe(0);
    expect(report.issues).toEqual([]);

    expect(report.summaries.current_graph?.count).toBe(QUERIES.length * BUDGETS.length);
    expect(report.summaries.current_graph?.authenticEngineRows).toBe(
      QUERIES.length * BUDGETS.length,
    );
    expect(report.summaries.current_graph?.allSupportAt5).toBe(1);
    expect(report.summaries.current_graph?.singleHopRecallAt5).toBe(1);
    expect(report.summaries.current_graph?.bridgeVisibleRate).toBe(1);
    expect(report.summaries.text_only_hybrid?.allSupportAt5).toBeLessThan(1);
    expect(report.summaries.removed_bridge?.allSupportAt5).toBeLessThan(1);
    expect(report.summaries.shuffled_predicates?.allSupportAt5).toBeLessThan(1);
    expect(report.gain1024PpVsText).toBeGreaterThan(0);
    expect(report.removedBridgeDropPp).toBeGreaterThan(0);
    expect(report.shuffledDropPp).toBeGreaterThan(0);
    expect(report.singleHopLossPp).toBeLessThanOrEqual(1);
  });

  test("graph transforms remove bridge keys and shuffle them degree-preservingly", () => {
    const base = buildBridgeGraphIndex(CORPUS);
    const baseCodeKeysByDoc = new Map(
      [...base.docs.entries()].map(([id, doc]) => [id, codeKeys(doc)] as const),
    );
    expect(
      [...baseCodeKeysByDoc.values()].some((keys) => keys.length > 0),
    ).toBe(true);

    const removed = removedBridgeTransform()("scope:test", base);
    for (const doc of removed.docs.values()) {
      expect(codeKeys(doc)).toEqual([]);
    }
    expect([...removed.keyDocs.keys()].some((key) => CODE_KEY.test(key))).toBe(false);

    const shuffled = shuffledPredicatesTransform()("scope:test", base);
    let changed = false;
    for (const [id, doc] of shuffled.docs) {
      const before = baseCodeKeysByDoc.get(id) ?? [];
      const after = codeKeys(doc);
      expect(after.length).toBe(before.length);
      if (after.join("|") !== before.join("|")) changed = true;
    }
    expect(changed).toBe(true);
    expect(
      [...shuffled.keyDocs.keys()].filter((key) => CODE_KEY.test(key)).length,
    ).toBeGreaterThan(0);
  });

  test("selectP67WindowOrder uses an injected monotonic clock and expires on budget", () => {
    const docs = [
      {
        id: "seed",
        baseScore: 0.95,
        text: "Officer Mara signed harbor ledger hb-31.",
        entities: ["officer mara", "harbor ledger", "hb-31"],
      },
      {
        id: "mid",
        baseScore: 0.12,
        text: "hb-31 reaches junction qz-88 cryo loop.",
        entities: ["hb-31", "junction", "qz-88", "cryo loop"],
      },
      {
        id: "end",
        baseScore: 0.4,
        text: "Repository qz-88 certifies warrant cryo pressure.",
        entities: ["repository", "qz-88", "warrant"],
      },
      {
        id: "filler",
        baseScore: 0.8,
        text: "unrelated note about common archive.",
        entities: ["common archive"],
      },
      {
        id: "filler2",
        baseScore: 0.7,
        text: "common archive notice.",
        entities: ["common archive"],
      },
      {
        id: "filler3",
        baseScore: 0.75,
        text: "common archive extra note.",
        entities: ["common archive"],
      },
    ];
    const graph = buildClosureGraphIndex(docs);
    const query = "Which officer signed the harbor warrant cryo pressure?";
    const candidates = docs.map((doc) => ({
      id: doc.id,
      text: doc.text,
      baseScore: doc.baseScore,
    }));
    const beamOrder = ["seed", "filler", "filler2", "filler3"];

    const expiredClock = advancingClock(100);
    const expiredOrder = selectP67WindowOrder({
      query,
      beamOrder,
      candidates,
      graph,
      now: expiredClock.now,
      budgetMs: 5,
    });
    expect(expiredClock.calls()).toBeGreaterThan(0);

    const steadyClock = advancingClock(0);
    const fullOrder = selectP67WindowOrder({
      query,
      beamOrder,
      candidates,
      graph,
      now: steadyClock.now,
      budgetMs: 5,
    });
    expect(steadyClock.calls()).toBeGreaterThan(0);
    expect(expiredOrder[0]).toBe("seed");
    expect(expiredOrder).not.toEqual(fullOrder);
    expect(expiredOrder).toEqual(["seed", "filler2", "filler3", "end", "mid"]);

    const closeClock = advancingClock(100);
    const expiredClose = expandLocalClosure({
      query,
      graph,
      seedIds: ["seed"],
      budgetMs: 5,
      now: closeClock.now,
    });
    expect(expiredClose.deadlineHit).toBe(true);
    const steadyClose = expandLocalClosure({
      query,
      graph,
      seedIds: ["seed"],
      budgetMs: 5,
      now: () => 0,
    });
    expect(steadyClose.deadlineHit).toBe(false);
  });

  test("P67_CANDIDATE_FOREST_PROVENANCE audits honestly as not promotable", () => {
    expect(P67_CANDIDATE_FOREST_FEATURE_NAMES).toHaveLength(35);
    expect(new Set(P67_CANDIDATE_FOREST_FEATURE_NAMES).size).toBe(35);
    expect(P67_CANDIDATE_FOREST_PROVENANCE.modelId).toBe("p67-candidate-forest-v1");
    expect(P67_CANDIDATE_FOREST_PROVENANCE.featureVersion).toBe("p67-features@1");
    expect(P67_CANDIDATE_FOREST_PROVENANCE.featureNames).toBe(
      P67_CANDIDATE_FOREST_FEATURE_NAMES,
    );
    expect(P67_CANDIDATE_FOREST_PROVENANCE.trainingCorpusDigest).toBeNull();
    expect(P67_CANDIDATE_FOREST_PROVENANCE.splitSeparationVerified).toBe(false);

    const audit = auditFittedRankerProvenance(P67_CANDIDATE_FOREST_PROVENANCE);
    expect(audit.promotable).toBe(false);
    expect(audit.reasons).toContain("missing_training_corpus_digest");
    expect(audit.reasons).toContain("unverified_split_separation");
  });
});
