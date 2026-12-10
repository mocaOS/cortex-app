/**
 * Gold-chain connectivity & typed-path reachability (Wave 28 L1).
 *
 * Every measurement here is over synthetic slices whose entity bridges are
 * fully known, plus one live `CortexEngine` scope. The positive control is
 * explicit: a 2-hop and a 3-hop chain must score a complete-chain rate of 1.0
 * and a fully disconnected chain must score 0.0, so a green run cannot come
 * from a metric that always says "connected".
 */

import { describe, expect, test } from "bun:test";

import { CortexEngine, generateKeypair, type PrincipalKeypair } from "@mocaos/cortex-core";

import {
  buildAutoEntityConnectivityGraph,
  extractConnectivityGraphFromEngine,
  formatConnectivityReport,
  measureGoldChainConnectivity,
  matchQuerySeedDocuments,
  type ConnectivityDocument,
  type ConnectivityEdge,
} from "../src/connectivity.ts";

/* ------------------------------------------------------------- fixtures */

const BRIDGE_WORDS = ["One", "Two", "Three", "Four", "Five", "Six"] as const;

/**
 * A linear gold chain: `d0` is the seed passage, `d1..dN` the required hops.
 * Each document shares exactly one title entity with its neighbour, so the
 * extractor can only build a path of `hops` edges.
 */
function chainDocs(hops: number): ConnectivityDocument[] {
  const docs: ConnectivityDocument[] = [
    {
      id: "d0",
      title: "Seed Node",
      text: "Seed Node opens the chain and mentions Bridge One.",
    },
  ];
  for (let index = 1; index <= hops; index += 1) {
    const word = BRIDGE_WORDS[index - 1] as string;
    const next =
      index < hops ? ` and mentions Bridge ${BRIDGE_WORDS[index] as string}` : "";
    docs.push({
      id: `d${index}`,
      title: `Bridge ${word}`,
      text: `Bridge ${word} holds hop ${index}${next}.`,
    });
  }
  return docs;
}

function chainQuery(requiredCount: number, hopDepth?: number) {
  const required = Array.from({ length: requiredCount }, (_, index) => `d${index + 1}`);
  return hopDepth === undefined
    ? { id: `q:${requiredCount}`, query: "What does Seed Node open?", required }
    : { id: `q:${requiredCount}:${hopDepth}`, query: "What does Seed Node open?", required, hopDepth };
}

function tableExists(engine: CortexEngine, name: string): boolean {
  const row = engine.db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get<{ present: number }>(name);
  return row !== undefined && row !== null;
}

/* ------------------------------------------------------ auto-entity builder */

describe("buildAutoEntityConnectivityGraph", () => {
  test("builds doc↔entity incidence and doc↔doc auto bridges", () => {
    const graph = buildAutoEntityConnectivityGraph(chainDocs(2));

    expect(graph.docEntities.get("d0")?.has("seed node")).toBe(true);
    expect(graph.docEntities.get("d1")?.has("bridge one")).toBe(true);
    expect(graph.docEntities.get("d1")?.has("bridge two")).toBe(true);
    expect(graph.docEntities.get("d2")?.has("bridge two")).toBe(true);
    expect(graph.entityDocuments.get("bridge one")).toEqual(new Set(["d0", "d1"]));
    expect(graph.entityDisplayNames.get("bridge one")).toBe("Bridge One");

    expect(graph.edges).toEqual([
      { srcDocId: "d0", dstDocId: "d1", bridgeKey: "bridge one", kind: "auto_entity" },
      { srcDocId: "d1", dstDocId: "d2", bridgeKey: "bridge two", kind: "auto_entity" },
    ]);
  });

  test("is deterministic across builds and normalizes query seed matching", () => {
    const first = buildAutoEntityConnectivityGraph(chainDocs(3));
    const second = buildAutoEntityConnectivityGraph(chainDocs(3));
    expect(first.edges).toEqual(second.edges);
    expect([...first.entityDocuments.entries()]).toEqual([...second.entityDocuments.entries()]);

    expect(matchQuerySeedDocuments("What does Seed Node open?", first.entityDocuments)).toEqual([
      "d0",
    ]);
    // Punctuation/case never hide a name, and a substring of a longer word
    // never invents one ("seed nodes" is not "seed node").
    expect(matchQuerySeedDocuments("SEED NODE?", first.entityDocuments)).toEqual(["d0"]);
    expect(matchQuerySeedDocuments("seed nodes", first.entityDocuments)).toEqual([]);
    expect(matchQuerySeedDocuments("", first.entityDocuments)).toEqual([]);
  });
});

