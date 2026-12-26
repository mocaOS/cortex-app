/**
 * Wave 67 — p67-closure-meet: case-insensitive rare keys, bounded CLOSE
 * one-hop closure, MEET bidirectional bottleneck paths and set-complete
 * chain-window selection.
 */

import { describe, expect, test } from "bun:test";

import {
  P67_DEFAULT_CHAIN_WEIGHT_FACET_RICH,
  P67_DEFAULT_CLOSURE_BUDGET_MS,
  buildClosureGraphIndex,
  expandLocalClosure,
  extractCaseInsensitiveRareKeys,
  findBidirectionalBottleneckPaths,
  selectSetCompleteChainWindow,
  type ClosurePassage,
} from "../src/p67-closure-meet.ts";
import {
  P67_CANDIDATE_FOREST,
  P67_CANDIDATE_FOREST_LONG,
  scoreP67ForestCandidate,
  type P67ForestNode,
} from "../src/p67-candidate-forest.ts";
import { selectP67WindowOrder } from "../src/p67-window-ranker.ts";

function passage(
  id: string,
  baseScore: number,
  text: string,
  extra: Partial<ClosurePassage> = {},
): ClosurePassage {
  return { id, baseScore, text, ...extra };
}

describe("p67-closure-meet — case-insensitive rare-key anchors", () => {
  function lowercaseCorpus(): ClosurePassage[] {
    const docs: ClosurePassage[] = [];
    for (let index = 0; index < 3; index += 1) {
      docs.push(
        passage(
          `rare-${index}`,
          0.5,
          "helios_probe writes src/telemetry/frame.ts#flush at v2.4.1 during thermal shutdown.",
        ),
      );
    }
    for (let index = 0; index < 10; index += 1) {
      docs.push(passage(`filler-${index}`, 0.1, "common sync payload"));
    }
    return docs;
  }

  test("finds lowercase identifiers, paths, versions, compounds and suppresses hubs", () => {
    const query =
      "why did helios_probe v2.4.1 src/telemetry/frame.ts#flush hit thermal shutdown during common sync";
    const result = extractCaseInsensitiveRareKeys(query, lowercaseCorpus());
    const keys = result.anchors.map((anchor) => anchor.key);
    expect(keys).toContain("helios_probe");
    expect(keys).toContain("v2.4.1");
    expect(keys).toContain("src/telemetry/frame.ts#flush");
    expect(keys).toContain("thermal shutdown");
    expect(result.hubCap).toBe(8);
    expect(result.corpusSize).toBe(13);
    for (const anchor of result.anchors) {
      expect(anchor.df).toBeGreaterThanOrEqual(2);
      expect(anchor.df).toBeLessThanOrEqual(result.hubCap);
      expect(anchor.damping).toBeCloseTo(1 / Math.log2(2 + anchor.df), 12);
      expect(anchor.docIds.length).toBe(anchor.df);
      expect(anchor.key).toBe(anchor.key.toLowerCase());
    }
    const suppressed = result.suppressedHubs.map((hub) => hub.key);
    expect(suppressed).toContain("common");
    expect(suppressed).not.toContain("helios_probe");
  });

  test("uppercase query surfaces yield identical lowercase anchors", () => {
    const corpus = lowercaseCorpus();
    const lower = extractCaseInsensitiveRareKeys(
      "helios_probe v2.4.1 src/telemetry/frame.ts#flush thermal shutdown common",
      corpus,
    );
    const upper = extractCaseInsensitiveRareKeys(
      "HELIOS_PROBE V2.4.1 SRC/TELEMETRY/FRAME.TS#FLUSH THERMAL SHUTDOWN COMMON",
      corpus,
    );
    expect(upper.anchors.map((anchor) => anchor.key)).toEqual(
      lower.anchors.map((anchor) => anchor.key),
    );
    expect(upper.suppressedHubs.map((hub) => hub.key)).toEqual(
      lower.suppressedHubs.map((hub) => hub.key),
    );
  });
});

