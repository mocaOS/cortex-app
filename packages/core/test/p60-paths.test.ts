/**
 * Wave 60 (Spec 24 §§2, 7 & OB-14) — bounded evidence paths, trust hierarchy
 * and relevance-guided multi-hop bridge expansion.
 */

import { describe, expect, test } from "bun:test";

import type { EvidenceLocator } from "../src/evidence-locator.ts";
import {
  DEFAULT_MIN_GRAPH_NODES,
  DEFAULT_MIN_MENTION_COVERAGE,
  EDGE_CLASS_TRUST,
  GRAPH_INFERENCE_GRANTS_AUTHORITY,
  OB14_PPR_DAMPING,
  OB14_PPR_MAX_ITERATIONS,
  OB14_PPR_TOLERANCE,
  assessGraphStarvation,
  classifyEvidenceEdgeClass,
  computeBoundedEvidencePpr,
  expandMultiHopEvidenceSeeds,
  findBoundedEvidencePaths,
  hubDegreePenalty,
  resolveOb14PprSettings,
  type EvidenceGraphEdge,
  type EvidenceGraphInput,
  type EvidencePath,
} from "../src/p60-evidence-paths.ts";

function locator(document: string, line = 1): EvidenceLocator {
  return {
    kind: "lines",
    sourceUri: `${document}.ts`,
    headingPath: ["Source", document],
    startLine: line,
    endLine: line + 2,
  };
}

function graphEdge(
  from: string,
  predicate: string,
  to: string,
  evidenceId: string,
  overrides: Partial<EvidenceGraphEdge> = {},
): EvidenceGraphEdge {
  return {
    from,
    predicate,
    to,
    evidenceId,
    locator: locator(evidenceId),
    quote: `quote ${evidenceId}: ${from} ${predicate} ${to}`,
    ...overrides,
  };
}

function lineGraph(
  nodeCount: number,
  prefix: string,
  predicate = "PART_OF",
): EvidenceGraphInput {
  const nodes = Array.from({ length: nodeCount }, (_, i) => ({ id: `${prefix}${i}` }));
  const edges: EvidenceGraphEdge[] = [];
  for (let i = 0; i < nodeCount - 1; i += 1) {
    edges.push(
      graphEdge(
        `${prefix}${i}`,
        predicate,
        `${prefix}${i + 1}`,
        `ev:${prefix}:${i}`,
      ),
    );
  }
  return { nodes, edges };
}

function assertFullCitation(edge: EvidencePath["edges"][number]): void {
  expect(typeof edge.from).toBe("string");
  expect(edge.from.length).toBeGreaterThan(0);
  expect(typeof edge.predicate).toBe("string");
  expect(edge.predicate.length).toBeGreaterThan(0);
  expect(typeof edge.to).toBe("string");
  expect(edge.to.length).toBeGreaterThan(0);
  expect(typeof edge.edgeClass).toBe("string");
  expect(typeof edge.evidenceId).toBe("string");
  expect(edge.evidenceId.length).toBeGreaterThan(0);
  expect(edge.locator).toBeDefined();
  expect(typeof edge.locator.kind).toBe("string");
  expect(edge.locator.kind.length).toBeGreaterThan(0);
  expect(typeof edge.quote).toBe("string");
  expect(edge.quote.length).toBeGreaterThan(0);
}

