/**
 * Wave 35-2 — Leaf Tier D (`≥ 1.20×` separation modules and routing fixes).
 *
 * Defects pinned here (Wave 34 `clean-r1` dump + Research R4/R5):
 *
 *  1. flow-pruned path enumeration: a deep question is answered by the *path* of
 *     passages, so paths are enumerated over the typed subgraph with PathRAG
 *     flow pruning (seeds start at `1/|seeds|`, each hop splits evenly and is
 *     discounted by `alpha`, non-seed nodes below `theta` are pruned), deduped by
 *     node set and ranked deterministically. Slot partitioning reserves one slot
 *     per distinct path terminal, so one 3-hop path cannot monopolize the deep
 *     slots.
 *  2. the 4-hop gap closer: 5 of 16 Wave 34 four-hop queries already had three of
 *     four gold documents at ranks 1–3 and missed *only* the intermediate
 *     bridge. `findCommonNeighborBridges` finds the unselected passage that
 *     connects at least two selected passages, and
 *     `proposeFragmentationRepair` promotes it — accepted strictly iff the set's
 *     internal edge count rises (WikiSetRisk `R_G`, arXiv:2612.09466).
 *  3. GBR bridge grounding (arXiv:2612.06892): a bridge name only grounds against
 *     a `subject_mentions` row whose `docFreq ∈ [minDf, maxDf]`, so a hub
 *     mentioned in 20 documents can never be the bridge; chain-citation order
 *     puts the grounded passages back into hop order.
 *  4. post-selection organizers (StructRAG / TCC-RAG): an
 *     `entities × aspects` matrix organizer and a change-point timeline
 *     organizer, both permutation-only (they never invent or evict a candidate
 *     the caller did not retrieve) and both reporting their gaps.
 *  5. routing bug 1: the Wave 34 4-hop temporal comparison
 *     (`decomposition.kind === "nested_multihop"`) was routed to
 *     `comparative_dual` (depth 2) instead of `deep_mediated` (depth 4).
 *  6. routing bug 2: comparative questions whose arms are technical codes
 *     (`Node-3`) or an explicitly paired name ("the two Aurel scanners") still
 *     fell through `hasNamedComparisonTargets` and were claimed by
 *     `global_synthesis`; broad non-named comparisons must keep that route.
 *  7. the optional WikiSetRisk `R_G` hook: a fragmented (`>= 0.75`) multi-hop set
 *     escalates with `"set_fragmented"` and no fast-path floor can hide it, while
 *     an absent signal is byte-identical to the pre-Wave-35 router.
 */

import { describe, expect, test } from "bun:test";

import {
  assembleAspectEntityMatrix,
  assembleChangePointTimeline,
  type AspectCandidate,
} from "../src/aspect-matrix.ts";
import {
  groundBridgeNames,
  orderByChainCitation,
  type BridgeNameIndexEntry,
} from "../src/bridge-grounding.ts";
import {
  assessConfidence,
  hasNamedComparisonTargets,
  isComparativeQuery,
  isGlobalSynthesisQuery,
  routeQuery,
  type FastPassCandidate,
} from "../src/confidence-router.ts";
import {
  MAX_ENUMERATED_PATHS,
  enumerateFlowPaths,
  findCommonNeighborBridges,
  partitionSlotsByPathEndpoint,
  proposeFragmentationRepair,
  type AdjacencyNeighbor,
  type FlowPath,
} from "../src/path-flow.ts";
import { choosePolicy } from "../src/traversal-policy.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Undirected evidence-neighbour map built from `[a, b, weight]` triples. */
function adjacency(
  triples: ReadonlyArray<readonly [string, string, number]>,
): Map<string, AdjacencyNeighbor[]> {
  const map = new Map<string, AdjacencyNeighbor[]>();
  const add = (from: string, to: string, weight: number): void => {
    const list = map.get(from) ?? [];
    list.push({ id: to, weight });
    map.set(from, list);
  };
  for (const [a, b, weight] of triples) {
    add(a, b, weight);
    add(b, a, weight);
  }
  return map;
}

function candidate(
  uri: string,
  chunk: number,
  content: string,
  rerank: number,
  denseScore: number,
): FastPassCandidate {
  return {
    id: `${uri}#p${chunk}`,
    content,
    calibratedScore: Math.max(rerank, denseScore),
    denseScore,
    sourceUri: uri,
  };
}

const TAU = 0.55;

// ---------------------------------------------------------------------------
// 1. Flow-pruned path enumeration (PathRAG)
// ---------------------------------------------------------------------------

/** A → B/C → D/E → F/G: a balanced two-way chain, every node heavy enough. */
const BALANCED_EDGES = [
  { from: "A", to: "B" },
  { from: "A", to: "C" },
  { from: "B", to: "D" },
  { from: "C", to: "E" },
  { from: "D", to: "F" },
  { from: "E", to: "G" },
];