describe("p67-closure-meet — bounded CLOSE one-hop closure", () => {
  function closurePool(): ClosurePassage[] {
    const docs: ClosurePassage[] = [
      passage(
        "seed",
        0.95,
        "valve controls common pressure shared-tag-17",
      ),
      passage("facet-neighbor", 0.1, "shared-tag-17 routes cryo loop."),
      passage("plain-neighbor", 0.9, "shared-tag-17 maintenance log."),
      passage("hub-neighbor", 0.8, "common archive notice"),
    ];
    for (let index = 0; index < 10; index += 1) {
      docs.push(passage(`filler-${index}`, 0.05, "common archive notice"));
    }
    return docs;
  }

  test("expands one hop by uncovered facets with hub damping and a 25 ms budget", () => {
    const query = "Which valve controls the cryo loop?";
    const started = performance.now();
    const result = expandLocalClosure({
      query,
      passages: closurePool(),
      maxSeeds: 1,
      maxNeighborsPerSeed: 8,
      maxCandidates: 4,
    });
    const elapsed = performance.now() - started;
    expect(result.budgetMs).toBe(P67_DEFAULT_CLOSURE_BUDGET_MS);
    expect(result.deadlineHit).toBe(false);
    expect(elapsed).toBeLessThan(25);
    expect(result.seeds.map((seed) => seed.id)).toEqual(["seed"]);

    const expandedIds = result.expanded.map((candidate) => candidate.id);
    expect(expandedIds).toContain("facet-neighbor");
    expect(expandedIds).toContain("plain-neighbor");
    // `common` has df 12 > hubCap 8, so the hub-only neighbor is never reached.
    expect(expandedIds).not.toContain("hub-neighbor");
    expect(result.suppressedHubKeys).toContain("common");

    const facetNeighbor = result.expanded.find((c) => c.id === "facet-neighbor");
    const plainNeighbor = result.expanded.find((c) => c.id === "plain-neighbor");
    expect(facetNeighbor).toBeDefined();
    expect(plainNeighbor).toBeDefined();
    expect(facetNeighbor?.newFacets).toContain("cryo");
    expect(facetNeighbor?.newFacets).toContain("loop");
    expect(facetNeighbor?.newFacetCoverage ?? 0).toBeGreaterThan(
      plainNeighbor?.newFacetCoverage ?? 0,
    );
    expect(facetNeighbor?.bridgeConnectivity ?? 0).toBeGreaterThan(0);
    expect(facetNeighbor?.df).toBeGreaterThanOrEqual(2);
    expect(facetNeighbor?.damping ?? 0).toBeCloseTo(
      1 / Math.log2(2 + (facetNeighbor?.df ?? 2)),
      12,
    );
    expect(result.coveredFacets).toEqual(["controls", "cryo", "loop", "valve"]);
    expect(result.missingFacets).toEqual([]);
  });

  test("deterministic budget stops the walk and ties break by id", () => {
    let now = 0;
    const timed = expandLocalClosure({
      query: "Which valve controls the cryo loop?",
      passages: closurePool(),
      maxSeeds: 1,
      budgetMs: 10,
      now: () => {
        now += 5;
        return now;
      },
    });
    expect(timed.deadlineHit).toBe(true);
    expect(timed.steps).toBeLessThanOrEqual(4096);

    const tied: ClosurePassage[] = [
      passage("seed", 0.9, "valve controls shared-1"),
      passage("b-twin", 0.2, "shared-1 cryo loop"),
      passage("a-twin", 0.2, "shared-1 cryo loop"),
      passage("filler", 0.05, "unrelated note"),
    ];
    const forward = expandLocalClosure({
      query: "valve cryo loop",
      passages: tied,
      maxSeeds: 1,
      maxCandidates: 2,
    });
    const reversed = expandLocalClosure({
      query: "valve cryo loop",
      passages: [...tied].reverse(),
      maxSeeds: 1,
      maxCandidates: 2,
    });
    expect(forward.expanded.map((c) => c.id)).toEqual(["a-twin", "b-twin"]);
    expect(reversed.expanded.map((c) => c.id)).toEqual(
      forward.expanded.map((c) => c.id),
    );
    expect(reversed.steps).toBe(forward.steps);
  });
});