/* ------------------------------------------------------------- measurement */

describe("measureGoldChainConnectivity", () => {
  test("positive control: a 2-hop chain is complete", () => {
    const report = measureGoldChainConnectivity({
      suiteId: "synthetic",
      docs: chainDocs(2),
      queries: [chainQuery(2)],
    });

    expect(report.totalQueries).toBe(1);
    expect(report.completeChainRate).toBe(1);
    expect(report.typedPathRate).toBe(0);
    expect(report.missingSeedRate).toBe(0);
    expect(report.meanRequiredCoverage).toBe(1);
    expect(report.perQuery[0]).toMatchObject({
      queryId: "q:2",
      hopDepth: 2,
      requiredCount: 2,
      seedConnected: true,
      chainConnected: true,
      typedPathReachable: false,
      reachableRequiredCount: 2,
      missingSeed: false,
      shortestSpanHops: 2,
    });
  });

  test("positive control: a 3-hop chain is complete", () => {
    const report = measureGoldChainConnectivity({
      suiteId: "synthetic",
      docs: chainDocs(3),
      queries: [chainQuery(3)],
    });
    expect(report.completeChainRate).toBe(1);
    expect(report.perQuery[0]?.shortestSpanHops).toBe(3);
    expect(report.perQuery[0]?.reachableRequiredCount).toBe(3);
    expect(report.byDepth.map((depth) => depth.hopDepth)).toEqual([3]);
  });

  test("negative control: a disconnected gold chain scores zero", () => {
    const docs = [
      ...chainDocs(2),
      { id: "island", title: "Island Quartz", text: "Island Quartz shares nothing with the chain." },
    ];
    const report = measureGoldChainConnectivity({
      suiteId: "synthetic",
      docs,
      queries: [{ id: "q:split", query: "What does Seed Node open?", required: ["d1", "island"] }],
    });

    expect(report.completeChainRate).toBe(0);
    expect(report.perQuery[0]).toMatchObject({
      seedConnected: true,
      chainConnected: false,
      reachableRequiredCount: 1,
      shortestSpanHops: null,
    });
    expect(report.meanRequiredCoverage).toBe(0.5);

    const fullySplit = measureGoldChainConnectivity({
      suiteId: "synthetic",
      docs,
      queries: [
        { id: "q:island", query: "What is Island Quartz?", required: ["island"] },
      ],
    });
    // A seed that is not connected to any baseline entity still reaches the
    // island passage itself, so the report must say "seed found" and "one
    // component", not fabricate a chain.
    expect(fullySplit.perQuery[0]?.missingSeed).toBe(false);
    expect(fullySplit.perQuery[0]?.chainConnected).toBe(true);
    expect(fullySplit.perQuery[0]?.shortestSpanHops).toBe(0);
  });

  test("flags a query whose entity is absent from the corpus", () => {
    const report = measureGoldChainConnectivity({
      suiteId: "synthetic",
      docs: chainDocs(2),
      queries: [
        { id: "q:missing", query: "Who founded Zephyr Consortium?", required: ["d1"] },
      ],
    });
    expect(report.missingSeedRate).toBe(1);
    expect(report.completeChainRate).toBe(0);
    expect(report.typedPathRate).toBe(0);
    expect(report.meanRequiredCoverage).toBe(0);
    expect(report.perQuery[0]).toMatchObject({
      missingSeed: true,
      seedConnected: false,
      chainConnected: false,
      typedPathReachable: false,
      reachableRequiredCount: 0,
      shortestSpanHops: null,
    });
  });

  test("enforces the hop budget without hiding the unbounded chain span", () => {
    const report = measureGoldChainConnectivity({
      suiteId: "synthetic",
      docs: chainDocs(5),
      queries: [{ id: "q:tight", query: "What does Seed Node open?", required: ["d1", "d2", "d3", "d4", "d5"], hopDepth: 1 }],
    });
    const outcome = report.perQuery[0];
    expect(outcome?.hopDepth).toBe(1);
    // max(hopDepth + 1, 4) = 4 hops: d5 sits one hop outside the budget.
    expect(outcome?.reachableRequiredCount).toBe(4);
    expect(outcome?.chainConnected).toBe(false);
    expect(outcome?.shortestSpanHops).toBe(5);
    expect(report.completeChainRate).toBe(0);
    expect(report.meanRequiredCoverage).toBeCloseTo(4 / 5, 12);
  });
});