describe("wave35 leaf D: enumerateFlowPaths", () => {
  test("depth 1 enumerates only one-edge paths", () => {
    const result = enumerateFlowPaths({ seeds: ["A"], edges: BALANCED_EDGES, depth: 1 });
    expect(result.paths.map((path) => path.entities)).toEqual([
      ["A", "B"],
      ["A", "C"],
    ]);
    for (const path of result.paths) {
      expect(path.hops).toBe(1);
      expect(path.entities).toHaveLength(2);
    }
    expect(result.prunedNodes).toEqual([]);
    expect(result.prunedPaths).toBe(0);
  });

  test("depth 3 reaches four entities and is capped at three edges", () => {
    const result = enumerateFlowPaths({ seeds: ["A"], edges: BALANCED_EDGES, depth: 3 });
    expect(result.paths.map((path) => path.entities)).toEqual([
      ["A", "B", "D", "F"],
      ["A", "C", "E", "G"],
      ["A", "B", "D"],
      ["A", "C", "E"],
      ["A", "B"],
      ["A", "C"],
    ]);
    expect(result.paths.map((path) => path.hops)).toEqual([3, 3, 2, 2, 1, 1]);
    // The hard cap: a caller asking for ten hops still walks three edges, so a
    // path is at most four entities.
    const capped = enumerateFlowPaths({ seeds: ["A"], edges: BALANCED_EDGES, depth: 10 });
    expect(Math.max(...capped.paths.map((path) => path.hops))).toBe(3);
    expect(Math.max(...capped.paths.map((path) => path.entities.length))).toBe(4);
  });

  test("flow is propagated and discounted exactly as PathRAG defines it", () => {
    const result = enumerateFlowPaths({
      seeds: ["A"],
      edges: BALANCED_EDGES,
      depth: 3,
      alpha: 0.8,
      theta: 0.02,
    });
    expect(result.visitedNodes).toEqual(["A", "B", "C", "D", "E", "F", "G"]);
    // S(A)=1, S(B)=S(C)=0.4, S(D)=S(E)=0.32, S(F)=S(G)=0.256.
    const path = result.paths.find((entry) => entry.entities.join("|") === "A|B|D|F") as FlowPath;
    expect(path.flow).toBeCloseTo(1 + 0.4 + 0.32 + 0.256, 10);
    const oneHop = result.paths.find((entry) => entry.entities.join("|") === "A|B") as FlowPath;
    expect(oneHop.flow).toBeCloseTo(1.4, 10);
    // Two seeds split the initial flow: S(start) = 1 / seeds.length.
    const twoSeeds = enumerateFlowPaths({
      seeds: ["A", "B"],
      edges: BALANCED_EDGES,
      depth: 1,
    });
    const fromB = twoSeeds.paths.filter((entry) => entry.entities[0] === "B");
    expect(fromB.length).toBeGreaterThan(0);
    expect(twoSeeds.paths.some((entry) => entry.entities.join("|") === "A|B")).toBe(true);
  });

  test("a node below theta is pruned and never joins a path", () => {
    const pruned = enumerateFlowPaths({
      seeds: ["A"],
      edges: BALANCED_EDGES,
      depth: 2,
      // S(B) = 0.4 < 0.5, so the whole first hop is pruned.
      theta: 0.5,
    });
    expect(pruned.paths).toEqual([]);
    // Every non-seed node the flow reached below the threshold is reported, and
    // none of them can join a path; the seed itself is never pruned.
    expect(pruned.prunedNodes).toEqual(["B", "C", "D", "E"]);
    expect(pruned.visitedNodes).toEqual(["A", "B", "C", "D", "E"]);
  });

  test("paths are deduped by sorted node set and ranked deterministically", () => {
    const edges = [
      { from: "A", to: "B" },
      { from: "A", to: "C" },
      { from: "B", to: "C" },
      { from: "C", to: "B" },
    ];
    const first = enumerateFlowPaths({ seeds: ["A"], edges, depth: 2 });
    // `A-B-C` and `A-C-B` are the same node set: one candidate survives.
    expect(first.paths.map((path) => path.entities)).toEqual([
      ["A", "B", "C"],
      ["A", "B"],
      ["A", "C"],
    ]);
    expect(first.prunedPaths).toBe(1);
    // Deterministic: the same input yields the same order on every run.
    const second = enumerateFlowPaths({ seeds: ["A"], edges, depth: 2 });
    expect(second).toEqual(first);
    // Reversing the edge list must not change the ranking (adjacency is sorted).
    const reordered = enumerateFlowPaths({ seeds: ["A"], edges: [...edges].reverse(), depth: 2 });
    expect(reordered.paths).toEqual(first.paths);
  });

  test("degrades cleanly on empty input and maps evidence per hop", () => {
    const empty = enumerateFlowPaths({ seeds: [], edges: [], depth: 3 });
    expect(empty.paths).toEqual([]);
    expect(empty.visitedNodes).toEqual([]);
    expect(empty.prunedNodes).toEqual([]);
    const withEvidence = enumerateFlowPaths({
      seeds: ["A"],
      edges: BALANCED_EDGES,
      depth: 1,
      evidenceByEntity: new Map([
        ["A", ["ev-seed", "ev-seed"]],
        ["B", ["ev-b1", "ev-b2"]],
      ]),
    });
    const path = withEvidence.paths.find((entry) => entry.entities.join("|") === "A|B") as FlowPath;
    expect(path.evidenceByHop).toEqual([["ev-seed"], ["ev-b1", "ev-b2"]]);
  });

  test("the hard enumeration cap bounds a theta-0 dense hub", () => {
    // 31 entities, fully interconnected below the seed: depth 3 admits
    // 30 * 29 * 28 = 24,360 simple paths. `theta: 0` prunes nothing, so only the
    // hard cap bounds the walk.
    const hubEdges: Array<{ from: string; to: string }> = [];
    const size = 30;
    for (let index = 0; index < size; index += 1) {
      hubEdges.push({ from: "s", to: `n${index}` });
    }
    for (let from = 0; from < size; from += 1) {
      for (let to = 0; to < size; to += 1) {
        if (from !== to) hubEdges.push({ from: `n${from}`, to: `n${to}` });
      }
    }
    const started = performance.now();
    const result = enumerateFlowPaths({
      seeds: ["s"],
      edges: hubEdges,
      depth: 3,
      theta: 0,
      maxPaths: 12,
    });
    const elapsed = performance.now() - started;
    expect(result.paths).toHaveLength(12);
    // The walk stopped at the cap instead of enumerating all 24k paths, and the
    // discards are reported rather than silently dropped.
    expect(result.prunedPaths).toBeGreaterThanOrEqual(MAX_ENUMERATED_PATHS - 12);
    expect(MAX_ENUMERATED_PATHS).toBe(2_000);
    expect(elapsed).toBeLessThan(2_000);
    // Deterministic even at the cap.
    expect(
      enumerateFlowPaths({ seeds: ["s"], edges: hubEdges, depth: 3, theta: 0, maxPaths: 12 }).paths,
    ).toEqual(result.paths);
  });

  test("maxPaths truncates the ranked list and counts the discards", () => {
    const result = enumerateFlowPaths({
      seeds: ["A"],
      edges: BALANCED_EDGES,
      depth: 3,
      maxPaths: 2,
    });
    expect(result.paths).toHaveLength(2);
    expect(result.prunedPaths).toBe(4);
  });
});

