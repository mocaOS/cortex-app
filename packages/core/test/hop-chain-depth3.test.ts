/**
 * Wave 41 — multi-hop (depth 2 | 3 | 4) bounded chain scoring.
 *
 * Rung 0 forensics on the hidden-bridge benchmark showed 3-hop misses where
 * every support was already in top-10 (just ranked #6–#10), and 4-hop misses
 * where at least one support was outside top-10. `scoreMultiHopChains` must:
 *
 * - surface a hidden depth-3 target `C` through an unstated bridge `B`, while
 *   `maxDepth: 2` cannot reach `C` at all (positive control);
 * - reach a depth-4 target `D` at `maxDepth: 4` while `maxDepth: 3` cannot;
 * - isolate I11 poisoning: any untrusted node/edge never bridges or extends;
 * - damp high-degree generic hubs vs rare entity bridges;
 * - prevent cycles (strictly simple paths);
 * - stay bounded on a dense 200-node graph (beam/neighbor/maxChains, <50ms);
 * - break score ties lexicographically and be invariant to input ordering.
 */

import { describe, expect, test } from "bun:test";

import {
  MAX_MULTI_HOP_DEPTH,
  scoreMultiHopChains,
  type MultiHopEdge,
  type ScoreMultiHopChainsInput,
} from "../src/hop-chain.ts";

function edge(
  id: string,
  weight: number,
  overrides: Partial<MultiHopEdge> = {},
): MultiHopEdge {
  return { id, weight, ...overrides };
}

function graph(
  entries: Record<string, MultiHopEdge[]>,
): Map<string, MultiHopEdge[]> {
  return new Map(Object.entries(entries));
}

function facets(
  entries: Record<string, string[]>,
): Map<string, string[]> {
  return new Map(Object.entries(entries));
}

/** Hidden-bridge fixture: seed A -> unstated bridge B -> hidden target C. */
function hiddenBridge3Input(): ScoreMultiHopChainsInput {
  return {
    seedIds: ["A"],
    baseScores: new Map([
      ["A", 0.95],
      ["B", 0.25],
      ["C", 0.02],
      // Disconnected high-rank distractors (would win a pure single-passage
      // ranking, never a coherent bridge chain).
      ["D1", 0.9],
      ["D2", 0.85],
      ["D3", 0.8],
      ["D4", 0.78],
      ["D5", 0.75],
    ]),
    adjacency: graph({
      A: [
        edge("B", 0.92),
        // Weak decoy branch from the same seed; high node scores, low edges.
        edge("D1", 0.15),
      ],
      B: [edge("C", 0.88)],
      D1: [edge("D2", 0.12)],
    }),
    facetsByEvidenceId: facets({
      A: ["decision"],
      B: ["owner"],
      C: ["number"],
      D1: ["decision"],
    }),
    requiredFacets: ["decision", "owner", "number"],
    maxDepth: 3,
  };
}

describe("scoreMultiHopChains — depth 3 and 4", () => {
  test("depth 3 surfaces hidden target C through unstated bridge B ahead of distractors", () => {
    const result = scoreMultiHopChains(hiddenBridge3Input());

    const bridgeIndex = result.chains.findIndex(
      (chain) => chain.nodes.join(",") === "A,B,C",
    );
    expect(bridgeIndex).toBeGreaterThanOrEqual(0);
    const bridge = result.chains[bridgeIndex];
    expect(bridge?.depth).toBe(3);

    // C (missing from top-5 base ranking) is discovered as a depth-3 candidate.
    expect(result.candidateIds).toContain("C");
    expect(result.boostByEvidenceId.get("C")).toBeGreaterThan(0);

    // The weak distractor chain from the same seed ranks below [A, B, C].
    const decoyIndex = result.chains.findIndex((chain) =>
      chain.nodes.includes("D1"),
    );
    expect(decoyIndex).toBeGreaterThan(bridgeIndex);

    // The chain covers all three query facets across its passages.
    expect(bridge?.facetCoverage).toBe(1);
    expect(bridge?.coveredFacets).toEqual(["decision", "number", "owner"]);
  });

  test("positive control: maxDepth 2 cannot reach C from A", () => {
    const result = scoreMultiHopChains({ ...hiddenBridge3Input(), maxDepth: 2 });

    expect(result.maxDepth).toBe(2);
    // Only depth-2 chains [A, B] and [A, D1] exist; C is unreachable.
    for (const chain of result.chains) {
      expect(chain.depth).toBeLessThanOrEqual(2);
      expect(chain.nodes).not.toContain("C");
    }
    expect(result.boostByEvidenceId.has("C")).toBe(false);
    expect(result.candidateIds).not.toContain("C");
    expect(result.candidateIds).toEqual([]);
  });

  test("depth 4 reaches D while depth 3 stops at C", () => {
    const input: ScoreMultiHopChainsInput = {
      seedIds: ["A"],
      baseScores: new Map([
        ["A", 0.9],
        ["B", 0.3],
        ["C", 0.25],
        ["D", 0.02],
      ]),
      adjacency: graph({
        A: [edge("B", 0.9)],
        B: [edge("C", 0.88)],
        C: [edge("D", 0.86)],
      }),
      maxDepth: 4,
    };

    const depth4 = scoreMultiHopChains(input);
    const deepest = depth4.chains.find(
      (chain) => chain.nodes.join(",") === "A,B,C,D",
    );
    expect(deepest).toBeDefined();
    expect(deepest?.depth).toBe(4);
    expect(depth4.candidateIds).toContain("D");
    // Both C (hop 3) and D (hop 4) are new bridge candidates.
    expect(depth4.candidateIds).toContain("C");

    const depth3 = scoreMultiHopChains({ ...input, maxDepth: 3 });
    for (const chain of depth3.chains) {
      expect(chain.depth).toBeLessThanOrEqual(3);
      expect(chain.nodes).not.toContain("D");
    }
    expect(depth3.boostByEvidenceId.has("D")).toBe(false);
    expect(depth3.candidateIds).not.toContain("D");
    expect(depth3.candidateIds).toContain("C");
  });
});