/* --------------------------------------------------------- typed-path split */

describe("typed-path reachability", () => {
  const docs = chainDocs(1);
  const query = { id: "q:pair", query: "What does Seed Node open?", required: ["d0", "d1"], hopDepth: 2 };

  function reportWith(extraEdges: ConnectivityEdge[]) {
    return measureGoldChainConnectivity({
      suiteId: "typed",
      docs,
      queries: [query],
      extraEdges,
    });
  }

  test("an auto_entity bridge connects the chain but is not a typed path", () => {
    const report = reportWith([]);
    expect(report.perQuery[0]?.chainConnected).toBe(true);
    expect(report.perQuery[0]?.typedPathReachable).toBe(false);
    expect(report.completeChainRate).toBe(1);
    expect(report.typedPathRate).toBe(0);
  });

  test("a typed_relation makes the same chain typed-reachable", () => {
    const report = reportWith([
      { srcDocId: "d0", dstDocId: "d1", bridgeKey: "owns", kind: "typed_relation" },
    ]);
    expect(report.perQuery[0]?.chainConnected).toBe(true);
    expect(report.perQuery[0]?.typedPathReachable).toBe(true);
    expect(report.typedPathRate).toBe(1);
  });

  test("an evidence_link makes the same chain typed-reachable", () => {
    const report = reportWith([
      { srcDocId: "d0", dstDocId: "d1", bridgeKey: "quote", kind: "evidence_link" },
    ]);
    expect(report.typedPathRate).toBe(1);
  });

  test("explicit/primary mentions are typed; incidental mentions are not", () => {
    const incidental = reportWith([
      {
        srcDocId: "d0",
        dstDocId: "d1",
        bridgeKey: "seed node",
        kind: "subject_mention",
        mentionClasses: ["incidental"],
      },
    ]);
    expect(incidental.perQuery[0]?.chainConnected).toBe(true);
    expect(incidental.perQuery[0]?.typedPathReachable).toBe(false);

    for (const mentionClass of ["explicit", "primary"]) {
      const typed = reportWith([
        {
          srcDocId: "d0",
          dstDocId: "d1",
          bridgeKey: "seed node",
          kind: "subject_mention",
          mentionClasses: [mentionClass],
        },
      ]);
      expect(typed.perQuery[0]?.typedPathReachable).toBe(true);
    }
  });
});

/* --------------------------------------------------- depth grouping + md */