describe("wave35 leaf D: partitionSlotsByPathEndpoint", () => {
  const paths = enumerateFlowPaths({ seeds: ["A"], edges: BALANCED_EDGES, depth: 3 }).paths;

  /** Two candidates per terminal entity: `F` (deep) and `G` (deep). */
  const candidates = [
    { id: "a0", endpoint: "F" },
    { id: "a1", endpoint: "F" },
    { id: "a2", endpoint: "F" },
    { id: "b0", endpoint: "G" },
    { id: "b1", endpoint: "D" },
    { id: "b2", endpoint: "G" },
  ];

  test("reserves one slot per distinct path terminal before filling", () => {
    const selected = partitionSlotsByPathEndpoint(
      candidates,
      paths,
      2,
      (entry) => entry.endpoint,
    );
    // Path 1 terminates at F, path 2 at G: both endpoints get a slot even though
    // the caller's input order is dominated by F candidates.
    expect(selected.map((entry) => entry.id)).toEqual(["a0", "b0"]);
  });

  test("fills the remaining slots in input order and never exceeds the budget", () => {
    const selected = partitionSlotsByPathEndpoint(
      candidates,
      paths,
      4,
      (entry) => entry.endpoint,
    );
    expect(selected.map((entry) => entry.id)).toEqual(["a0", "b0", "b1", "a1"]);
    expect(
      partitionSlotsByPathEndpoint(candidates, paths, candidates.length, (entry) => entry.endpoint),
    ).toHaveLength(candidates.length);
    expect(partitionSlotsByPathEndpoint(candidates, paths, 0, (entry) => entry.endpoint)).toEqual([]);
    // No paths means no reservation: the plain input-order fill applies.
    expect(partitionSlotsByPathEndpoint(candidates, [], 2, (entry) => entry.endpoint)).toEqual(
      candidates.slice(0, 2),
    );
  });

  test("a single 3-hop path cannot monopolize all deep slots", () => {
    const deepOnly = [
      { id: "f0", endpoint: "F" },
      { id: "f1", endpoint: "F" },
      { id: "f2", endpoint: "F" },
      { id: "g0", endpoint: "G" },
    ];
    const selected = partitionSlotsByPathEndpoint(deepOnly, paths, 2, (entry) => entry.endpoint);
    expect(selected.map((entry) => entry.id)).toEqual(["f0", "g0"]);
  });
});

// ---------------------------------------------------------------------------
// 2. The 4-hop gap closer
// ---------------------------------------------------------------------------

/** The Wave 34 shape: h1–h2 selected, h4 selected, h3 the missing bridge. */
const FOUR_HOP_CHAIN = adjacency([
  ["h1", "h2", 0.9],
  ["h2", "h3", 0.8],
  ["h3", "h4", 0.7],
]);

describe("wave35 leaf D: findCommonNeighborBridges", () => {
  test("only a candidate bridging two or more selected passages qualifies", () => {
    const bridges = findCommonNeighborBridges({
      selectedIds: ["h1", "h2", "h4"],
      adjacency: FOUR_HOP_CHAIN,
    });
    // h3 is adjacent to h2 *and* h4: connectedCount 2, so it is the bridge.
    expect(bridges).toHaveLength(1);
    expect(bridges[0]).toEqual({
      id: "h3",
      connectedSelectedIds: ["h2", "h4"],
      connectedCount: 2,
      totalWeight: 1.5,
    });
  });

  test("a single shared neighbour is not a bridge", () => {
    // `leaf` touches exactly one selected passage: connectedCount 1.
    const map = adjacency([
      ["h1", "h2", 0.9],
      ["h2", "leaf", 0.6],
    ]);
    expect(
      findCommonNeighborBridges({ selectedIds: ["h1", "h2", "h4"], adjacency: map }),
    ).toEqual([]);
  });

  test("orders by connectedCount, then weight, then id and honours the caps", () => {
    const map = adjacency([
      ["s1", "wide", 0.5],
      ["s2", "wide", 0.5],
      ["s3", "wide", 0.5],
      ["s1", "heavy", 0.9],
      ["s2", "heavy", 0.9],
      ["s1", "zzz", 0.1],
      ["s2", "zzz", 0.1],
      ["s1", "aaa", 0.1],
      ["s2", "aaa", 0.1],
    ]);
    const bridges = findCommonNeighborBridges({
      selectedIds: ["s1", "s2", "s3"],
      adjacency: map,
    });
    expect(bridges.map((entry) => entry.id)).toEqual(["wide", "heavy", "aaa", "zzz"].slice(0, 3));
    expect(findCommonNeighborBridges({ selectedIds: ["s1", "s2", "s3"], adjacency: map, maxBridges: 1 }).map((entry) => entry.id)).toEqual(["wide"]);
    // Excluded candidates never appear, even when they are the best bridge.
    expect(
      findCommonNeighborBridges({
        selectedIds: ["s1", "s2", "s3"],
        adjacency: map,
        excludedIds: ["wide", "heavy"],
      }).map((entry) => entry.id),
    ).toEqual(["aaa", "zzz"]);
  });
});