describe("p67-closure-meet — MEET bidirectional bottleneck paths", () => {
  function threeHopPool(): ClosurePassage[] {
    return [
      passage("a", 0.95, "Officer Mara signed the harbor ledger, hb-31."),
      passage("mid", 0.12, "hb-31 reaches junction qz-88."),
      passage("b", 0.4, "Repository qz-88 certifies the warrant."),
    ];
  }

  test("3-hop interior bridge with zero query keywords stays in interiorHopSlots", () => {
    const query = "Which officer signed the harbor warrant?";
    const result = findBidirectionalBottleneckPaths({
      query,
      passages: threeHopPool(),
      maxPaths: 4,
    });
    const path = result.paths.find(
      (candidate) => candidate.depth === 3 &&
        candidate.nodes[0] === "a" &&
        candidate.nodes[2] === "b",
    );
    expect(path).toBeDefined();
    expect(path?.nodes).toEqual(["a", "mid", "b"]);
    expect(path?.interiorHopIds).toEqual(["mid"]);
    expect(path?.interiorQueryCoverage).toBe(0);
    expect(path?.zeroQueryInteriorHops).toBe(true);
    expect(path?.score).toBeCloseTo(
      (path?.bottleneckEdgeWeight ?? 0) * (path?.pathFacetCoverage ?? 0),
      12,
    );
    expect(path?.bottleneckEdgeWeight ?? 0).toBeGreaterThan(0.3);
    expect(result.interiorHopSlots).toContain("mid");
    const slot = result.interiorHopSlotDetails.find((entry) => entry.id === "mid");
    expect(slot?.zeroQueryCoverage).toBe(true);
  });

  function fourHopPool(broken = false): ClosurePassage[] {
    return [
      passage("a", 0.95, "Inspector Lira approved the foundry permit, kx-41."),
      passage("mid1", 0.12, "kx-41 reaches junction mx-58."),
      passage("mid2", 0.1, broken ? "mx-99 enters conduit vy-72." : "mx-58 enters conduit vy-72."),
      passage("b", 0.42, "Vault Noma repository stores the final assay, vy-72."),
    ];
  }

  test("4-hop path rescues both zero-keyword interior hops", () => {
    const query =
      "Which inspector approved the foundry permit and which vault stores the final assay?";
    const result = findBidirectionalBottleneckPaths({
      query,
      passages: fourHopPool(),
      maxPaths: 6,
    });
    const path = result.paths.find(
      (candidate) => candidate.depth === 4 && candidate.nodes[0] === "a",
    );
    expect(path?.nodes).toEqual(["a", "mid1", "mid2", "b"]);
    expect(path?.interiorHopIds).toEqual(["mid1", "mid2"]);
    expect(path?.interiorQueryCoverage).toBe(0);
    expect(path?.zeroQueryInteriorHops).toBe(true);
    expect(path?.pathFacetCoverage).toBeCloseTo(1, 12);
    expect(path?.score).toBeCloseTo(
      (path?.bottleneckEdgeWeight ?? 0) * (path?.pathFacetCoverage ?? 0),
      12,
    );
    expect(path?.hops).toBe(3);
    expect(result.interiorHopSlots.slice(0, 2)).toEqual(["mid1", "mid2"]);
    expect(result.interiorHopSlotDetails.slice(0, 2).every((s) => s.zeroQueryCoverage)).toBe(true);
  });

  test("broken middle link rejects the 4-hop path (positive control passes)", () => {
    const query =
      "Which inspector approved the foundry permit and which vault stores the final assay?";
    const positive = findBidirectionalBottleneckPaths({
      query,
      passages: fourHopPool(false),
      maxPaths: 6,
    });
    expect(
      positive.paths.some((path) => path.nodes.join(">") === "a>mid1>mid2>b"),
    ).toBe(true);
    const broken = findBidirectionalBottleneckPaths({
      query,
      passages: fourHopPool(true),
      maxPaths: 6,
    });
    expect(broken.paths.length).toBe(0);
    expect(broken.interiorHopSlots).toEqual([]);
  });

  test("high-degree hub key is suppressed until the df ceiling admits it", () => {
    const query = "alpha beta";
    const docs: ClosurePassage[] = [
      passage("a", 0.9, "alpha common"),
      passage("hub", 0.3, "common"),
      passage("b", 0.8, "beta common"),
      passage("filler-1", 0.1, "common fillerone"),
      passage("filler-2", 0.1, "common fillertwo"),
    ];
    const suppressed = findBidirectionalBottleneckPaths({
      query,
      passages: docs,
      anchorAIds: ["a"],
      anchorBIds: ["b"],
      hubCap: 3,
      maxPaths: 8,
    });
    expect(suppressed.hubCap).toBe(3);
    expect(suppressed.suppressedHubKeys).toContain("common");
    expect(suppressed.paths.length).toBe(0);

    const admitted = findBidirectionalBottleneckPaths({
      query,
      passages: docs,
      anchorAIds: ["a"],
      anchorBIds: ["b"],
      hubCap: 5,
      maxPaths: 8,
    });
    expect(admitted.suppressedHubKeys).not.toContain("common");
    expect(admitted.paths.some((path) => path.nodes.includes("hub"))).toBe(true);
    for (const path of admitted.paths) {
      expect(path.bottleneckEdgeWeight).toBeGreaterThan(0);
      expect(path.score).toBeCloseTo(
        path.bottleneckEdgeWeight * path.pathFacetCoverage,
        12,
      );
    }
  });

  test("equal-scoring paths break ties lexicographically and ignore input order", () => {
    const query = "alpha beta";
    const docs: ClosurePassage[] = [
      passage("a", 0.9, "alpha qa-11 qb-22"),
      passage("mid-b", 0.2, "qb-22 zz-02"),
      passage("mid-a", 0.2, "qa-11 zz-01"),
      passage("b", 0.8, "beta zz-01 zz-02"),
    ];
    const forward = findBidirectionalBottleneckPaths({
      query,
      passages: docs,
      anchorAIds: ["a"],
      anchorBIds: ["b"],
      maxPaths: 4,
    });
    const reversed = findBidirectionalBottleneckPaths({
      query,
      passages: [...docs].reverse(),
      anchorAIds: ["a"],
      anchorBIds: ["b"],
      maxPaths: 4,
    });
    expect(forward.paths.map((path) => path.nodes)).toEqual([
      ["a", "mid-a", "b"],
      ["a", "mid-b", "b"],
    ]);
    expect(reversed.paths.map((path) => path.nodes)).toEqual(
      forward.paths.map((path) => path.nodes),
    );
    expect(forward.interiorHopSlots.slice(0, 2)).toEqual(["mid-a", "mid-b"]);
    expect(reversed.interiorHopSlots).toEqual(forward.interiorHopSlots);
  });
});