describe("byDepth grouping and Markdown rendering", () => {
  const docs = chainDocs(4);
  const queries = [
    chainQuery(2, 2),
    chainQuery(3, 3),
    chainQuery(4, 4),
  ];
  const report = measureGoldChainConnectivity({ suiteId: "ladder", docs, queries });

  test("groups outcomes by hop depth in ascending order", () => {
    expect(report.byDepth.map((depth) => depth.hopDepth)).toEqual([2, 3, 4]);
    expect(report.byDepth.map((depth) => depth.queries)).toEqual([1, 1, 1]);
    for (const depth of report.byDepth) {
      expect(depth.completeChainRate).toBe(1);
      expect(depth.typedPathRate).toBe(0);
      expect(depth.missingSeedRate).toBe(0);
      expect(depth.meanRequiredCoverage).toBe(1);
    }
    expect(report.perQuery.map((outcome) => outcome.shortestSpanHops)).toEqual([2, 3, 4]);
  });

  test("renders a deterministic GitHub-flavored report", () => {
    const markdown = formatConnectivityReport([report]);
    const lines = markdown.split("\n");
    expect(lines[0]).toBe("### Gold-chain connectivity");
    expect(markdown).toContain(
      "| Suite | Queries | Complete chain | Typed path | Missing seed | Required coverage |",
    );
    expect(markdown).toContain("| --- | ---: | ---: | ---: | ---: | ---: |");
    expect(markdown).toContain("| ladder | 3 | 1.000 | 0.000 | 0.000 | 1.000 |");
    expect(markdown).toContain("#### By hop depth");
    expect(markdown).toContain(
      "| Suite | Hop depth | Queries | Complete chain | Typed path | Missing seed | Required coverage |",
    );
    expect(markdown).toContain("| ladder | 2 | 1 | 1.000 | 0.000 | 0.000 | 1.000 |");
    expect(markdown).toContain("| ladder | 3 | 1 | 1.000 | 0.000 | 0.000 | 1.000 |");
    expect(markdown).toContain("| ladder | 4 | 1 | 1.000 | 0.000 | 0.000 | 1.000 |");

    // Each table's data rows have exactly its header's column count.
    const depthHeading = lines.indexOf("#### By hop depth");
    const overallRows = lines.slice(2, depthHeading).filter((entry) => entry.startsWith("| "));
    const overallWidth = (overallRows[0] as string).split("|").length;
    for (const line of overallRows) {
      expect(line.split("|").length).toBe(overallWidth);
    }
    const depthRows = lines.slice(depthHeading + 2).filter((entry) => entry.startsWith("| "));
    const depthWidth = (depthRows[0] as string).split("|").length;
    for (const line of depthRows) {
      expect(line.split("|").length).toBe(depthWidth);
    }
    expect(formatConnectivityReport([report])).toBe(markdown);
  });

  test("renders missing-seed and empty-report rows honestly", () => {
    const missing = measureGoldChainConnectivity({
      suiteId: "missing",
      docs: chainDocs(2),
      queries: [{ id: "q:missing", query: "Who founded Zephyr Consortium?", required: ["d1"] }],
    });
    const markdown = formatConnectivityReport([missing]);
    expect(markdown).toContain("| missing | 1 | 0.000 | 0.000 | 1.000 | 0.000 |");

    const empty = formatConnectivityReport([]);
    expect(empty).toContain("### Gold-chain connectivity");
    expect(empty).toContain("_No connectivity reports._");
    expect(empty).not.toContain("| Suite |");
  });
});

/* ----------------------------------------------------------- live engine */