describe("wave35 leaf D: proposeFragmentationRepair", () => {
  /**
   * The live 4-hop dump shape `[2, 3, -1, 1]`: hop 1, hop 2 and hop 4 are
   * selected, hop 3 (the only passage connecting 2 to 4) is missing.
   */
  const selected = ["h1", "h2", "h4", "unrelated"];

  test("promotes the missing middle hop when the set is under budget", () => {
    const repair = proposeFragmentationRepair({
      selected,
      adjacency: FOUR_HOP_CHAIN,
      k: 5,
    });
    expect(repair.accepted).toBe(true);
    expect(repair.added).toEqual(["h3"]);
    expect(repair.removed).toEqual([]);
    expect(repair.proposed).toEqual(["h1", "h2", "h4", "unrelated", "h3"]);
    expect(repair.fragmentationBefore).toBeCloseTo(1 - 1 / 3, 10);
    // h1–h2, h2–h3 and h3–h4: three internal edges over four required, so the
    // repaired set is strictly more connected.
    expect(repair.internalAfter).toBe(3);
    expect(repair.internalAfter).toBeGreaterThan(repair.internalBefore);
    expect(repair.fragmentationAfter).toBeLessThan(repair.fragmentationBefore);
  });

  test("substitutes an isolated low-rank member at full budget, never the anchor", () => {
    const repair = proposeFragmentationRepair({
      selected: ["anchor", "b", "c", "d"],
      // `b`–`c` has an internal edge; `anchor` and `d` have none. The bridge
      // connects `b` and `c`, so only connectivity is added.
      adjacency: adjacency([
        ["b", "c", 0.9],
        ["b", "bridge", 0.8],
        ["c", "bridge", 0.8],
      ]),
      k: 4,
    });
    expect(repair.accepted).toBe(true);
    expect(repair.added).toEqual(["bridge"]);
    // Rank 0 (`anchor`) is never evicted even though it has zero internal edges;
    // the lowest-ranked isolated member (`d`) gives up its slot.
    expect(repair.removed).toEqual(["d"]);
    expect(repair.proposed).toEqual(["anchor", "b", "c", "bridge"]);
    expect(repair.internalAfter).toBeGreaterThan(repair.internalBefore);
  });

  test("a connected (non-fragmented) set returns accepted: false", () => {
    const connected = ["h1", "h2", "h3", "h4"];
    // The whole chain is selected: three internal edges over four required, so
    // the set already spans itself and is not a repair candidate.
    const repair = proposeFragmentationRepair({
      selected: connected,
      adjacency: FOUR_HOP_CHAIN,
      k: 5,
    });
    expect(repair.accepted).toBe(false);
    expect(repair.proposed).toEqual(connected);
    expect(repair.added).toEqual([]);
    expect(repair.fragmentationBefore).toBe(0);
    expect(repair.internalBefore).toBe(3);
    expect(repair.internalAfter).toBe(3);
  });

  test("a set below the fragmentation threshold is returned unchanged", () => {
    // Three members with one internal edge score 0.5 < 0.65.
    const repair = proposeFragmentationRepair({
      selected: ["h1", "h2", "h4"],
      adjacency: FOUR_HOP_CHAIN,
      k: 5,
    });
    expect(repair.accepted).toBe(false);
    expect(repair.proposed).toEqual(["h1", "h2", "h4"]);
    expect(repair.added).toEqual([]);
    expect(repair.internalAfter).toBe(repair.internalBefore);
    // Fewer than three members can never be fragmented.
    expect(
      proposeFragmentationRepair({ selected: ["h1", "h2"], adjacency: FOUR_HOP_CHAIN, k: 5 }).accepted,
    ).toBe(false);
  });

  test("the repair is rejected when no bridge exists", () => {
    const repair = proposeFragmentationRepair({
      selected: ["p", "q", "r", "s"],
      adjacency: adjacency([["p", "q", 0.9]]),
      k: 5,
    });
    expect(repair.accepted).toBe(false);
    expect(repair.added).toEqual([]);
    expect(repair.internalAfter).toBe(repair.internalBefore);
  });
});

// ---------------------------------------------------------------------------
// 3. GBR bridge grounding
// ---------------------------------------------------------------------------

const SUBJECT_INDEX: BridgeNameIndexEntry[] = [
  { entityId: "e-aurel", surface: "Aurel scanners", normalized: "aurel scanners", docFreq: 3 },
  { entityId: "e-aurel-alt", surface: "Aurel", normalized: "aurel", docFreq: 2 },
  { entityId: "e-orion", surface: "Orion reactors", normalized: "orion reactors", docFreq: 1 },
  { entityId: "e-hub", surface: "Studio", normalized: "studio", docFreq: 20 },
  { entityId: "e-absent", surface: "Nowhere", normalized: "nowhere", docFreq: 0 },
  { entityId: "e-node3", surface: "Node-3 silicon run", normalized: "node-3 silicon run", docFreq: 4 },
];