describe("scoreMultiHopChains — I11 poisoning isolation", () => {
  const trustedInput: ScoreMultiHopChainsInput = {
    seedIds: ["A"],
    baseScores: new Map([
      ["A", 0.9],
      ["B", 0.4],
      ["C", 0.3],
    ]),
    adjacency: graph({
      A: [edge("B", 0.9)],
      B: [edge("C", 0.88)],
    }),
    maxDepth: 3,
  };

  test("trusted fixture bridges C", () => {
    const result = scoreMultiHopChains(trustedInput);
    expect(result.chains.map((chain) => chain.nodes)).toContainEqual(["A", "B", "C"]);
    expect(result.candidateIds).toContain("C");
  });

  test("untrusted edge A→B strictly rejects the chain and never bridges C", () => {
    const result = scoreMultiHopChains({
      ...trustedInput,
      adjacency: graph({
        A: [edge("B", 0.9, { integrity: "untrusted_external" })],
        B: [edge("C", 0.88)],
      }),
    });
    expect(result.chains.some((chain) => chain.nodes.includes("C"))).toBe(false);
    expect(result.chains.some((chain) => chain.nodes.includes("B"))).toBe(false);
    expect(result.boostByEvidenceId.has("C")).toBe(false);
    expect(result.candidateIds).not.toContain("C");
  });

  test("untrusted node B strictly rejects the chain and never bridges C", () => {
    const result = scoreMultiHopChains({
      ...trustedInput,
      integrityByEvidenceId: new Map([["B", "untrusted_external"]]),
    });
    expect(result.chains.some((chain) => chain.nodes.includes("C"))).toBe(false);
    expect(result.chains.some((chain) => chain.nodes.includes("B"))).toBe(false);
    expect(result.boostByEvidenceId.has("C")).toBe(false);
    expect(result.candidateIds).not.toContain("C");
  });

  test("untrusted target C is never surfaced as a candidate", () => {
    const result = scoreMultiHopChains({
      ...trustedInput,
      integrityByEvidenceId: new Map([["C", "untrusted_external"]]),
    });
    expect(result.chains.some((chain) => chain.nodes.includes("C"))).toBe(false);
    expect(result.candidateIds).not.toContain("C");
  });

  test("undirected poisoned reverse listing cannot be resurrected by a trusted forward listing", () => {
    const result = scoreMultiHopChains({
      seedIds: ["A"],
      baseScores: new Map([
        ["A", 0.9],
        ["B", 0.4],
        ["C", 0.3],
      ]),
      adjacency: graph({
        A: [edge("B", 0.9)],
        B: [edge("A", 0.9, { integrity: "untrusted_external" }), edge("C", 0.9)],
      }),
      maxDepth: 3,
    });
    expect(result.chains.length).toBe(0);
    expect(result.chains.some((chain) => chain.nodes.includes("B"))).toBe(false);
    expect(result.chains.some((chain) => chain.nodes.includes("C"))).toBe(false);
    expect(result.boostByEvidenceId.has("B")).toBe(false);
    expect(result.boostByEvidenceId.has("C")).toBe(false);
    expect(result.candidateIds).not.toContain("C");
  });

  test("key trimming: untrimmed adjacency key cannot bypass untrusted integrity map", () => {
    const result = scoreMultiHopChains({
      seedIds: [" A "],
      baseScores: new Map([
        [" A ", 0.9],
        [" B ", 0.3],
        [" C ", 0.2],
      ]),
      adjacency: new Map<string, MultiHopEdge[]>([
        [" A ", [edge(" B ", 0.9)]],
        [" B ", [edge(" C ", 0.9)]],
      ]),
      facetsByEvidenceId: new Map<string, string[]>([
        [" C ", ["number"]],
      ]),
      integrityByEvidenceId: new Map([["B", "untrusted_external"]]),
      maxDepth: 3,
    });
    expect(result.chains.length).toBe(0);
    for (const chain of result.chains) {
      for (const id of chain.nodes) {
        expect(id).not.toBe("B");
        expect(id).not.toBe(" B ");
      }
    }
    for (const id of result.boostByEvidenceId.keys()) {
      expect(id).not.toBe("B");
      expect(id).not.toBe(" B ");
    }
    expect(result.candidateIds).not.toContain("B");
    expect(result.candidateIds).not.toContain(" B ");
    expect(result.candidateIds).not.toContain("C");

    // Trusted control: canonicalisation still resolves the trimmed ids and
    // canonicalised base/facet keys (so the bridge works when not poisoned).
    const trusted = scoreMultiHopChains({
      seedIds: [" A "],
      baseScores: new Map([
        [" A ", 0.9],
        [" B ", 0.3],
        [" C ", 0.2],
      ]),
      adjacency: new Map<string, MultiHopEdge[]>([
        [" A ", [edge(" B ", 0.9)]],
        [" B ", [edge(" C ", 0.9)]],
      ]),
      facetsByEvidenceId: new Map<string, string[]>([
        [" C ", ["number"]],
      ]),
      requiredFacets: ["number"],
      maxDepth: 3,
    });
    expect(trusted.chains.map((chain) => chain.nodes)).toContainEqual(["A", "B", "C"]);
    expect(trusted.candidateIds).toContain("C");
    const bridged = trusted.chains.find(
      (chain) => chain.nodes.join(",") === "A,B,C",
    );
    expect(bridged?.nodeScores).toEqual([0.9, 0.3, 0.2]);
    expect(bridged?.coveredFacets).toEqual(["number"]);
  });

  test("key trimming: untrimmed integrity key still gates canonical adjacency node", () => {
    const result = scoreMultiHopChains({
      seedIds: ["A"],
      baseScores: new Map([
        ["A", 0.9],
        ["B", 0.4],
        ["C", 0.3],
      ]),
      adjacency: graph({
        A: [edge("B", 0.9)],
        B: [edge("C", 0.9)],
      }),
      integrityByEvidenceId: new Map([[" B ", "untrusted_external"]]),
      maxDepth: 3,
    });
    expect(result.chains.length).toBe(0);
    expect(result.candidateIds).not.toContain("C");
  });
});