describe("p67-closure-meet — set-complete chain-window selection", () => {
  function facetRichPool(): ClosurePassage[] {
    return [
      passage("h1", 0.95, "Auditor Sela opened the Meridian closure under case C-731."),
      passage("h2", 0.24, "Case C-731 moved to the Northwind board under docket DOCK-8842."),
      passage("h3", 0.18, "Docket DOCK-8842 assigned custodian Orin Vale for vault transfer."),
      passage("h4", 0.42, "Orin Vale certified archive Vault-55 holds the final notice."),
      passage("d1", 0.9, "The auditor approved the Meridian closure without further archive review."),
      passage("d2", 0.85, "Final notice approval for the Meridian closure archive audit."),
      passage("d3", 0.8, "Meridian closure records show archive holds final notice."),
    ];
  }

  test("chainWeight 0 in a facet-rich query still rescues verified multi-hop chains", () => {
    const query =
      "Which auditor approved the Meridian closure and which archive holds the final notice?";
    const docs = facetRichPool();
    const paths = findBidirectionalBottleneckPaths({
      query,
      passages: docs,
      maxPaths: 6,
      interiorHopSlots: 4,
    });
    const hidden = paths.paths.find(
      (path) => path.nodes.join(">") === "h1>h2>h3>h4",
    );
    expect(hidden).toBeDefined();
    expect(paths.interiorHopSlots.slice(0, 2)).toEqual(["h2", "h3"]);

    const selection = selectSetCompleteChainWindow({
      query,
      candidates: docs,
      chains: paths.paths,
      interiorHopSlots: paths.interiorHopSlots,
      chainWeight: 0,
      k: 5,
    });
    expect(selection.bridgeNeed).toBeGreaterThan(0);
    expect(selection.resolvedChainWeight).toBe(
      P67_DEFAULT_CHAIN_WEIGHT_FACET_RICH,
    );
    expect(selection.chainWeightApplied).toBe(true);
    for (const id of ["h1", "h2", "h3", "h4"]) {
      expect(selection.selectedIds).toContain(id);
    }
    expect(selection.protectedInteriorHopIds).toEqual(["h2", "h3"]);
    expect(selection.chainBonusById.get("h2") ?? 0).toBeGreaterThan(0);
    expect(selection.chainBonusById.get("h3") ?? 0).toBeGreaterThan(0);
    expect(selection.topOneDisplaced).toBe(false);
  });

  test("single-hop queries have zero bridge need and zero rank-0 displacement", () => {
    const query = "Which port handles the amber ferry schedule?";
    const candidates: ClosurePassage[] = [
      passage("direct", 0.93, "The port handles the amber ferry schedule."),
      passage(
        "distractor",
        0.99,
        "Port operations mention amber ferry and schedule.",
      ),
      passage("chain-a", 0.6, "amber ferry schedule linked via c1-11"),
      passage("chain-b", 0.2, "c1-11 connects c2-22"),
      passage("chain-c", 0.5, "c2-22 port handles"),
    ];
    const selection = selectSetCompleteChainWindow({
      query,
      candidates,
      chains: [
        { nodes: ["chain-a", "chain-b", "chain-c"], score: 0.85 },
      ],
      interiorHopSlots: ["chain-b"],
      chainWeight: 0.9,
      k: 4,
    });
    expect(selection.bridgeNeed).toBe(0);
    expect(selection.resolvedChainWeight).toBe(0);
    expect(selection.chainWeightApplied).toBe(false);
    expect(selection.slotOneId).toBe("direct");
    expect(selection.selectedIds[0]).toBe("direct");
    expect(selection.topOneDisplaced).toBe(false);
  });

  test("deterministic tie-breaking is independent of candidate order", () => {
    const query = "alpha beta";
    const candidates: ClosurePassage[] = [
      passage("b", 0.5, "alpha beta"),
      passage("a", 0.5, "alpha beta"),
    ];
    const forward = selectSetCompleteChainWindow({
      query,
      candidates,
      k: 2,
    });
    const reversed = selectSetCompleteChainWindow({
      query,
      candidates: [...candidates].reverse(),
      k: 2,
    });
    expect(forward.selectedIds).toEqual(["a", "b"]);
    expect(reversed.selectedIds).toEqual(forward.selectedIds);
    expect(forward.rankedIds).toEqual(reversed.rankedIds);
  });

  test("graph construction is rebuild invariant under input order", () => {
    const docs = facetRichPool();
    const forward = buildClosureGraphIndex(docs);
    const reversed = buildClosureGraphIndex([...docs].reverse());
    expect(forward.docIds).toEqual(reversed.docIds);
    expect(forward.suppressedHubKeys).toEqual(reversed.suppressedHubKeys);
    expect([...forward.adjacency.entries()]).toEqual([
      ...reversed.adjacency.entries(),
    ]);
  });
});