describe("wave35 leaf D: groundBridgeNames", () => {
  test("filters strictly to df in [1, 5], so a hub of df 20 never grounds", () => {
    const grounded = groundBridgeNames({
      named: ["Studio", "Aurel scanners", "Nowhere"],
      index: SUBJECT_INDEX,
    });
    expect(grounded.map((hit) => hit.entityId)).not.toContain("e-hub");
    expect(grounded.map((hit) => hit.entityId)).not.toContain("e-absent");
    expect(grounded).toHaveLength(1);
    expect(grounded[0]).toMatchObject({ entityId: "e-aurel", exact: true, docFreq: 3 });
  });

  test("prefers an exact normalized match over a token-subset match", () => {
    const grounded = groundBridgeNames({
      named: ["Aurel scanners", "Aurel"],
      index: SUBJECT_INDEX,
    });
    // "Aurel" exactly matches e-aurel-alt; "Aurel scanners" exactly matches
    // e-aurel. Both are exact, so rarity decides: df 2 before df 3.
    expect(grounded.map((hit) => hit.entityId)).toEqual(["e-aurel-alt", "e-aurel"]);
    expect(grounded.every((hit) => hit.exact)).toBe(true);
  });

  test("a multi-token name grounds a superset row as a subset hit", () => {
    const grounded = groundBridgeNames({
      named: ["Aurel scanners qualification"],
      index: SUBJECT_INDEX,
    });
    // No row contains "qualification", so nothing grounds.
    expect(grounded).toEqual([]);
    const subset = groundBridgeNames({
      named: ["Node-3 silicon"],
      index: SUBJECT_INDEX,
    });
    expect(subset).toHaveLength(1);
    expect(subset[0]).toMatchObject({
      entityId: "e-node3",
      exact: false,
      matched: "node-3 silicon",
    });
  });

  test("dedupes by entity, orders by (exact, df, id) and honours maxHits", () => {
    const index: BridgeNameIndexEntry[] = [
      { entityId: "e-b", surface: "Wide surface", normalized: "wide surface", docFreq: 2 },
      { entityId: "e-a", surface: "Wide surface", normalized: "wide surface", docFreq: 2 },
      { entityId: "e-c", surface: "Wide surface two", normalized: "wide surface two", docFreq: 4 },
    ];
    const grounded = groundBridgeNames({ named: ["Wide surface"], index });
    expect(grounded.map((hit) => hit.entityId)).toEqual(["e-a", "e-b", "e-c"]);
    expect(groundBridgeNames({ named: ["Wide surface"], index, maxHits: 1 }).map((hit) => hit.entityId)).toEqual(["e-a"]);
    expect(groundBridgeNames({ named: ["Wide surface"], index: [] })).toEqual([]);
    expect(groundBridgeNames({ named: [], index })).toEqual([]);
  });
});

describe("wave35 leaf D: orderByChainCitation", () => {
  test("orders passages by hop, then position inside the hop", () => {
    const items = [
      { id: "hop3", round: 3, position: 0 },
      { id: "hop1b", round: 1, position: 1 },
      { id: "hop2", round: 2, position: 0 },
      { id: "hop1a", round: 1, position: 0 },
    ];
    const ordered = orderByChainCitation(
      items,
      (item) => item.round,
      (item) => item.position,
    );
    expect(ordered.map((item) => item.id)).toEqual(["hop1a", "hop1b", "hop2", "hop3"]);
    // The input is never mutated: a stable copy is returned.
    expect(items.map((item) => item.id)).toEqual(["hop3", "hop1b", "hop2", "hop1a"]);
  });

  test("ties keep the original index and non-finite hops sort last", () => {
    const items = [
      { id: "z", round: Number.NaN, position: 0 },
      { id: "a", round: 1, position: 0 },
      { id: "b", round: 1, position: 0 },
    ];
    expect(
      orderByChainCitation(
        items,
        (item) => item.round,
        (item) => item.position,
      ).map((item) => item.id),
    ).toEqual(["a", "b", "z"]);
  });
});

// ---------------------------------------------------------------------------
// 4. Post-selection organizers
// ---------------------------------------------------------------------------

const ASPECT_CANDIDATES: AspectCandidate[] = [
  { id: "a-price", score: 0.9, entity: "Alpha", aspect: "price" },
  { id: "a-lead", score: 0.5, entity: "Alpha", aspect: "lead time" },
  { id: "b-price", score: 0.8, entity: "Beta", aspect: "price" },
  { id: "a-price-2", score: 0.7, entity: "alpha", aspect: "Price" },
  { id: "off-axis", score: 1, entity: "Gamma", aspect: "price" },
  { id: "no-entity", score: 0.6, aspect: "price" },
];

