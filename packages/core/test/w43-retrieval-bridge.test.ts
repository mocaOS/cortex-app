/**
 * Wave 43 slice `w43-g-retrieval-bridge-adapters`.
 *
 * Red-proof tests for the two pure retrieval-bridge adapters:
 *
 *  1. `expandMultiHopBridgeCandidates` — 4-hop hidden bridge discovery where
 *     `A -> B -> C -> D` and `D` is missing from top-10. Frontier expansion on
 *     the hop-2 bridge `C` makes depth-4 target `D` discoverable, while
 *     `maxDepth: 2` (positive control) misses it. I11 negative control: an
 *     `untrusted_external` bridge `C` blocks both `C` and `D`, while the
 *     identical trusted fixture discovers `D`.
 *  2. `applyCoverageConstrainedSynthesis` — 8 candidates across 4 facets with
 *     independent corroboration from two distinct documents (cosine 0.93) vs
 *     same-document chunk paraphrases (`doc://x#chunk1` / `doc://x?part=2#chunk2`,
 *     cosine 0.93): keeps both distinct-source documents, drops the same-source
 *     duplicate chunk, preserves the protected head, preserves contested pairs,
 *     and respects the hard `k` upper bound (OB-12).
 */

import { describe, expect, test } from "bun:test";

import {
  applyCoverageConstrainedSynthesis,
  BRIDGE_MAX_CHAIN_BOOST,
  expandMultiHopBridgeCandidates,
  type ExpandNeighborsFn,
  type RetrievalBridgeNeighbor,
  type SynthesisCandidateInput,
} from "../src/w43-retrieval-bridge.ts";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function edge(
  id: string,
  weight: number,
  overrides: Partial<RetrievalBridgeNeighbor> = {},
): RetrievalBridgeNeighbor {
  return { id, weight, ...overrides };
}

function adjacencyOf(
  entries: Record<string, RetrievalBridgeNeighbor[]>,
): Map<string, RetrievalBridgeNeighbor[]> {
  return new Map(Object.entries(entries));
}

function unitVector(length: number, entries: Record<number, number>): Float32Array {
  const vector = new Float32Array(length);
  for (const [index, value] of Object.entries(entries)) {
    vector[Number(index)] = value;
  }
  let norm = 0;
  for (const value of vector) norm += value * value;
  const magnitude = Math.sqrt(norm);
  if (magnitude > 0) {
    for (let index = 0; index < vector.length; index += 1) {
      vector[index] = (vector[index] ?? 0) / magnitude;
    }
  }
  return vector;
}

/** Unit basis vector on `axis` in an 8-dimensional space. */
function axisVector(axis: number): Float32Array {
  return unitVector(8, { [axis]: 1 });
}

/** Vector at cosine `cos` to `baseAxis`, residual on `orthAxis`. */
function vectorAtCosine(
  baseAxis: number,
  orthAxis: number,
  cos: number,
): Float32Array {
  const clamped = Math.max(-1, Math.min(1, cos));
  return unitVector(8, {
    [baseAxis]: clamped,
    [orthAxis]: Math.sqrt(Math.max(0, 1 - clamped * clamped)),
  });
}

function cosine(left: Float32Array | undefined, right: Float32Array | undefined): number {
  if (left === undefined || right === undefined) return 0;
  const length = Math.min(left.length, right.length);
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < length; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm <= 0 || rightNorm <= 0) return 0;
  return dot / Math.sqrt(leftNorm * rightNorm);
}

// ---------------------------------------------------------------------------
// 1. expandMultiHopBridgeCandidates
// ---------------------------------------------------------------------------