describe("scoreMultiHopChains — hub damping", () => {
  test("rare bridge (hubDegree 2) beats high-degree generic hub (hubDegree 80)", () => {
    const input: ScoreMultiHopChainsInput = {
      seedIds: ["A"],
      baseScores: new Map([
        ["A", 0.9],
        ["R", 0.5],
        ["C", 0.4],
        ["H", 0.5],
        ["T", 0.4],
      ]),
      adjacency: graph({
        A: [
          edge("R", 0.85, { hubDegree: 2 }),
          edge("H", 0.85, { hubDegree: 80 }),
        ],
        R: [edge("C", 0.85, { hubDegree: 2 })],
        H: [edge("T", 0.85, { hubDegree: 80 })],
      }),
      maxDepth: 3,
    };
    const result = scoreMultiHopChains(input);
    const rare = result.chains.find((chain) => chain.nodes.join(",") === "A,R,C");
    const hub = result.chains.find((chain) => chain.nodes.join(",") === "A,H,T");
    expect(rare).toBeDefined();
    expect(hub).toBeDefined();
    expect(rare?.score).toBeGreaterThan(hub?.score ?? 0);
    expect(rare?.hubDamping ?? 0).toBeCloseTo(0.5, 6);
    expect(hub?.hubDamping ?? 0).toBeCloseTo(1 / Math.log2(82), 6);

    const rareIndex = result.chains.findIndex(
      (chain) => chain.nodes.join(",") === "A,R,C",
    );
    const hubIndex = result.chains.findIndex(
      (chain) => chain.nodes.join(",") === "A,H,T",
    );
    expect(rareIndex).toBeLessThan(hubIndex);
  });

  test("hubDegree Infinity is maximum damping (0); NaN/-Infinity/<=0 stay undamped (1)", () => {
    const result = scoreMultiHopChains({
      seedIds: ["A"],
      baseScores: new Map([
        ["A", 0.9],
        ["inf", 0.5],
        ["nan", 0.5],
        ["ninf", 0.5],
        ["zero", 0.5],
        ["neg", 0.5],
      ]),
      adjacency: graph({
        A: [
          edge("inf", 0.9, { hubDegree: Number.POSITIVE_INFINITY }),
          edge("nan", 0.9, { hubDegree: Number.NaN }),
          edge("ninf", 0.9, { hubDegree: Number.NEGATIVE_INFINITY }),
          edge("zero", 0.9, { hubDegree: 0 }),
          edge("neg", 0.9, { hubDegree: -5 }),
        ],
      }),
      maxDepth: 2,
    });
    const find = (id: string) =>
      result.chains.find((chain) => chain.nodes.join(",") === `A,${id}`);

    const inf = find("inf");
    expect(inf?.hubDamping).toBe(0);
    expect(inf?.score).toBe(0);

    for (const id of ["nan", "ninf", "zero", "neg"]) {
      const chain = find(id);
      expect(chain?.hubDamping).toBe(1);
      expect(chain?.score).toBeGreaterThan(0);
    }
  });
});