describe("wave35 leaf D: assembleAspectEntityMatrix", () => {
  test("fills one cell per entity × aspect, highest score first", () => {
    const result = assembleAspectEntityMatrix(ASPECT_CANDIDATES, {
      entities: ["Alpha", "Beta"],
      aspects: ["price", "lead time"],
      slots: 5,
    });
    // Alpha/price has two candidates; the higher-scored one wins the cell.
    expect(result.cells).toEqual([
      { entity: "Alpha", aspect: "price", candidateId: "a-price" },
      { entity: "Alpha", aspect: "lead time", candidateId: "a-lead" },
      { entity: "Beta", aspect: "price", candidateId: "b-price" },
    ]);
    expect(result.filledCells).toBe(3);
    expect(result.missingCells).toBe(1);
    expect(result.missing).toEqual(["beta\u0000lead time"]);
    expect(result.order.map((entry) => entry.id)).toEqual([
      "a-price",
      "a-lead",
      "b-price",
      "off-axis",
      "a-price-2",
    ]);
  });

  test("is permutation-only: same identities, no duplicates, never beyond slots", () => {
    const result = assembleAspectEntityMatrix(ASPECT_CANDIDATES, {
      entities: ["Alpha", "Beta"],
      aspects: ["price", "lead time"],
      slots: 3,
    });
    expect(result.order).toHaveLength(3);
    for (const entry of result.order) {
      expect(ASPECT_CANDIDATES).toContain(entry);
      expect(entry).toBe(
        ASPECT_CANDIDATES.find((candidate) => candidate.id === entry.id) as AspectCandidate,
      );
    }
    expect(new Set(result.order.map((entry) => entry.id)).size).toBe(result.order.length);
    // `off-axis` (a non-axis entity) is never assigned to a cell.
    expect(result.cells.some((cell) => cell.candidateId === "off-axis")).toBe(false);
    expect(result.cells.some((cell) => cell.candidateId === "no-entity")).toBe(false);
  });

  test("a NaN score sorts strictly after every finite score", () => {
    const scored: AspectCandidate[] = [
      { id: "nan", score: Number.NaN },
      { id: "low", score: 0.1 },
      { id: "high", score: 0.9 },
    ];
    // No axes, so the whole window is the score-ordered fill.
    const result = assembleAspectEntityMatrix(scored, {
      entities: [],
      aspects: [],
      slots: 3,
    });
    expect(result.order.map((entry) => entry.id)).toEqual(["high", "low", "nan"]);
    // The NaN never leads, and the honest head of the window is preserved under
    // truncation.
    const truncated = assembleAspectEntityMatrix(scored, { entities: [], aspects: [], slots: 1 });
    expect(truncated.order.map((entry) => entry.id)).toEqual(["high"]);
  });

  test("reports every cell as missing when nothing matches, and handles slots 0", () => {
    const empty = assembleAspectEntityMatrix(ASPECT_CANDIDATES, {
      entities: ["Delta"],
      aspects: ["price", "lead time"],
      slots: 4,
    });
    expect(empty.cells).toEqual([]);
    expect(empty.filledCells).toBe(0);
    expect(empty.missingCells).toBe(2);
    expect(empty.order.map((entry) => entry.id)).toEqual(["off-axis", "a-price", "b-price", "a-price-2"]);
    expect(
      assembleAspectEntityMatrix(ASPECT_CANDIDATES, { entities: ["Alpha"], aspects: ["price"], slots: 0 })
        .order,
    ).toEqual([]);
  });
});

describe("wave35 leaf D: assembleChangePointTimeline", () => {
  const timeline = [
    { id: "t3", score: 0.4, validAtMs: 300 },
    { id: "t1", score: 0.5, validAtMs: 100 },
    { id: "t4", score: 0.9, validAtMs: 400 },
    { id: "t2", score: 0.6, validAtMs: 200 },
    { id: "undated", score: 0.95 },
  ];

  test("prioritizes the earliest anchor, the change points and the latest anchor", () => {
    const result = assembleChangePointTimeline(timeline, {
      slots: 5,
      supersedes: [{ older: "t2", newer: "t3" }],
    });
    expect(result.firstId).toBe("t1");
    expect(result.lastId).toBe("t4");
    expect(result.changePointIds).toEqual(["t2", "t3"]);
    expect(result.order.map((entry) => entry.id)).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
      "undated",
    ]);
  });

  test("cites the older value before the newer one even when timestamps disagree", () => {
    const reversed = [
      { id: "old", score: 0.1, validAtMs: 500 },
      { id: "new", score: 0.2, validAtMs: 100 },
    ];
    const result = assembleChangePointTimeline(reversed, {
      slots: 2,
      supersedes: [{ older: "old", newer: "new" }],
    });
    expect(result.changePointIds).toEqual(["old", "new"]);
    // The earliest *timestamp* is `new` (100), but it supersedes `old`, so the
    // chain's head leads the window: a superseded state is never cited after the
    // state that replaced it.
    expect(result.firstId).toBe("new");
    expect(result.lastId).toBe("old");
    expect(result.order.map((entry) => entry.id)).toEqual(["old", "new"]);
  });

  test("orders a supersession chain topologically, whatever the timestamps say", () => {
    // Reversed timestamps: x(300) -> y(200) -> z(100). A single-step pass emitted
    // `y, z, x`; the chain must read x, y, z.
    const chained = [
      { id: "x", score: 0.3, validAtMs: 300 },
      { id: "y", score: 0.2, validAtMs: 200 },
      { id: "z", score: 0.1, validAtMs: 100 },
    ];
    const result = assembleChangePointTimeline(chained, {
      slots: 3,
      supersedes: [
        { older: "x", newer: "y" },
        { older: "y", newer: "z" },
      ],
    });
    expect(result.changePointIds).toEqual(["x", "y", "z"]);
    const position = (id: string): number => result.order.findIndex((entry) => entry.id === id);
    expect(position("x")).toBeLessThan(position("y"));
    expect(position("y")).toBeLessThan(position("z"));
    // The whole window is the chain, in chain order.
    expect(result.order.map((entry) => entry.id)).toEqual(["x", "y", "z"]);
    // A supersession cycle has no topological order; the residue is still cited
    // chronologically, never dropped.
    const cyclic = assembleChangePointTimeline(
      [
        { id: "c1", score: 0.3, validAtMs: 100 },
        { id: "c2", score: 0.2, validAtMs: 200 },
      ],
      {
        slots: 2,
        supersedes: [
          { older: "c1", newer: "c2" },
          { older: "c2", newer: "c1" },
        ],
      },
    );
    expect(cyclic.changePointIds).toEqual(["c1", "c2"]);
    expect(cyclic.order.map((entry) => entry.id)).toEqual(["c1", "c2"]);
  });

  test("a NaN score sorts strictly after every finite score", () => {
    const scored = [
      { id: "nan", score: Number.NaN },
      { id: "low", score: 0.1 },
      { id: "high", score: 0.9 },
    ];
    const result = assembleChangePointTimeline(scored, { slots: 3 });
    expect(result.order.map((entry) => entry.id)).toEqual(["high", "low", "nan"]);
    expect(result.firstId).toBeUndefined();
    expect(result.lastId).toBeUndefined();
  });

  test("is permutation-only, truncates to slots and ignores unknown pairs", () => {
    const result = assembleChangePointTimeline(timeline, {
      slots: 3,
      supersedes: [{ older: "t2", newer: "missing" }],
    });
    expect(result.order).toHaveLength(3);
    for (const entry of result.order) {
      expect(entry).toBe(
        timeline.find((candidate) => candidate.id === entry.id) as (typeof timeline)[number],
      );
    }
    expect(result.changePointIds).toEqual([]);
    expect(
      assembleChangePointTimeline(timeline, { slots: 0 }).order,
    ).toEqual([]);
    const undatedOnly = assembleChangePointTimeline(
      [
        { id: "x", score: 0.1 },
        { id: "y", score: 0.9 },
      ],
      { slots: 2 },
    );
    expect(undatedOnly.firstId).toBeUndefined();
    expect(undatedOnly.lastId).toBeUndefined();
    expect(undatedOnly.order.map((entry) => entry.id)).toEqual(["y", "x"]);
  });
});