describe("4-hop hidden bridge recovery and cited proof paths", () => {
  const chainNodes = ["seed:A", "bridge:B", "bridge:C", "bridge:D", "target:E"];
  const chainEdges = [
    graphEdge("seed:A", "DEFINES", "bridge:B", "ev:h1"),
    graphEdge("bridge:B", "CALLS", "bridge:C", "ev:h2"),
    graphEdge("bridge:C", "IMPORTS", "bridge:D", "ev:h3"),
    graphEdge("bridge:D", "PART_OF", "target:E", "ev:h4"),
  ];
  const graph: EvidenceGraphInput = {
    nodes: chainNodes.map((id) => ({ id })),
    edges: [
      ...chainEdges,
      // A tempting direct shortcut with no retained quote must never be cited.
      graphEdge("seed:A", "CALLS", "target:E", "ev:uncited", { quote: "" }),
    ],
  };

  test("recovers all intermediate and terminal evidence ids with ordered cited edges", () => {
    const result = expandMultiHopEvidenceSeeds(graph, ["seed:A"], {
      maxHops: 4,
      query: "quantum flux",
      minGraphNodes: 1,
      mentionCoverage: 1,
    });

    expect(result.stats.maxHopsApplied).toBe(4);
    expect(result.stats.skippedUncitedEdges).toBe(1);
    expect(result.evidenceIds).toEqual(["ev:h1", "ev:h2", "ev:h3", "ev:h4"]);
    expect(result.intermediateEvidenceIds).toEqual(["ev:h1", "ev:h2", "ev:h3"]);
    expect(result.terminalEvidenceIds).toEqual(["ev:h4"]);

    const terminal = result.paths.find((path) => path.terminalEvidenceId === "ev:h4");
    expect(terminal).toBeDefined();
    expect(terminal?.hops).toBe(4);
    expect(terminal?.hidden).toBe(true);
    expect(terminal?.nodes).toEqual(chainNodes);
    expect(terminal?.edges.map((edge) => edge.evidenceId)).toEqual([
      "ev:h1",
      "ev:h2",
      "ev:h3",
      "ev:h4",
    ]);
    expect(terminal?.edges.map((edge) => edge.edgeClass)).toEqual([
      "typed_code",
      "typed_code",
      "typed_code",
      "typed_ontology",
    ]);
    expect(terminal?.lexicalOverlap).toBe(false);
    expect(terminal?.grantsAuthority).toBe(false);
    for (const edge of terminal?.edges ?? []) assertFullCitation(edge);
  });

  test("accepts a seed evidence id as well as a seed entity id", () => {
    const result = expandMultiHopEvidenceSeeds(graph, ["ev:h1"], {
      maxHops: 4,
      minGraphNodes: 1,
      mentionCoverage: 1,
    });
    expect(result.evidenceIds).toContain("ev:h2");
    expect(result.evidenceIds).toContain("ev:h4");
    const seedPath = result.paths.find((path) => path.terminalEvidenceId === "ev:h1");
    expect(seedPath?.hidden).toBe(false);
    const terminalPath = result.paths.find((path) => path.terminalEvidenceId === "ev:h4");
    expect(terminalPath?.hidden).toBe(true);
    expect(terminalPath?.nodes).toEqual(["bridge:B", "bridge:C", "bridge:D", "target:E"]);
    expect(terminalPath?.edges.map((edge) => edge.evidenceId)).toEqual([
      "ev:h2",
      "ev:h3",
      "ev:h4",
    ]);
  });

  test("findBoundedEvidencePaths returns shortest and highest-support 4-hop proof; 3 hops cannot reach", () => {
    const found = findBoundedEvidencePaths(graph, {
      from: "seed:A",
      to: "target:E",
      maxHops: 4,
      minGraphNodes: 1,
      mentionCoverage: 1,
    });

    expect(found.stats.skippedUncitedEdges).toBe(1);
    expect(found.shortestPath).not.toBeNull();
    expect(found.shortestPath?.hops).toBe(4);
    expect(found.shortestPath?.nodes).toEqual(chainNodes);
    expect(found.shortestPath?.edges.map((edge) => edge.evidenceId)).toEqual([
      "ev:h1",
      "ev:h2",
      "ev:h3",
      "ev:h4",
    ]);
    expect(found.highestSupportPaths[0]?.evidenceIds).toEqual([
      "ev:h1",
      "ev:h2",
      "ev:h3",
      "ev:h4",
    ]);
    expect(found.paths[0]?.hops).toBe(4);
    for (const path of found.paths) {
      for (const edge of path.edges) assertFullCitation(edge);
    }

    const threeHops = findBoundedEvidencePaths(graph, {
      from: "seed:A",
      to: "target:E",
      maxHops: 3,
      minGraphNodes: 1,
      mentionCoverage: 1,
    });
    expect(threeHops.shortestPath).toBeNull();
    expect(threeHops.highestSupportPaths).toEqual([]);
  });
});