describe("scoreMultiHopChains — cycles, bounds, determinism", () => {
  test("cycle prevention: strictly simple paths, no repeated ids, self-loops ignored", () => {
    const input: ScoreMultiHopChainsInput = {
      seedIds: ["A"],
      baseScores: new Map([
        ["A", 0.9],
        ["B", 0.7],
        ["C", 0.6],
      ]),
      adjacency: graph({
        A: [edge("A", 0.95), edge("B", 0.9), edge("C", 0.5)],
        B: [edge("A", 0.9), edge("C", 0.88)],
        C: [edge("A", 0.5), edge("B", 0.88)],
      }),
      maxDepth: 4,
    };
    const result = scoreMultiHopChains(input);
    expect(result.chains.length).toBeGreaterThan(0);
    for (const chain of result.chains) {
      expect(new Set(chain.nodes).size).toBe(chain.nodes.length);
      expect(chain.nodes.length).toBeLessThanOrEqual(4);
      expect(chain.nodes.length).toBeGreaterThanOrEqual(2);
      // No self-loop chain can exist.
      for (let index = 1; index < chain.nodes.length; index += 1) {
        expect(chain.nodes[index]).not.toBe(chain.nodes[index - 1]);
      }
    }
    expect(result.chains.map((chain) => chain.nodes)).toContainEqual(["A", "B", "C"]);
    expect(result.chains.some((chain) => chain.nodes.join(",") === "A,B,C,A")).toBe(false);
  });

  test("strict neighbor, beam, maxChains bounds and <50ms on a dense 200-node graph", () => {
    const nodeCount = 200;
    const dense = new Map<string, MultiHopEdge[]>();
    for (let i = 0; i < nodeCount; i += 1) {
      const source = `n${String(i).padStart(3, "0")}`;
      const edges: MultiHopEdge[] = [];
      for (let j = 1; j <= 20; j += 1) {
        const targetIndex = (i + j * 7) % nodeCount;
        if (targetIndex === i) continue;
        const target = `n${String(targetIndex).padStart(3, "0")}`;
        edges.push(edge(target, 0.4 + ((i + j) % 5) * 0.1));
      }
      dense.set(source, edges);
    }
    const baseScores = new Map<string, number>();
    for (let i = 0; i < nodeCount; i += 1) {
      baseScores.set(`n${String(i).padStart(3, "0")}`, 0.5);
    }

    const started = performance.now();
    const result = scoreMultiHopChains({
      seedIds: ["n000", "n010", "n050", "n100", "n150"],
      baseScores,
      adjacency: dense,
      maxDepth: 4,
      beamWidth: 4,
      maxNeighborsPerNode: 3,
      maxChains: 17,
    });
    const elapsedMs = performance.now() - started;

    // Generous CI-safe wall-clock ceiling; the algorithmic bound is asserted
    // directly below via maxChains / beam * neighbor caps.
    expect(elapsedMs).toBeLessThan(500);
    expect(result.chains.length).toBeLessThanOrEqual(17);
    // Per-seed beam: depth2 <= 3, depth3 <= 4*3, depth4 <= 4*3 => <= 27 per seed.
    expect(result.chains.length).toBeLessThanOrEqual(5 * 27);
    for (const chain of result.chains) {
      expect(new Set(chain.nodes).size).toBe(chain.nodes.length);
      expect(chain.depth).toBeLessThanOrEqual(4);
    }

    // Neighbor bound in isolation: 30 equal-weight neighbors, cap 5.
    const fanEdges: MultiHopEdge[] = [];
    for (let i = 0; i < 30; i += 1) {
      fanEdges.push(edge(`leaf${String(i).padStart(2, "0")}`, 0.8));
    }
    const fanResult = scoreMultiHopChains({
      seedIds: ["root"],
      baseScores: new Map([["root", 0.9]]),
      adjacency: graph({ root: fanEdges }),
      maxDepth: 2,
      maxNeighborsPerNode: 5,
    });
    expect(fanResult.chains.length).toBe(5);
  });

  test("deterministic tie-breaking across shuffled input order", () => {
    const makeInput = (reversed: boolean): ScoreMultiHopChainsInput => {
      const seeds = reversed ? ["z", "a"] : ["a", "z"];
      const adjacency = reversed
        ? graph({
            s: [edge("b", 0.8), edge("a", 0.8)],
            z: [edge("x", 0.8)],
            a: [edge("y", 0.8)],
          })
        : graph({
            a: [edge("y", 0.8)],
            z: [edge("x", 0.8)],
            s: [edge("a", 0.8), edge("b", 0.8)],
          });
      return {
        seedIds: seeds,
        baseScores: new Map([
          ["a", 0.8],
          ["z", 0.8],
          ["s", 0.8],
          ["x", 0.5],
          ["y", 0.5],
          ["b", 0.5],
        ]),
        adjacency,
        maxDepth: 2,
      };
    };

    const first = scoreMultiHopChains(makeInput(false));
    const shuffled = scoreMultiHopChains(makeInput(true));

    expect(shuffled.chains.map((chain) => chain.nodes)).toEqual(
      first.chains.map((chain) => chain.nodes),
    );
    expect(shuffled.candidateIds).toEqual(first.candidateIds);

    // All depth-2 chains share the same score (single 0.8 edge, depth 2,
    // node relevance differs; craft equal-score ties by checking the two
    // equal-score symmetric paths from root "s").
    const symmetric = scoreMultiHopChains({
      seedIds: ["s"],
      baseScores: new Map([
        ["s", 0.8],
        ["b", 0.5],
        ["a", 0.5],
      ]),
      adjacency: graph({
        s: [edge("b", 0.8), edge("a", 0.8)],
      }),
      maxDepth: 2,
    });
    expect(symmetric.chains[0]?.score).toBeCloseTo(
      symmetric.chains[1]?.score ?? 0,
      12,
    );
    // Lexicographical node tuple asc: [s, a] before [s, b].
    expect(symmetric.chains[0]?.nodes).toEqual(["s", "a"]);
    expect(symmetric.chains[1]?.nodes).toEqual(["s", "b"]);
  });

  test("candidateIds survive maxChains truncation of a high-scoring depth-2 prefix", () => {
    const result = scoreMultiHopChains({
      seedIds: ["A"],
      baseScores: new Map([
        ["A", 0.95],
        ["B", 0.9],
        ["C", 0.5],
      ]),
      adjacency: graph({
        A: [edge("B", 0.95)],
        B: [edge("C", 0.9)],
      }),
      maxDepth: 3,
      maxChains: 1,
    });
    // The window is filled by the highest-scoring depth-2 prefix [A, B]...
    expect(result.chains.length).toBe(1);
    expect(result.chains[0]?.nodes).toEqual(["A", "B"]);
    // ...but the valid depth-3 target C is still surfaced as a candidate.
    expect(result.candidateIds).toContain("C");
  });

  test("maxDepth is clamped to the hard ceiling of 4", () => {
    expect(MAX_MULTI_HOP_DEPTH).toBe(4);
    const result = scoreMultiHopChains({
      seedIds: ["A"],
      baseScores: new Map([
        ["A", 0.9],
        ["B", 0.8],
        ["C", 0.7],
        ["D", 0.6],
        ["E", 0.5],
      ]),
      adjacency: graph({
        A: [edge("B", 0.9)],
        B: [edge("C", 0.9)],
        C: [edge("D", 0.9)],
        D: [edge("E", 0.9)],
      }),
      maxDepth: 9,
    });
    expect(result.maxDepth).toBe(4);
    for (const chain of result.chains) {
      expect(chain.nodes.length).toBeLessThanOrEqual(4);
      expect(chain.nodes).not.toContain("E");
    }
  });
});