// ---------------------------------------------------------------------------
// 5. Routing fixes
// ---------------------------------------------------------------------------

/** The Wave 34 4-hop temporal comparison that was mis-routed. */
const FOUR_HOP_COMPARISON =
  "Which film has the director who was born earlier, Film A or Film B?";

function nestedComparison(hops: number) {
  return {
    kind: "nested_multihop" as const,
    subQueries: [
      "film a director",
      "director birth date",
      "film b director",
      "compare birth dates",
    ].slice(0, hops),
    anchorEntities: ["Film A", "Film B"],
  };
}

describe("wave35 leaf D: nested comparison routes to deep_mediated", () => {
  test("a 4-hop nested comparison gets depth 4, not comparative_dual's depth 2", () => {
    const policy = choosePolicy({
      query: FOUR_HOP_COMPARISON,
      confidence: 0.4,
      decomposition: nestedComparison(3),
    });
    expect(policy.profile).toBe("deep_mediated");
    expect(policy.maxDepth).toBe(4);
    expect(policy.heavyRounds).toBe(4);
    expect(policy.maxLlmCalls).toBe(4);
    expect(policy.useCommunityIndex).toBe(false);
    expect(policy.reasonCode).toBe("escalated:deep_mediated");
    // Red proof: the two-arm shape alone routes to `comparative_dual` (depth 2),
    // which is exactly what the pre-fix branch order did with this query.
    const twoArm = choosePolicy({
      query: FOUR_HOP_COMPARISON,
      confidence: 0.4,
      decomposition: {
        kind: "comparison",
        subQueries: ["film a director", "film b director"],
        anchorEntities: ["Film A", "Film B"],
      },
      isComparison: true,
    });
    expect(twoArm.profile).toBe("comparative_dual");
    expect(twoArm.maxDepth).toBe(2);
  });

  test("the chain outranks the comparison rung but not the caller's global flag", () => {
    const comparisonFlagged = choosePolicy({
      query: FOUR_HOP_COMPARISON,
      confidence: 0.4,
      decomposition: nestedComparison(4),
      isComparison: true,
    });
    expect(comparisonFlagged.profile).toBe("deep_mediated");
    expect(comparisonFlagged.maxDepth).toBe(4);
    // The caller's explicit global flag still outranks the chain: it states a
    // cross-document synthesis need the chain shape must not swallow.
    const globalFlagged = choosePolicy({
      query: FOUR_HOP_COMPARISON,
      confidence: 0.4,
      decomposition: nestedComparison(4),
      isGlobal: true,
    });
    expect(globalFlagged.profile).toBe("global_synthesis");
  });

  test("a shallow (two-hop) comparison keeps the two-arm route", () => {
    const policy = choosePolicy({
      query: "Compare Film A and Film B",
      confidence: 0.4,
      decomposition: nestedComparison(2),
    });
    expect(policy.profile).toBe("comparative_dual");
    expect(policy.maxDepth).toBe(2);
    expect(policy.armHeadDepth).toBe(2);
  });
});