describe("p67-candidate-forest — deterministic numeric fusion forest", () => {
  function assertValidNode(node: P67ForestNode, nodeCount: { value: number }): void {
    nodeCount.value += 1;
    if (typeof node === "number") {
      expect(Number.isFinite(node)).toBe(true);
      return;
    }
    expect(Array.isArray(node)).toBe(true);
    expect(node.length).toBe(4);
    const [featureIndex, threshold, yes, no] = node;
    expect(Number.isInteger(featureIndex)).toBe(true);
    expect(featureIndex).toBeGreaterThanOrEqual(0);
    expect(featureIndex).toBeLessThanOrEqual(34);
    expect(Number.isFinite(threshold)).toBe(true);
    assertValidNode(yes, nodeCount);
    assertValidNode(no, nodeCount);
  }

  test("both forest constants are well-formed finite decision trees", () => {
    expect(P67_CANDIDATE_FOREST.length).toBe(20);
    expect(P67_CANDIDATE_FOREST_LONG.length).toBe(20);
    for (const forest of [P67_CANDIDATE_FOREST, P67_CANDIDATE_FOREST_LONG]) {
      const nodeCount = { value: 0 };
      for (const root of forest) assertValidNode(root, nodeCount);
      expect(nodeCount.value).toBeGreaterThan(100);
    }
  });

  test("scores are positive, monotone in feature strength and deterministic", () => {
    const zeros = new Array<number>(35).fill(0);
    const ones = new Array<number>(35).fill(1);
    const fives = new Array<number>(35).fill(5);
    const s0 = scoreP67ForestCandidate(zeros);
    const s1 = scoreP67ForestCandidate(ones);
    const s5 = scoreP67ForestCandidate(fives);
    expect(Number.isFinite(s0)).toBe(true);
    expect(s0).toBeGreaterThan(0);
    expect(s1).toBeGreaterThan(s0);
    expect(s5).toBeGreaterThan(s1);
    expect(scoreP67ForestCandidate(ones, false)).toBe(s1);
    expect(scoreP67ForestCandidate(ones)).toBe(scoreP67ForestCandidate(ones, false));
    expect(scoreP67ForestCandidate(ones)).toBe(s1);
    expect(scoreP67ForestCandidate(ones, true)).toBeGreaterThan(0);
  });

  test("long-query forest diverges from the short-query forest", () => {
    const probe = new Array<number>(35).fill(0);
    probe[1] = 1;
    const shortScore = scoreP67ForestCandidate(probe, false);
    const longScore = scoreP67ForestCandidate(probe, true);
    expect(shortScore).toBeCloseTo(0.071206, 6);
    expect(longScore).toBeCloseTo(0.977427, 6);
    expect(longScore).not.toBe(shortScore);
  });

  test("adversarial missing, NaN, infinite and out-of-range features stay finite", () => {
    for (const features of [
      [],
      [0],
      [Number.NaN, Number.NaN],
      [-5, 1000],
      [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
    ]) {
      for (const longQuery of [false, true]) {
        const score = scoreP67ForestCandidate(features, longQuery);
        expect(Number.isFinite(score)).toBe(true);
        expect(score).toBeGreaterThan(0);
        expect(scoreP67ForestCandidate(features, longQuery)).toBe(score);
      }
    }
  });
});

describe("p67-window-ranker — CLOSE/MEET candidate-window ordering", () => {
  function windowPool() {
    const docs: ClosurePassage[] = [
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
    return { docs, graph: buildClosureGraphIndex(docs) };
  }

  test("promotes bridge CLOSE/MEET candidates over beam fillers and pins the beam head", () => {
    const { docs, graph } = windowPool();
    const query = "Which officer signed the harbor warrant cryo pressure?";
    const candidates = [
      {
        id: "seed",
        text: docs[0]?.text,
        baseScore: 0.95,
        bridgeDirectAnchor: true,
        bridgeAnchorScore: 0.9,
        bridgeHopDepth: 1,
        bridgePathScore: 0.5,
        bridgeClusterHits: 2,
      },
      {
        id: "mid",
        text: docs[1]?.text,
        baseScore: 0.12,
        bridgeHopDepth: 2,
        bridgePathScore: 0.8,
      },
      {
        id: "end",
        text: docs[2]?.text,
        baseScore: 0.4,
        bridgeHopDepth: 3,
        bridgePathScore: 0.9,
        bridgeAnchorScore: 0.7,
        bridgePaths: [
          { meet: true, pathIds: ["seed", "mid", "end"], pathScore: 0.95 },
          { meet: false, pathIds: ["filler"], pathScore: 0.1 },
        ],
      },
      { id: "filler", text: docs[3]?.text, baseScore: 0.8 },
      { id: "filler2", text: docs[4]?.text, baseScore: 0.7 },
      { id: "filler3", text: docs[5]?.text, baseScore: 0.75 },
    ];
    const order = selectP67WindowOrder({
      query,
      beamOrder: ["seed", "filler", "filler2", "filler3"],
      candidates,
      graph,
    });
    expect(order).toEqual(["seed", "mid", "filler2", "end", "filler3"]);
    expect(order[0]).toBe("seed");
    expect(order).not.toContain("filler");
    expect(new Set(order).size).toBe(order.length);
    expect(order.length).toBeLessThanOrEqual(5);
    const again = selectP67WindowOrder({
      query,
      beamOrder: ["seed", "filler", "filler2", "filler3"],
      candidates,
      graph,
    });
    expect(again).toEqual(order);
  });

  test("fills to five slots with remaining unique beam ids", () => {
    const { graph } = windowPool();
    const order = selectP67WindowOrder({
      query: "alpha beta",
      beamOrder: ["a", "b", "c", "d", "e", "f"],
      candidates: [{ id: "a" }, { id: "b" }],
      graph,
    });
    expect(order).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("uses the long-query forest at 23+ words without losing the head", () => {
    const { graph } = windowPool();
    const longQuery = `${new Array<string>(22).fill("harbor").join(" ")} warrant cryo`;
    const candidates = [
      { id: "seed", text: "harbor ledger hb-31", baseScore: 0.2 },
      { id: "mid", text: "junction qz-88 cryo loop", baseScore: 0.9 },
      { id: "end", text: "warrant cryo pressure", baseScore: 0.4 },
      { id: "filler", text: "common archive", baseScore: 0.3 },
    ];
    const order = selectP67WindowOrder({
      query: longQuery,
      beamOrder: ["seed", "mid"],
      candidates,
      graph,
    });
    expect(order[0]).toBe("seed");
    expect(new Set(order).size).toBe(order.length);
    expect(order.length).toBeLessThanOrEqual(5);
    expect(
      selectP67WindowOrder({
        query: longQuery,
        beamOrder: ["seed", "mid"],
        candidates,
        graph,
      }),
    ).toEqual(order);
  });

  test("returns beam copies without graph, empty beam or empty candidates", () => {
    const { graph } = windowPool();
    const beam = ["a", "b"];
    const copy = selectP67WindowOrder({
      query: "alpha",
      beamOrder: beam,
      candidates: [{ id: "a" }],
    });
    expect(copy).toEqual(beam);
    expect(copy).not.toBe(beam);
    copy.push("c");
    expect(beam).toEqual(["a", "b"]);
    expect(
      selectP67WindowOrder({
        query: "alpha",
        beamOrder: [],
        candidates: [{ id: "a" }],
        graph,
      }),
    ).toEqual([]);
    expect(
      selectP67WindowOrder({
        query: "alpha",
        beamOrder: beam,
        candidates: [],
        graph,
      }),
    ).toEqual(beam);
  });

  test("adversarial non-finite scores, duplicate ids and ghost heads stay unique and head-first", () => {
    const emptyGraph = buildClosureGraphIndex([]);
    const order = selectP67WindowOrder({
      query: "",
      beamOrder: ["ghost", "seed"],
      candidates: [
        { id: "seed", text: "seed", baseScore: Number.NaN },
        { id: "seed", text: "seed duplicate", baseScore: Number.POSITIVE_INFINITY },
        { id: "weird", text: "", baseScore: Number.NEGATIVE_INFINITY, bridgeHopDepth: -2 },
      ],
      graph: emptyGraph,
    });
    expect(order[0]).toBe("ghost");
    expect(new Set(order).size).toBe(order.length);
    expect(order).toContain("seed");
    expect(order.length).toBeLessThanOrEqual(5);
    const duplicateBeam = selectP67WindowOrder({
      query: "alpha beta",
      beamOrder: ["a", "a"],
      candidates: [{ id: "a" }, { id: "a" }, { id: "b" }],
      graph: emptyGraph,
    });
    expect(duplicateBeam).toEqual(["a", "b"]);
  });

  test("equal-scoring candidate ties break by id and ignore input order", () => {
    const candidates = [
      { id: "head", text: "alpha beta", baseScore: 0.9 },
      { id: "right", text: "alpha beta", baseScore: 0.5 },
      { id: "left", text: "alpha beta", baseScore: 0.5 },
    ];
    const graph = buildClosureGraphIndex(
      candidates.map((candidate) => ({
        id: candidate.id,
        baseScore: candidate.baseScore,
        text: candidate.text,
      })),
    );
    const forward = selectP67WindowOrder({
      query: "alpha beta",
      beamOrder: ["head"],
      candidates,
      graph,
    });
    const reversed = selectP67WindowOrder({
      query: "alpha beta",
      beamOrder: ["head"],
      candidates: [candidates[0]!, candidates[2]!, candidates[1]!],
      graph,
    });
    expect(forward).toEqual(["head", "left", "right"]);
    expect(reversed).toEqual(forward);
  });

  test("protectChains stabilizes meet-path interior hops without losing the head", () => {
    const { docs, graph } = windowPool();
    const query = "Which officer signed the harbor warrant cryo pressure?";
    const candidates = docs.map((doc) => ({
      id: doc.id,
      text: doc.text,
      baseScore: doc.baseScore,
      bridgeHopDepth: doc.id === "mid" ? 1 : 2,
      bridgePathScore: doc.id === "mid" ? 0.0997 : 0.24,
      bridgePaths:
        doc.id === "end"
          ? [
              {
                meet: true,
                pathIds: ["seed", "mid", "end"],
                pathScore: 0.9,
              },
            ]
          : [],
    }));
    const plain = selectP67WindowOrder({
      query,
      beamOrder: ["seed", "filler", "filler2", "filler3"],
      candidates,
      graph,
    });
    const protectedOrder = selectP67WindowOrder({
      query,
      beamOrder: ["seed", "filler", "filler2", "filler3"],
      candidates,
      graph,
      protectChains: true,
    });
    expect(protectedOrder[0]).toBe("seed");
    expect(new Set(protectedOrder).size).toBe(protectedOrder.length);
    expect(protectedOrder.length).toBeLessThanOrEqual(5);
    expect(plain[0]).toBe("seed");
    expect(
      selectP67WindowOrder({
        query,
        beamOrder: ["seed", "filler", "filler2", "filler3"],
        candidates,
        graph,
        protectChains: true,
      }),
    ).toEqual(protectedOrder);
    const adversarial = selectP67WindowOrder({
      query: "",
      beamOrder: ["ghost"],
      candidates: [
        { id: "ghost", baseScore: Number.NaN },
        {
          id: "bridge",
          baseScore: Number.POSITIVE_INFINITY,
          bridgeHopDepth: 3,
          bridgePaths: [{ meet: true, pathIds: ["ghost", "bridge", "other"] }],
        },
      ],
      graph: buildClosureGraphIndex([]),
      protectChains: true,
    });
    expect(adversarial[0]).toBe("ghost");
    expect(new Set(adversarial).size).toBe(adversarial.length);
  });
});