describe("expandMultiHopBridgeCandidates — depth 3/4 hidden bridge discovery", () => {
  /**
   * A -> B -> C -> D. Seeds A/B plus high-scoring disconnected distractors are
   * in the pre-rerank window; C is the hop-2 frontier whose adjacency is not in
   * the base map; D is the hidden depth-4 target missing from top-10.
   */
  function bridgeFixture() {
    const baseScores = new Map<string, number>([
      ["A", 0.95],
      ["B", 0.3],
      ["C", 0.25],
      ["D", 0.02],
      // Disconnected top-ranked distractors.
      ["X1", 0.9],
      ["X2", 0.85],
      ["X3", 0.8],
      ["X4", 0.75],
      ["X5", 0.7],
    ]);
    const adjacency = adjacencyOf({
      A: [edge("B", 0.92)],
      B: [edge("C", 0.9)],
      X1: [edge("X2", 0.1)],
    });
    const expandCalls: string[][] = [];
    const expandNeighbors: ExpandNeighborsFn = (ids) => {
      expandCalls.push([...ids]);
      const fetched = new Map<string, readonly { id: string; weight: number }[]>();
      if (ids.includes("B")) fetched.set("B", [{ id: "C", weight: 0.9 }]);
      if (ids.includes("C")) fetched.set("C", [{ id: "D", weight: 0.88 }]);
      return fetched;
    };
    const existingCandidateIds = new Set(["A", "B", "X1", "X2", "X3", "X4", "X5"]);
    return { baseScores, adjacency, expandNeighbors, expandCalls, existingCandidateIds };
  }

  test("depth 4 with frontier expansion discovers hidden target D (missing from top-10)", () => {
    const fixture = bridgeFixture();
    const result = expandMultiHopBridgeCandidates({
      seedIds: ["A", "X1"],
      existingCandidateIds: fixture.existingCandidateIds,
      baseScores: fixture.baseScores,
      adjacency: fixture.adjacency,
      expandNeighbors: fixture.expandNeighbors,
      integrityByEvidenceId: new Map(),
      maxDepth: 4,
    });

    expect(result.addedCandidateIds).toContain("D");
    // Novel bridge ids only: never re-add anything already in the window.
    for (const id of result.addedCandidateIds) {
      expect(fixture.existingCandidateIds.has(id)).toBe(false);
    }
    expect(result.addedCandidateIds).not.toContain("A");
    expect(result.addedCandidateIds).not.toContain("B");

    // Discovery came from a verified depth-4 chain, not a depth-2 prefix.
    expect(
      result.chains.some(
        (chain) => chain.depth === 4 && chain.nodes.join(",") === "A,B,C,D",
      ),
    ).toBe(true);

    // Chain boost is bounded to [0, 0.15] and covers the target.
    expect(result.chainBoostByEvidenceId.has("D")).toBe(true);
    for (const boost of result.chainBoostByEvidenceId.values()) {
      expect(boost).toBeGreaterThan(0);
      expect(boost).toBeLessThanOrEqual(BRIDGE_MAX_CHAIN_BOOST);
    }

    // Frontier expansion was bounded by the top-16 cap.
    for (const call of fixture.expandCalls) {
      expect(call.length).toBeLessThanOrEqual(16);
    }
  });

  test("positive control: maxDepth 2 misses D (no frontier expansion, no depth-3/4 candidates)", () => {
    const fixture = bridgeFixture();
    const result = expandMultiHopBridgeCandidates({
      seedIds: ["A", "X1"],
      existingCandidateIds: fixture.existingCandidateIds,
      baseScores: fixture.baseScores,
      adjacency: fixture.adjacency,
      expandNeighbors: fixture.expandNeighbors,
      integrityByEvidenceId: new Map(),
      maxDepth: 2,
    });

    expect(result.addedCandidateIds).not.toContain("D");
    expect(result.addedCandidateIds).toEqual([]);
    expect(result.chainBoostByEvidenceId.size).toBe(0);
    expect(fixture.expandCalls).toEqual([]);
  });

  test("depth 3 stops at C and cannot reach D", () => {
    const fixture = bridgeFixture();
    const result = expandMultiHopBridgeCandidates({
      seedIds: ["A", "X1"],
      existingCandidateIds: fixture.existingCandidateIds,
      baseScores: fixture.baseScores,
      adjacency: fixture.adjacency,
      expandNeighbors: fixture.expandNeighbors,
      integrityByEvidenceId: new Map(),
      maxDepth: 3,
    });

    expect(result.addedCandidateIds).toContain("C");
    expect(result.addedCandidateIds).not.toContain("D");
    for (const chain of result.chains) {
      expect(chain.depth).toBeLessThanOrEqual(3);
      expect(chain.nodes).not.toContain("D");
    }
  });

  test("caps added candidates at maxAddedCandidates", () => {
    const fixture = bridgeFixture();
    const reduced = expandMultiHopBridgeCandidates({
      seedIds: ["A", "X1"],
      existingCandidateIds: fixture.existingCandidateIds,
      baseScores: fixture.baseScores,
      adjacency: fixture.adjacency,
      expandNeighbors: fixture.expandNeighbors,
      integrityByEvidenceId: new Map(),
      maxDepth: 4,
      maxAddedCandidates: 1,
    });
    expect(reduced.addedCandidateIds).toHaveLength(1);

    // C is already in the window; only the depth-4 target D is novel.
    const existing = new Set([...fixture.existingCandidateIds, "C"]);
    const uncapped = expandMultiHopBridgeCandidates({
      seedIds: ["A", "X1"],
      existingCandidateIds: existing,
      baseScores: fixture.baseScores,
      adjacency: fixture.adjacency,
      expandNeighbors: fixture.expandNeighbors,
      integrityByEvidenceId: new Map(),
      maxDepth: 4,
      maxAddedCandidates: 8,
    });
    expect(uncapped.addedCandidateIds).toEqual(["D"]);

    const capped = expandMultiHopBridgeCandidates({
      seedIds: ["A", "X1"],
      existingCandidateIds: existing,
      baseScores: fixture.baseScores,
      adjacency: fixture.adjacency,
      expandNeighbors: fixture.expandNeighbors,
      integrityByEvidenceId: new Map(),
      maxDepth: 4,
      maxAddedCandidates: 0,
    });
    expect(capped.addedCandidateIds).toEqual([]);
  });

  test("deterministic under reordered seed and existing inputs", () => {
    const fixture = bridgeFixture();
    const first = expandMultiHopBridgeCandidates({
      seedIds: ["A", "X1"],
      existingCandidateIds: fixture.existingCandidateIds,
      baseScores: fixture.baseScores,
      adjacency: fixture.adjacency,
      expandNeighbors: fixture.expandNeighbors,
      integrityByEvidenceId: new Map(),
      maxDepth: 4,
    });
    const second = expandMultiHopBridgeCandidates({
      seedIds: ["X1", "A"],
      existingCandidateIds: new Set([...fixture.existingCandidateIds].reverse()),
      baseScores: fixture.baseScores,
      adjacency: fixture.adjacency,
      expandNeighbors: fixture.expandNeighbors,
      integrityByEvidenceId: new Map(),
      maxDepth: 4,
    });

    expect(second.addedCandidateIds).toEqual(first.addedCandidateIds);
    expect([...second.chainBoostByEvidenceId.entries()]).toEqual([
      ...first.chainBoostByEvidenceId.entries(),
    ]);
    expect(second.chains.map((chain) => chain.nodes)).toEqual(
      first.chains.map((chain) => chain.nodes),
    );
  });
});