describe("wave35 leaf D: comparative targets with codes and paired names", () => {
  const CODES_QUERY =
    "How did the two Aurel scanners compare after qualification, and what did the first Node-3 silicon run show?";

  test("an explicitly paired named target is a named comparison", () => {
    expect(isComparativeQuery(CODES_QUERY)).toBe(true);
    expect(hasNamedComparisonTargets(CODES_QUERY)).toBe(true);
    // The compound cue alone matched it; the comparison arms must win.
    expect(isGlobalSynthesisQuery(CODES_QUERY)).toBe(false);
    const policy = choosePolicy({
      query: CODES_QUERY,
      confidence: 0.5,
      // The router folds the synthesis cue into `isGlobal`; comparison wins.
      isGlobal: true,
    });
    expect(policy.profile).toBe("comparative_dual");
    expect(policy.reasonCode).toBe("escalated:comparative_dual");
  });

  test("two alphanumeric technical codes are two compared targets", () => {
    expect(hasNamedComparisonTargets("Compare Node-3 with Node-4 yields")).toBe(true);
    expect(
      choosePolicy({ query: "Compare Node-3 with Node-4 yields", confidence: 0.4 }).profile,
    ).toBe("comparative_dual");
  });

  test("German paired targets are recognised too", () => {
    expect(hasNamedComparisonTargets("Wie unterscheiden sich die beiden Aurel Scanner?")).toBe(true);
    expect(hasNamedComparisonTargets("Was ist der Unterschied zwischen zwei Aurel Laeufen?")).toBe(true);
  });

  test("a broad non-named comparison still routes to global_synthesis", () => {
    for (const query of [
      "Compare the two approaches overall.",
      "Compare the approaches overall",
      "What are the key differences between the two eras?",
    ]) {
      expect(hasNamedComparisonTargets(query)).toBe(false);
      expect(isGlobalSynthesisQuery(query)).toBe(true);
      expect(choosePolicy({ query, confidence: 0.2, isGlobal: true }).profile).toBe(
        "global_synthesis",
      );
    }
  });
});

describe("wave35 leaf D: WikiSetRisk fragmentation hook", () => {
  /** A window that is overwhelmingly crisp for one short question. */
  const CRISP_WINDOW: FastPassCandidate[] = [
    candidate("doc://run", 0, "The run reported the measured value.", 0.9, 0.9),
    candidate("doc://other", 0, "The other passage names the second run.", 0.5, 0.5),
    candidate("doc://third", 0, "A third passage adds nothing.", 0.3, 0.3),
  ];

  const COMPARISON_QUERY = "Compare the Aurel scanner with the Node-3 run on yield";

  const comparison = {
    kind: "comparison" as const,
    subQueries: ["aurel scanner yield", "node-3 run yield"],
    anchorEntities: ["Aurel", "Node-3"],
  };

  test("absent fragmentation is the pre-Wave-35 router", () => {
    const implicit = assessConfidence({ query: COMPARISON_QUERY, fusedTop5: CRISP_WINDOW });
    const explicitUndefined = assessConfidence({
      query: COMPARISON_QUERY,
      fusedTop5: CRISP_WINDOW,
      fragmentation: undefined,
    });
    expect(implicit).toEqual(explicitUndefined);
    expect(implicit.components.setFragmented).toBe(false);
    expect(routeQuery(implicit, TAU).route).toBe("routed_fast");
  });

  test("a fragmented multi-hop set escalates with set_fragmented", () => {
    const fragmented = assessConfidence({
      query: COMPARISON_QUERY,
      fusedTop5: CRISP_WINDOW,
      decomposition: comparison,
      fragmentation: 0.8,
    });
    expect(fragmented.components.setFragmented).toBe(true);
    expect(fragmented.components.isMultihopOrGlobal).toBe(true);
    const decision = routeQuery(fragmented, TAU);
    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes).toContain("set_fragmented");
    // The same window without the signal is the crisp fast route, so the veto —
    // not the decomposition — is what escalated it.
    const withoutSignal = assessConfidence({
      query: COMPARISON_QUERY,
      fusedTop5: CRISP_WINDOW,
      decomposition: comparison,
    });
    expect(withoutSignal.components.setFragmented).toBe(false);
    expect(routeQuery(withoutSignal, TAU).route).toBe("routed_fast");
    expect(withoutSignal.confidence).toBeGreaterThan(fragmented.confidence);
  });

  test("a fragmented simple question and a connected multi-hop set are untouched", () => {
    const simple = assessConfidence({
      query: "Who directed Cinderlight?",
      fusedTop5: CRISP_WINDOW,
      decomposition: { kind: "simple", subQueries: [], anchorEntities: [] },
      fragmentation: 0.9,
    });
    expect(simple.components.setFragmented).toBe(false);
    const connected = assessConfidence({
      query: COMPARISON_QUERY,
      fusedTop5: CRISP_WINDOW,
      decomposition: comparison,
      fragmentation: 0.25,
    });
    expect(connected.components.setFragmented).toBe(false);
    expect(routeQuery(connected, TAU).route).toBe("routed_fast");
    // Below tau the signal only ever adds a reason code, never removes one.
    const low = assessConfidence({
      query: COMPARISON_QUERY,
      fusedTop5: [candidate("doc://weak", 0, "Unrelated prose.", 0.1, 0.1)],
      decomposition: comparison,
      fragmentation: 0.8,
    });
    const decision = routeQuery(low, TAU);
    expect(decision.route).toBe("escalated");
    expect(decision.reasonCodes).toContain("set_fragmented");
    expect(decision.reasonCodes).toContain("multihop_or_global_cue");
  });
});