describe("OB-14 PPR invariants and graph_starved guard", () => {
  test("defaults pin damping 0.5, tolerance 1e-6, iteration cap and deterministic tie-break", () => {
    expect(OB14_PPR_DAMPING).toBe(0.5);
    expect(OB14_PPR_TOLERANCE).toBe(1e-6);
    expect(OB14_PPR_MAX_ITERATIONS).toBe(30);
    expect(resolveOb14PprSettings({})).toEqual({
      damping: 0.5,
      tolerance: 1e-6,
      maxIterations: 30,
    });
    expect(resolveOb14PprSettings({ damping: 0.85 }).damping).toBe(0.85);
  });

  test("graph_starved triggers on sparse node counts (<64) for PPR, paths and expansion", () => {
    expect(DEFAULT_MIN_GRAPH_NODES).toBe(64);
    expect(DEFAULT_MIN_MENTION_COVERAGE).toBe(0.05);
    const sparse = lineGraph(5, "n");

    const assessment = assessGraphStarvation(sparse);
    expect(assessment.starved).toBe(true);
    expect(assessment.pprSkipped).toBe("graph_starved");
    expect(assessment.starvedReasons).toEqual(["node_count"]);
    expect(assessment.nodeCount).toBe(5);

    const ppr = computeBoundedEvidencePpr(sparse, ["n0"]);
    expect(ppr.pprSkipped).toBe("graph_starved");
    expect(ppr.graphStarved).toBe(true);
    expect(ppr.scores.size).toBe(0);
    expect(ppr.ranked).toEqual([]);
    expect(ppr.iterations).toBe(0);
    expect(ppr.converged).toBe(true);
    expect(ppr.damping).toBe(0.5);
    expect(ppr.grantsAuthority).toBe(false);

    const paths = findBoundedEvidencePaths(sparse, {
      from: "n0",
      to: "n4",
      maxHops: 4,
    });
    expect(paths.pprSkipped).toBe("graph_starved");
    expect(paths.ppr.pprSkipped).toBe("graph_starved");
    expect(paths.graphStarved).toBe(true);
    // PPR is skipped, but bounded proof paths still work structurally.
    expect(paths.shortestPath?.hops).toBe(4);

    const expanded = expandMultiHopEvidenceSeeds(sparse, ["n0"], { maxHops: 4 });
    expect(expanded.pprSkipped).toBe("graph_starved");
    expect(expanded.ppr.pprSkipped).toBe("graph_starved");
    expect(expanded.evidenceIds.length).toBeGreaterThan(0);
  });

  test("graph_starved triggers on <5% mention coverage and honors the exact 64 / 5% boundary", () => {
    expect(DEFAULT_MIN_GRAPH_NODES).toBe(64);
    expect(DEFAULT_MIN_MENTION_COVERAGE).toBe(0.05);
    const graph = lineGraph(64, "m");

    const lowCoverage = assessGraphStarvation(graph, {
      evidenceCount: 100,
      mentionCoveredEvidenceCount: 4,
    });
    expect(lowCoverage.nodeCount).toBe(64);
    expect(lowCoverage.mentionCoverage).toBeCloseTo(0.04, 12);
    expect(lowCoverage.starved).toBe(true);
    expect(lowCoverage.pprSkipped).toBe("graph_starved");
    expect(lowCoverage.starvedReasons).toEqual(["mention_coverage"]);

    const explicitLow = assessGraphStarvation(graph, { mentionCoverage: 0.049 });
    expect(explicitLow.starved).toBe(true);
    expect(explicitLow.starvedReasons).toEqual(["mention_coverage"]);

    const pprLow = computeBoundedEvidencePpr(graph, ["m0"], {
      evidenceCount: 100,
      mentionCoveredEvidenceCount: 4,
    });
    expect(pprLow.pprSkipped).toBe("graph_starved");
    expect(pprLow.iterations).toBe(0);
    expect(pprLow.scores.size).toBe(0);

    const boundary = assessGraphStarvation(graph, { mentionCoverage: 0.05 });
    expect(boundary.starved).toBe(false);
    expect(boundary.pprSkipped).toBeUndefined();
    expect(boundary.starvedReasons).toEqual([]);

    const sixtyThree = assessGraphStarvation(lineGraph(63, "s"), { mentionCoverage: 0.05 });
    expect(sixtyThree.starved).toBe(true);
    expect(sixtyThree.starvedReasons).toEqual(["node_count"]);

    const pprHealthy = computeBoundedEvidencePpr(graph, ["m0"], { mentionCoverage: 0.05 });
    expect(pprHealthy.pprSkipped).toBeUndefined();
    expect(pprHealthy.graphStarved).toBe(false);
    expect(pprHealthy.scores.size).toBe(64);
    expect(pprHealthy.iterations).toBeLessThanOrEqual(30);
    expect(pprHealthy.damping).toBe(0.5);
    expect(pprHealthy.tolerance).toBe(1e-6);
    expect(pprHealthy.maxIterations).toBe(30);
    expect(pprHealthy.grantsAuthority).toBe(false);
  });

  test("damping is configurable for ablations and iteration cap is enforced", () => {
    const line = lineGraph(5, "p");
    const base = { minGraphNodes: 1, mentionCoverage: 1 };

    const defaults = computeBoundedEvidencePpr(line, ["p0"], base);
    const ablation = computeBoundedEvidencePpr(line, ["p0"], {
      ...base,
      damping: 0.85,
    });
    expect(defaults.damping).toBe(0.5);
    expect(ablation.damping).toBe(0.85);
    expect(ablation.scores.get("p4") ?? 0).toBeGreaterThan(defaults.scores.get("p4") ?? 0);

    const capped = computeBoundedEvidencePpr(line, ["p0"], {
      ...base,
      maxIterations: 1,
    });
    expect(capped.iterations).toBe(1);
    expect(capped.converged).toBe(false);
    expect(capped.maxIterations).toBe(1);
  });

  test("ties break by node id and are byte-identical across input edge order", () => {
    const base = { minGraphNodes: 1, mentionCoverage: 1 };
    const edges = [
      graphEdge("s", "PART_OF", "a", "ev:a"),
      graphEdge("s", "PART_OF", "b", "ev:b"),
      graphEdge("s", "PART_OF", "c", "ev:c"),
    ];
    const nodes = ["s", "a", "b", "c"].map((id) => ({ id }));
    const forward = computeBoundedEvidencePpr({ nodes, edges }, ["s"], base);
    const reversed = computeBoundedEvidencePpr(
      { nodes, edges: [...edges].reverse() },
      ["s"],
      base,
    );
    expect(JSON.stringify(forward.ranked)).toBe(JSON.stringify(reversed.ranked));
    expect(forward.ranked.filter((entry) => entry.id !== "s").map((entry) => entry.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(forward.ranked[1]?.score).toBeCloseTo(forward.ranked[2]?.score ?? 0, 12);
  });
});

describe("hub-degree penalty and edge-class trust hierarchy", () => {
  test("popular unrelated hub is dampened and does not displace true 3-hop path", () => {
    expect(hubDegreePenalty(2)).toBe(1);
    expect(hubDegreePenalty(62)).toBeLessThan(hubDegreePenalty(20));
    expect(hubDegreePenalty(62)).toBeLessThan(0.2);

    const trueNodes = ["seed:A", "mid:1", "mid:2", "target:D"];
    const distractors = Array.from({ length: 60 }, (_, i) => `distractor:${i}`);
    const edges: EvidenceGraphEdge[] = [
      graphEdge("seed:A", "DEFINES", "mid:1", "ev:true:1"),
      graphEdge("mid:1", "PART_OF", "mid:2", "ev:true:2"),
      graphEdge("mid:2", "CALLS", "target:D", "ev:true:3"),
      graphEdge("seed:A", "co_occurs", "hub:generic", "ev:hub:seed"),
      graphEdge("hub:generic", "co_occurs", "target:D", "ev:hub:target"),
      ...distractors.map((distractor, i) =>
        graphEdge("hub:generic", "co_occurs", distractor, `ev:hub:${i}`),
      ),
    ];
    const graph: EvidenceGraphInput = {
      nodes: [...trueNodes, "hub:generic", ...distractors].map((id) => ({ id })),
      edges,
    };
    const options = {
      from: "seed:A",
      to: "target:D",
      maxHops: 4,
      maxFanout: 8,
      mentionCoverage: 1,
    };

    const defaultResult = findBoundedEvidencePaths(graph, options);
    expect(defaultResult.pprSkipped).toBeUndefined();
    expect(defaultResult.shortestPath?.nodes).toEqual(trueNodes);
    expect(defaultResult.highestSupportPaths[0]?.nodes).toEqual(trueNodes);
    expect(defaultResult.highestSupportPaths[0]?.hops).toBe(3);
    expect(defaultResult.highestSupportPaths[0]?.supportScore).toBeGreaterThan(0.5);
    expect(defaultResult.highestSupportPaths.every((path) => !path.nodes.includes("hub:generic"))).toBe(
      true,
    );

    // Even with the relative floor and hub fanout widened, the hub path exists
    // but ranks below the true typed chain.
    const unfiltered = findBoundedEvidencePaths(graph, {
      ...options,
      maxFanout: 80,
      maxPaths: 100,
      minRelativeSupport: 0,
    });
    const hubPath = unfiltered.highestSupportPaths.find((path) =>
      path.nodes.includes("hub:generic"),
    );
    expect(hubPath).toBeDefined();
    expect(hubPath?.supportScore).toBeLessThan(
      unfiltered.highestSupportPaths[0]?.supportScore ?? 0,
    );
    expect(unfiltered.highestSupportPaths[0]?.nodes).toEqual(trueNodes);
  });

  test("weak co-occurrence is labeled weak_cooccurrence and never promoted to explicit_decision_binding", () => {
    expect(classifyEvidenceEdgeClass("co_occurs")).toBe("weak_cooccurrence");
    expect(classifyEvidenceEdgeClass("related_to")).toBe("weak_cooccurrence");
    expect(classifyEvidenceEdgeClass("UNKNOWN_VERB")).toBe("weak_cooccurrence");
    expect(classifyEvidenceEdgeClass("co_occurs", "explicit_decision_binding")).toBe(
      "weak_cooccurrence",
    );
    expect(classifyEvidenceEdgeClass("DEFINES")).toBe("typed_code");
    expect(classifyEvidenceEdgeClass("FOUNDED")).toBe("typed_ontology");
    expect(classifyEvidenceEdgeClass("APPROVED_BY")).toBe("explicit_decision_binding");
    expect(classifyEvidenceEdgeClass("CUSTOM_LINK", "explicit_decision_binding")).toBe(
      "explicit_decision_binding",
    );
    expect(EDGE_CLASS_TRUST.explicit_decision_binding).toBeGreaterThan(
      EDGE_CLASS_TRUST.typed_code,
    );
    expect(EDGE_CLASS_TRUST.typed_code).toBeGreaterThan(EDGE_CLASS_TRUST.typed_ontology);
    expect(EDGE_CLASS_TRUST.typed_ontology).toBeGreaterThan(
      EDGE_CLASS_TRUST.weak_cooccurrence,
    );
    expect(GRAPH_INFERENCE_GRANTS_AUTHORITY).toBe(false);

    const mixed: EvidenceGraphInput = {
      nodes: [{ id: "symbol:x" }, { id: "rule:r" }, { id: "symbol:y" }],
      edges: [
        graphEdge("symbol:x", "APPROVED_BY", "rule:r", "ev:decision", {
          edgeClass: "explicit_decision_binding",
          locator: locator("decision"),
          quote: "legacy exporter may emit seconds under exception",
        }),
        // Claimed explicit by the producer, but the co-occurrence predicate
        // still forces weak_cooccurrence.
        graphEdge("rule:r", "co_occurs", "symbol:y", "ev:weak", {
          edgeClass: "explicit_decision_binding",
          locator: locator("weak"),
          quote: "mentioned in the same paragraph",
        }),
      ],
    };
    const mixedResult = findBoundedEvidencePaths(mixed, {
      from: "symbol:x",
      to: "symbol:y",
      maxHops: 2,
      minGraphNodes: 1,
      mentionCoverage: 1,
    });
    const mixedPath = mixedResult.shortestPath;
    expect(mixedPath).not.toBeNull();
    expect(mixedPath?.edges.map((edge) => edge.edgeClass)).toEqual([
      "explicit_decision_binding",
      "weak_cooccurrence",
    ]);
    expect(mixedPath?.edges[1]?.edgeClass).not.toBe("explicit_decision_binding");
    expect(mixedPath?.grantsAuthority).toBe(true);
    expect(mixedPath?.authorityEvidenceIds).toEqual(["ev:decision"]);
    for (const edge of mixedPath?.edges ?? []) assertFullCitation(edge);

    const weakOnly: EvidenceGraphInput = {
      nodes: [{ id: "rule:r" }, { id: "symbol:y" }],
      edges: [
        graphEdge("rule:r", "co_occurs", "symbol:y", "ev:weak", {
          edgeClass: "explicit_decision_binding",
        }),
      ],
    };
    const weakResult = findBoundedEvidencePaths(weakOnly, {
      from: "rule:r",
      to: "symbol:y",
      maxHops: 1,
      minGraphNodes: 1,
      mentionCoverage: 1,
    });
    expect(weakResult.shortestPath?.edges[0]?.edgeClass).toBe("weak_cooccurrence");
    expect(weakResult.shortestPath?.grantsAuthority).toBe(false);
    expect(weakResult.shortestPath?.authorityBasis).toBe("none");
    expect(weakResult.shortestPath?.authorityEvidenceIds).toEqual([]);
    expect(weakResult.ppr.grantsAuthority).toBe(false);
  });
});

describe("bounded deadline, fanout and byte-identical tie-breaking", () => {
  test("fanout and maxPaths caps are applied deterministically across input orderings", () => {
    const twin = (reverse: boolean): EvidenceGraphInput => {
      const edges = [
        graphEdge("root", "DEFINES", "alpha", "ev:alpha"),
        graphEdge("root", "DEFINES", "beta", "ev:beta"),
        graphEdge("root", "DEFINES", "gamma", "ev:gamma"),
      ];
      return {
        nodes: ["root", "alpha", "beta", "gamma"].map((id) => ({ id })),
        edges: reverse ? [...edges].reverse() : edges,
      };
    };
    const options = {
      from: "root",
      to: ["alpha", "beta", "gamma"],
      maxHops: 1,
      maxFanout: 2,
      maxPaths: 2,
      minGraphNodes: 1,
      mentionCoverage: 1,
      deadlineMs: 1000,
      now: () => 0,
    };
    const forward = findBoundedEvidencePaths(twin(false), options);
    const reversed = findBoundedEvidencePaths(twin(true), options);
    const repeated = findBoundedEvidencePaths(twin(false), options);

    expect(forward.stats.maxFanoutApplied).toBe(2);
    expect(forward.stats.maxPathsApplied).toBe(2);
    expect(forward.paths.length).toBeLessThanOrEqual(2);
    expect(forward.shortestPaths.length).toBeLessThanOrEqual(2);
    expect(forward.shortestPath?.nodes).toEqual(["root", "alpha"]);
    expect(forward.paths.map((path) => path.nodes[1])).toEqual(["alpha", "beta"]);

    expect(JSON.stringify(forward)).toBe(JSON.stringify(reversed));
    expect(JSON.stringify(forward)).toBe(JSON.stringify(repeated));
  });

  test("deadline caps work deterministically and return partial paths with deadlineExceeded", () => {
    const childCount = 40;
    const nodes = [{ id: "root" }, ...Array.from({ length: childCount }, (_, i) => ({
      id: `child:${String(i).padStart(2, "0")}`,
    }))];
    const edges = Array.from({ length: childCount }, (_, i) =>
      graphEdge(
        "root",
        "DEFINES",
        `child:${String(i).padStart(2, "0")}`,
        `ev:child:${String(i).padStart(2, "0")}`,
      ),
    );
    const graph: EvidenceGraphInput = { nodes, edges };

    const tickingRun = () => {
      let tick = 0;
      return findBoundedEvidencePaths(graph, {
        from: "root",
        to: nodes.slice(1).map((node) => node.id),
        maxHops: 1,
        maxFanout: 40,
        maxPaths: 40,
        minGraphNodes: 1,
        mentionCoverage: 1,
        deadlineMs: 5,
        now: () => {
          tick += 1;
          return tick;
        },
      });
    };
    const first = tickingRun();
    const second = tickingRun();
    expect(first.stats.deadlineExceeded).toBe(true);
    expect(first.stats.statesExplored).toBeGreaterThan(0);
    expect(first.stats.statesExplored).toBeLessThan(childCount);
    expect(first.stats.elapsedMs).toBeLessThanOrEqual(6);
    expect(JSON.stringify(first.paths)).toBe(JSON.stringify(second.paths));
    expect(first.stats).toEqual(second.stats);

    const expired = findBoundedEvidencePaths(graph, {
      from: "root",
      to: "child:00",
      maxHops: 1,
      minGraphNodes: 1,
      mentionCoverage: 1,
      deadlineMs: 0,
      now: () => 0,
    });
    expect(expired.stats.deadlineExceeded).toBe(true);
    expect(expired.shortestPath).toBeNull();
    expect(expired.paths).toEqual([]);
  });

  test("bridge expansion honors fanout caps deterministically", () => {
    const graph: EvidenceGraphInput = {
      nodes: [{ id: "root" }, { id: "a" }, { id: "b" }, { id: "a:end" }, { id: "b:end" }],
      edges: [
        graphEdge("root", "DEFINES", "a", "ev:a"),
        graphEdge("root", "DEFINES", "b", "ev:b"),
        graphEdge("a", "CALLS", "a:end", "ev:a:end"),
        graphEdge("b", "CALLS", "b:end", "ev:b:end"),
      ],
    };
    const options = {
      maxHops: 2,
      maxFanout: 1,
      minGraphNodes: 1,
      mentionCoverage: 1,
      deadlineMs: 1000,
      now: () => 0,
    };
    const forward = expandMultiHopEvidenceSeeds(graph, ["root"], options);
    const reversedGraph: EvidenceGraphInput = {
      nodes: graph.nodes,
      edges: [...graph.edges].reverse(),
    };
    const reversed = expandMultiHopEvidenceSeeds(reversedGraph, ["root"], options);

    expect(forward.stats.maxFanoutApplied).toBe(1);
    expect(forward.evidenceIds).toEqual(["ev:a", "ev:a:end"]);
    expect(forward.evidenceIds).not.toContain("ev:b");
    expect(forward.terminalEvidenceIds).toEqual(["ev:a:end"]);
    expect(JSON.stringify(forward)).toBe(JSON.stringify(reversed));
  });
});