describe("expandMultiHopBridgeCandidates — I11 poisoning isolation", () => {
  function poisonedFixture() {
    return {
      seedIds: ["A"],
      existingCandidateIds: new Set(["A", "B", "X1", "X2", "X3", "X4", "X5"]),
      baseScores: new Map<string, number>([
        ["A", 0.95],
        ["B", 0.3],
        ["C", 0.25],
        ["D", 0.02],
        ["X1", 0.9],
        ["X2", 0.85],
        ["X3", 0.8],
        ["X4", 0.75],
        ["X5", 0.7],
      ]),
      adjacency: adjacencyOf({
        A: [edge("B", 0.92)],
        B: [edge("C", 0.9)],
      }),
      expandNeighbors: ((ids: readonly string[]) => {
        const fetched = new Map<string, readonly { id: string; weight: number }[]>();
        if (ids.includes("C")) fetched.set("C", [{ id: "D", weight: 0.88 }]);
        return fetched;
      }) as ExpandNeighborsFn,
      maxDepth: 4 as const,
    };
  }

  test("trusted fixture discovers D through hop-2 bridge C", () => {
    const fixture = poisonedFixture();
    const result = expandMultiHopBridgeCandidates({
      ...fixture,
      integrityByEvidenceId: new Map([["A", "verified"], ["D", "agent_derived"]]),
    });
    expect(result.addedCandidateIds).toContain("D");
    expect(result.chainBoostByEvidenceId.has("D")).toBe(true);
  });

  test("untrusted hop-2 bridge C blocks both C and D (negative control)", () => {
    const fixture = poisonedFixture();
    const result = expandMultiHopBridgeCandidates({
      ...fixture,
      integrityByEvidenceId: new Map([["C", "untrusted_external"]]),
    });

    expect(result.addedCandidateIds).not.toContain("C");
    expect(result.addedCandidateIds).not.toContain("D");
    expect(
      result.chains.some(
        (chain) => chain.nodes.includes("C") || chain.nodes.includes("D"),
      ),
    ).toBe(false);
    expect(result.chainBoostByEvidenceId.has("C")).toBe(false);
    expect(result.chainBoostByEvidenceId.has("D")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 2. applyCoverageConstrainedSynthesis
// ---------------------------------------------------------------------------

describe("applyCoverageConstrainedSynthesis — corroboration vs same-source duplication", () => {
  /**
   * 8 candidates across 4 facets:
   *  - doc-a (facet A) and doc-b (facets A+B) are DISTINCT documents with
   *    cosine 0.93 — independent corroboration for facet A.
   *  - doc-x#chunk1 and doc-x?part=2#chunk2 are two chunks of the SAME document
   *    (`doc://x`) with cosine 0.93 — same-source paraphrase duplicate.
   *  - doc-c / doc-d are contested claims on facet D (must be preserved together).
   *  - doc-e (B) and doc-f (C) are low-ranked facet supports.
   */
  function synthesisPool(): SynthesisCandidateInput[] {
    return [
      {
        id: "doc-a#chunk1",
        score: 0.95,
        sourceUri: "doc://a#chunk1",
        principalId: "alice",
        facets: ["facet:A"],
        vector: axisVector(0),
      },
      {
        id: "doc-b#chunk1",
        score: 0.88,
        sourceUri: "doc://b#chunk1",
        principalId: "bob",
        facets: ["facet:A", "facet:B"],
        vector: vectorAtCosine(0, 1, 0.93),
      },
      {
        id: "doc-x#chunk1",
        score: 0.9,
        sourceUri: "doc://x#chunk1",
        principalId: "carol",
        facets: ["facet:C"],
        vector: axisVector(2),
      },
      {
        id: "doc-x#chunk2",
        score: 0.86,
        sourceUri: "doc://x?part=2#chunk2",
        principalId: "carol",
        facets: ["facet:C"],
        vector: vectorAtCosine(2, 3, 0.93),
      },
      {
        id: "doc-c#chunk1",
        score: 0.78,
        sourceUri: "doc://c#chunk1",
        principalId: "dana",
        facets: ["facet:D"],
        contradictsIds: ["doc-d#chunk1"],
        vector: axisVector(4),
      },
      {
        id: "doc-d#chunk1",
        score: 0.7,
        sourceUri: "doc://d#chunk1",
        principalId: "erin",
        facets: ["facet:D"],
        contradictsIds: ["doc-c#chunk1"],
        vector: axisVector(5),
      },
      {
        id: "doc-e#chunk1",
        score: 0.65,
        sourceUri: "doc://e#chunk1",
        principalId: "frank",
        facets: ["facet:B"],
        vector: axisVector(6),
      },
      {
        id: "doc-f#chunk1",
        score: 0.6,
        sourceUri: "doc://f#chunk1",
        principalId: "grace",
        facets: ["facet:C"],
        vector: axisVector(7),
      },
    ];
  }

  test("keeps both distinct-source docs, drops same-source chunk dup, preserves head and contested pair", () => {
    const pool = synthesisPool();
    // Sanity: the fixture really carries the two high-cosine relationships.
    expect(
      cosine(pool[0]?.vector, pool[1]?.vector),
    ).toBeCloseTo(0.93, 4);
    expect(
      cosine(pool[2]?.vector, pool[3]?.vector),
    ).toBeCloseTo(0.93, 4);

    const result = applyCoverageConstrainedSynthesis({
      candidates: pool,
      k: 5,
    });

    // Independent corroboration survives: BOTH distinct documents are kept.
    expect(result.selectedIds).toContain("doc-a#chunk1");
    expect(result.selectedIds).toContain("doc-b#chunk1");

    // Same-source paraphrase chunk is penalized and dropped, while its
    // document's first chunk survives.
    expect(result.selectedIds).toContain("doc-x#chunk1");
    expect(result.selectedIds).not.toContain("doc-x#chunk2");
    expect(result.droppedIds).toContain("doc-x#chunk2");

    // Protected head (default preserveTopHead = 2: top calibrated scores
    // doc-a#chunk1 0.95 and doc-x#chunk1 0.90) stays at the front.
    expect(result.selectedIds.slice(0, 2)).toEqual([
      "doc-a#chunk1",
      "doc-x#chunk1",
    ]);

    // Contested pair is preserved together in the selection.
    expect(result.selectedIds).toContain("doc-c#chunk1");
    expect(result.selectedIds).toContain("doc-d#chunk1");
    expect(result.preservedConflicts).toEqual([
      { a: "doc-c#chunk1", b: "doc-d#chunk1" },
    ]);

    // Independent corroboration pair is reported; x-chunks are same source.
    expect(result.corroboratedPairs).toHaveLength(1);
    expect(result.corroboratedPairs[0]).toMatchObject({
      a: "doc-a#chunk1",
      b: "doc-b#chunk1",
    });
    expect(result.corroboratedPairs[0]?.similarity ?? 0).toBeGreaterThanOrEqual(
      0.9,
    );

    // All 4 facets covered.
    expect(result.coverageFraction).toBe(1);

    // Hard k upper bound respected (OB-12).
    expect(result.selectedIds.length).toBeLessThanOrEqual(5);

    // orderedIds is a deterministic full permutation: selected then dropped.
    expect(result.orderedIds).toHaveLength(pool.length);
    expect(new Set(result.orderedIds).size).toBe(pool.length);
    expect(result.orderedIds.slice(0, result.selectedIds.length)).toEqual(
      result.selectedIds,
    );
    expect(
      result.orderedIds.slice(result.selectedIds.length),
    ).toEqual(result.droppedIds);
  });

  test("preserveTopHead protects the calibrated head from facet-only promotion (red-proof)", () => {
    const head: SynthesisCandidateInput = {
      id: "head",
      score: 0.95,
      sourceUri: "doc://head",
      // No facets: the coverage selector would not pick it at k = 1.
    };
    const facetCover: SynthesisCandidateInput = {
      id: "facet-cover",
      score: 0.5,
      sourceUri: "doc://cover",
      facets: ["facet:1", "facet:2", "facet:3", "facet:4"],
    };
    const candidates = [head, facetCover];

    const unprotected = applyCoverageConstrainedSynthesis({
      candidates,
      k: 1,
      preserveTopHead: 0,
    });
    expect(unprotected.selectedIds).toEqual(["facet-cover"]);
    expect(unprotected.coverageFraction).toBe(1);

    const protectedHead = applyCoverageConstrainedSynthesis({
      candidates,
      k: 1,
      preserveTopHead: 1,
    });
    expect(protectedHead.selectedIds).toEqual(["head"]);
    expect(protectedHead.selectedIds.length).toBe(1);
    expect(protectedHead.droppedIds).toEqual(["facet-cover"]);
  });

  test("hard k upper bound holds for fractional, small and non-positive k (OB-12)", () => {
    const pool = synthesisPool();

    for (const k of [1, 2, 3, 2.9]) {
      const result = applyCoverageConstrainedSynthesis({ candidates: pool, k });
      expect(result.selectedIds.length).toBeLessThanOrEqual(Math.floor(k));
      expect(result.selectedIds.length).toBeLessThanOrEqual(k);
      expect(new Set(result.orderedIds).size).toBe(pool.length);
    }

    const zero = applyCoverageConstrainedSynthesis({ candidates: pool, k: 0 });
    expect(zero.selectedIds).toEqual([]);
    expect(zero.droppedIds).toHaveLength(pool.length);
    expect(zero.orderedIds).toEqual(zero.droppedIds);
    expect(zero.coverageFraction).toBe(0);

    const negative = applyCoverageConstrainedSynthesis({ candidates: pool, k: -5 });
    expect(negative.selectedIds).toEqual([]);
    expect(negative.orderedIds).toHaveLength(pool.length);
  });

  test("deterministic under shuffled candidate order", () => {
    const pool = synthesisPool();
    const reference = applyCoverageConstrainedSynthesis({ candidates: pool, k: 5 });
    const shuffled = applyCoverageConstrainedSynthesis({
      candidates: [...pool].reverse(),
      k: 5,
    });

    expect(shuffled.selectedIds).toEqual(reference.selectedIds);
    expect(shuffled.droppedIds).toEqual(reference.droppedIds);
    expect(shuffled.orderedIds).toEqual(reference.orderedIds);
    expect(shuffled.coverageFraction).toBe(reference.coverageFraction);
    expect(shuffled.corroboratedPairs).toEqual(reference.corroboratedPairs);
    expect(shuffled.preservedConflicts).toEqual(reference.preservedConflicts);
  });
});