describe("extractConnectivityGraphFromEngine", () => {
  async function seedEngine(): Promise<{
    engine: CortexEngine;
    human: PrincipalKeypair;
    scopeId: string;
    evidenceIds: string[];
  }> {
    const engine = new CortexEngine();
    const human = generateKeypair("human:w28-connectivity", "human");
    engine.registerPrincipal(human);
    const scope = engine.createScope({ name: "w28-connectivity", kind: "private" }, human);
    const batch = await engine.recordEvidenceBatch(
      [
        [
          "# Aurora Ledger",
          "Aurora Ledger settles batches for Harbor Lease.",
        ].join("\n"),
        [
          "# Harbor Lease",
          "Harbor Lease holds the escrow account for Foundry Quartz.",
        ].join("\n"),
        [
          "# Foundry Quartz",
          "Foundry Quartz mints the quarterly telemetry receipts.",
        ].join("\n"),
      ].map((content) => ({
        scopeId: scope.id,
        content,
        sourceClass: "test",
        assertedBy: human.principalId,
        cryptoShred: false,
      })),
      human,
    );
    expect(batch.records.length).toBe(3);
    // Promote the derived auto-entity layer into the visible graph, then add
    // one curated (typed) relation between two of the passages.
    expect(engine.promoteAutoGraph(scope.id).entities).toBeGreaterThan(0);
    await engine.assertBelief(
      {
        scopeId: scope.id,
        kind: "fact",
        claimKey: "aurora-owns-harbor",
        content: "Aurora Ledger owns Harbor Lease.",
        derivedFrom: [batch.records[0]?.id as string, batch.records[1]?.id as string],
        entities: ["Aurora Ledger", "Harbor Lease"],
        relations: [{ from: "Aurora Ledger", predicate: "owns", to: "Harbor Lease" }],
      },
      human,
    );
    return {
      engine,
      human,
      scopeId: scope.id,
      evidenceIds: batch.records.map((record) => record.id),
    };
  }

  test("runs unchanged on a pre-Wave-28 schema without the optional tables", async () => {
    const { engine, scopeId } = await seedEngine();
    try {
      engine.db.exec(
        "DROP TABLE IF EXISTS subject_mentions; DROP TABLE IF EXISTS evidence_links;",
      );
      const graph = extractConnectivityGraphFromEngine(engine, scopeId);
      expect(graph.tables.subjectMentions).toBe(false);
      expect(graph.tables.evidenceLinks).toBe(false);
      expect(graph.tables.autoEntityLinks).toBe(true);
      expect(graph.edges.some((edge) => edge.kind === "auto_entity")).toBe(true);
      expect(graph.typedEdges.some((edge) => edge.kind === "typed_relation")).toBe(true);
    } finally {
      engine.close();
    }
  });

  test("reads recorded evidence, the promoted auto graph and a curated relation", async () => {
    const { engine, scopeId, evidenceIds } = await seedEngine();
    try {
      const graph = extractConnectivityGraphFromEngine(engine, scopeId);
      const [auroraDoc, harborDoc, quartzDoc] = evidenceIds as [string, string, string];

      // Every live table the reader expects is reported truthfully.
      expect(graph.tables.autoEntityLinks).toBe(true);
      expect(graph.tables.entityLinks).toBe(true);
      expect(graph.tables.relations).toBe(true);
      expect(graph.tables.subjectMentions).toBe(tableExists(engine, "subject_mentions"));
      expect(graph.tables.evidenceLinks).toBe(tableExists(engine, "evidence_links"));
      expect(graph.scopeId).toBe(scopeId);

      for (const id of evidenceIds) expect(graph.documentIds).toContain(id);
      expect(graph.docEntities.get(auroraDoc)?.has("aurora ledger")).toBe(true);
      expect(graph.docEntities.get(harborDoc)?.has("harbor lease")).toBe(true);

      // The derived layer supplies the auto bridge between the two passages.
      expect(
        graph.edges.some(
          (edge) =>
            edge.kind === "auto_entity" &&
            edge.bridgeKey === "harbor lease" &&
            [edge.srcDocId, edge.dstDocId].sort().join("|") ===
              [auroraDoc, harborDoc].sort().join("|"),
        ),
      ).toBe(true);

      // The Auto-KG co_occurs relation promotion wrote stays derived; only the
      // curated `owns` predicate becomes a typed edge, and it lands exactly on
      // the evidence pair.
      const typedRelation = graph.typedEdges.find(
        (edge) => edge.kind === "typed_relation" && edge.bridgeKey === "owns",
      );
      expect(typedRelation).toBeDefined();
      expect([typedRelation?.srcDocId, typedRelation?.dstDocId].sort()).toEqual(
        [auroraDoc, harborDoc].sort(),
      );
      for (const edge of graph.typedEdges) {
        expect(edge.kind === "auto_entity").toBe(false);
      }
      expect(
        graph.edges.some(
          (edge) => edge.kind === "auto_entity" && edge.bridgeKey === "co_occurs",
        ),
      ).toBe(false);
      expect(
        graph.typedEdges.every(
          (edge) => edge.bridgeKey !== "co_occurs",
        ),
      ).toBe(true);

      // Measuring the engine-built graph: the auto layer completes both
      // chains; only the curated passage pair is typed-reachable.
      const report = measureGoldChainConnectivity({
        suiteId: "live",
        docs: [],
        queries: [
          {
            id: "q:aurora",
            query: "What does Aurora Ledger own?",
            required: [auroraDoc, harborDoc],
            hopDepth: 2,
          },
          {
            id: "q:quartz",
            query: "Who holds the Harbor Lease escrow?",
            required: [harborDoc, quartzDoc],
            hopDepth: 2,
          },
        ],
        extraEdges: graph.typedEdges,
        docEntities: graph.docEntities,
      });

      expect(report.completeChainRate).toBe(1);
      expect(report.typedPathRate).toBe(0.5);
      expect(report.missingSeedRate).toBe(0);
      expect(report.perQuery[0]).toMatchObject({
        chainConnected: true,
        typedPathReachable: true,
        shortestSpanHops: 1,
      });
      expect(report.perQuery[1]).toMatchObject({
        chainConnected: true,
        typedPathReachable: false,
      });
    } finally {
      engine.close();
    }
  });
});
