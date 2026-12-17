/**
 * Wave 41 / Lever L — Coverage-Constrained Evidence-Set Selector.
 *
 * Red-proof tests for the defect surfaced by Rung 0 forensics on
 * `crossdoc_synthesis`: plain cosine deduplication treated independent
 * corroboration from distinct sources as "redundant" and dropped required
 * documents on 14 of 40 queries.
 *
 * These tests pin:
 *  - synthesis coverage vs plain top-k/cosine-dedup: independent corroboration
 *    (same high cosine, distinct sources) is retained and multi-evidence facets
 *    are covered, while same-source paraphrase duplicates are still dropped;
 *  - contradiction-pair protection: a low-ranked conflicting partner is pulled
 *    into `k` when its rival is selected (negative control: unrelated is not);
 *  - bridge completeness: completing a 3-doc chain beats an unlinked
 *    near-duplicate (and the chain link is removed as a red-proof ablation);
 *  - hard `k` upper bound (OB-12 / `retrieval.k_is_an_upper_bound`), optional
 *    `tokenBudget`, and determinism under shuffled inputs.
 */

import { describe, expect, test } from "bun:test";

import {
  selectCoverageConstrainedSet,
  type CoverageConstrainedCandidate,
} from "../src/evidence-set.ts";

/** Unit-normalizes a raw vector into a Float32Array. */
function unitVector(values: readonly number[]): Float32Array {
  const vector = new Float32Array(values);
  let norm = 0;
  for (const value of vector) norm += value * value;
  const length = Math.sqrt(norm);
  if (length > 0) {
    for (let index = 0; index < vector.length; index += 1) {
      vector[index] = (vector[index] ?? 0) / length;
    }
  }
  return vector;
}

/** Vector with cosine `cos` to the unit x-axis (and deterministic residual). */
function vectorAtCosine(cos: number): Float32Array {
  const clamped = Math.max(-1, Math.min(1, cos));
  return unitVector([clamped, Math.sqrt(Math.max(0, 1 - clamped * clamped)), 0]);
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

/** Plain cosine dedup baseline: relevance order, skip if cos >= 0.90 to any picked. */
function plainCosineDedup(
  candidates: readonly CoverageConstrainedCandidate[],
  k: number,
): CoverageConstrainedCandidate[] {
  const ordered = [...candidates].sort((left, right) => {
    if (left.relevance !== right.relevance) return right.relevance - left.relevance;
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
  const picked: CoverageConstrainedCandidate[] = [];
  for (const candidate of ordered) {
    if (picked.length >= k) break;
    const redundant = picked.some(
      (existing) => cosine(existing.vector, candidate.vector) >= 0.90,
    );
    if (redundant) continue;
    picked.push(candidate);
  }
  return picked;
}

describe("selectCoverageConstrainedSet — synthesis coverage vs plain cosine dedup", () => {
  // Two required documents cover complementary facets and share cosine 0.93
  // from DISTINCT sources (independent corroboration). A same-source paraphrase
  // duplicate of doc-a has higher relevance than doc-b and cosine 0.96 to doc-a.
  const docA: CoverageConstrainedCandidate = {
    id: "doc-a",
    relevance: 0.95,
    facets: ["facet:cost", "facet:scope"],
    sourceKey: "doc://a",
    principalId: "alice",
    vector: unitVector([1, 0, 0]),
  };
  const docB: CoverageConstrainedCandidate = {
    id: "doc-b",
    relevance: 0.88,
    facets: ["facet:cost", "facet:timeline"],
    sourceKey: "doc://b",
    principalId: "bob",
    vector: vectorAtCosine(0.93),
  };
  const docDup: CoverageConstrainedCandidate = {
    id: "doc-a-dup",
    relevance: 0.93,
    facets: ["facet:cost", "facet:scope"],
    sourceKey: "doc://a",
    principalId: "alice",
    vector: vectorAtCosine(0.96),
  };
  const candidates = [docA, docB, docDup];
  const requiredIds = new Set(["doc-a", "doc-b"]);
  const requiredFacets = ["facet:cost", "facet:scope", "facet:timeline"];

  test("retains independent corroboration and higher facet coverage while dropping same-source paraphrase", () => {
    expect(cosine(docA.vector, docB.vector)).toBeCloseTo(0.93, 4);
    expect(docA.sourceKey).not.toBe(docB.sourceKey);
    expect(docDup.sourceKey).toBe(docA.sourceKey);
    expect(cosine(docA.vector, docDup.vector)).toBeCloseTo(0.96, 4);

    const baseline = plainCosineDedup(candidates, 2);
    const result = selectCoverageConstrainedSet(candidates, { k: 2 });

    const recallOf = (ids: readonly string[]): number => {
      const hits = ids.filter((id) => requiredIds.has(id)).length;
      return hits / requiredIds.size;
    };
    const facetCoverageOf = (ids: readonly string[]): number => {
      const covered = new Set<string>();
      for (const candidate of candidates) {
        if (!ids.includes(candidate.id)) continue;
        for (const facet of candidate.facets ?? []) covered.add(facet);
      }
      return covered.size / requiredFacets.length;
    };

    const baselineIds = baseline.map((candidate) => candidate.id);
    const resultIds = result.selected.map((candidate) => candidate.id);

    // Plain cosine dedup collapses doc-b into doc-a purely on cosine 0.93.
    expect(baselineIds).toEqual(["doc-a"]);
    expect(recallOf(baselineIds)).toBeCloseTo(0.5, 10);
    expect(facetCoverageOf(baselineIds)).toBeCloseTo(2 / 3, 10);

    // Coverage-constrained selection keeps the independent corroborator.
    expect(resultIds).toContain("doc-a");
    expect(resultIds).toContain("doc-b");
    expect(resultIds).not.toContain("doc-a-dup");
    expect(recallOf(resultIds)).toBe(1);
    expect(facetCoverageOf(resultIds)).toBe(1);
    expect(result.coverageFraction).toBe(1);
    expect(recallOf(resultIds)).toBeGreaterThan(recallOf(baselineIds));
    expect(facetCoverageOf(resultIds)).toBeGreaterThan(facetCoverageOf(baselineIds));

    // The independent pair is reported, and the same-source duplicate dropped
    // (and explicitly recorded as redundancy-penalized).
    expect(result.corroboratedPairs).toHaveLength(1);
    expect(result.corroboratedPairs[0]).toMatchObject({
      a: "doc-a",
      b: "doc-b",
    });
    expect(result.corroboratedPairs[0]?.similarity ?? 0).toBeGreaterThanOrEqual(0.90);
    expect(result.dropped.map((candidate) => candidate.id)).toEqual(["doc-a-dup"]);
    expect(result.redundancyPenalized).toContain("doc-a-dup");
  });
});

describe("selectCoverageConstrainedSet — contradiction pair protection", () => {
  const ranked = (): CoverageConstrainedCandidate[] =>
    Array.from({ length: 7 }, (_, index) => {
      const rank = index + 1;
      return {
        id: `rank-${rank}`,
        relevance: 0.95 - index * 0.04,
        facets: [`facet:${rank}`],
        sourceKey: `doc://rank-${rank}`,
        principalId: `principal-${rank}`,
      };
    });

  test("pulls the conflicting partner ranked #7 into k=5 when its rival ranked #1 is selected", () => {
    const candidates = ranked().map((candidate) =>
      candidate.id === "rank-1"
        ? { ...candidate, contradictsIds: ["rank-7"] }
        : candidate,
    );

    const result = selectCoverageConstrainedSet(candidates, { k: 5 });
    const selectedIds = result.selected.map((candidate) => candidate.id);

    expect(result.selected).toHaveLength(5);
    expect(selectedIds).toContain("rank-1");
    expect(selectedIds).toContain("rank-7");
    expect(result.preservedConflicts).toEqual([{ a: "rank-1", b: "rank-7" }]);
  });

  test("conflict protection is symmetric when the lower-ranked candidate names the rival", () => {
    const candidates = ranked().map((candidate) =>
      candidate.id === "rank-7"
        ? { ...candidate, contradictsIds: ["rank-1"] }
        : candidate,
    );

    const result = selectCoverageConstrainedSet(candidates, { k: 5 });
    const selectedIds = result.selected.map((candidate) => candidate.id);
    expect(selectedIds).toContain("rank-1");
    expect(selectedIds).toContain("rank-7");
    expect(result.preservedConflicts).toEqual([{ a: "rank-1", b: "rank-7" }]);
  });

  test("negative control: an unrelated #7 is not pulled into k=5", () => {
    const result = selectCoverageConstrainedSet(ranked(), { k: 5 });
    const selectedIds = result.selected.map((candidate) => candidate.id);

    expect(result.selected).toHaveLength(5);
    expect(selectedIds).toEqual([
      "rank-1",
      "rank-2",
      "rank-3",
      "rank-4",
      "rank-5",
    ]);
    expect(selectedIds).not.toContain("rank-7");
    expect(result.preservedConflicts).toEqual([]);
  });
});

describe("selectCoverageConstrainedSet — bridge completeness", () => {
  const chainCandidates: CoverageConstrainedCandidate[] = [
    {
      id: "chain-a",
      relevance: 0.92,
      facets: ["facet:a"],
      sourceKey: "doc://chain-a",
      chainIds: ["chain-b", "chain-c"],
      vector: unitVector([1, 0, 0]),
    },
    {
      id: "chain-b",
      relevance: 0.85,
      facets: ["facet:b"],
      sourceKey: "doc://chain-b",
      chainIds: ["chain-a", "chain-c"],
      vector: unitVector([0, 1, 0]),
    },
    {
      id: "chain-c",
      relevance: 0.45,
      facets: ["facet:c"],
      sourceKey: "doc://chain-c",
      chainIds: ["chain-a", "chain-b"],
      vector: unitVector([0, 0, 1]),
    },
    {
      // Unlinked near-duplicate: high relevance, same target facet, vector
      // close to chain-a but distinct source (cosine 0.85, below every
      // redundancy/corroboration threshold), so only the chain bonus can
      // separate them.
      id: "unlinked-dup",
      relevance: 0.85,
      facets: ["facet:c"],
      sourceKey: "doc://unlinked",
      vector: vectorAtCosine(0.85),
    },
  ];

  test("completing a 3-doc chain prefers the missing chain link over an unlinked near-duplicate", () => {
    const result = selectCoverageConstrainedSet(chainCandidates, { k: 3 });
    const selectedIds = result.selected.map((candidate) => candidate.id);

    expect(selectedIds).toEqual(["chain-a", "chain-b", "chain-c"]);
    expect(selectedIds).not.toContain("unlinked-dup");
    expect(result.dropped.map((candidate) => candidate.id)).toEqual(["unlinked-dup"]);
    expect(result.coverageFraction).toBe(1);
  });

  test("red proof: with all chain links removed the unlinked candidate wins instead", () => {
    const ablated = chainCandidates.map((candidate) => ({
      ...candidate,
      chainIds: undefined,
    }));
    const result = selectCoverageConstrainedSet(ablated, { k: 3 });
    const selectedIds = result.selected.map((candidate) => candidate.id);

    expect(selectedIds).toContain("unlinked-dup");
    expect(selectedIds).not.toContain("chain-c");
  });
});

describe("selectCoverageConstrainedSet — hard k, tokenBudget and determinism", () => {
  const pool: CoverageConstrainedCandidate[] = [
    {
      id: "c1",
      relevance: 0.90,
      facets: ["facet:1"],
      sourceKey: "doc://1",
      contradictsIds: ["c4"],
      vector: unitVector([1, 0, 0]),
      tokenCost: 4,
    },
    {
      id: "c2",
      relevance: 0.80,
      facets: ["facet:2"],
      sourceKey: "doc://2",
      vector: unitVector([0, 1, 0]),
      tokenCost: 4,
    },
    {
      id: "c3",
      relevance: 0.70,
      facets: ["facet:1", "facet:3"],
      sourceKey: "doc://3",
      chainIds: ["c4"],
      vector: unitVector([0, 0, 1]),
      tokenCost: 2,
    },
    {
      id: "c4",
      relevance: 0.60,
      facets: ["facet:4"],
      sourceKey: "doc://4",
      vector: vectorAtCosine(0.5),
      tokenCost: 4,
    },
    {
      id: "c5",
      relevance: 0.50,
      facets: ["facet:1"],
      sourceKey: "doc://1",
      principalId: "p1",
      vector: unitVector([1, 0, 0]),
      tokenCost: 1,
    },
  ];

  test("respects the hard k upper bound including fractional and negative k", () => {
    for (const k of [0, 1, 2, 3, 20]) {
      const result = selectCoverageConstrainedSet(pool, { k });
      expect(result.selected.length).toBeLessThanOrEqual(k);
      expect(result.selected.length + result.dropped.length).toBe(pool.length);
    }
    const fractional = selectCoverageConstrainedSet(pool, { k: 2.9 });
    expect(fractional.selected.length).toBeLessThanOrEqual(2);
    const negative = selectCoverageConstrainedSet(pool, { k: -5 });
    expect(negative.selected).toEqual([]);
    expect(negative.dropped).toHaveLength(pool.length);
  });

  test("respects optional tokenBudget as a hard ceiling", () => {
    const result = selectCoverageConstrainedSet(pool, { k: 5, tokenBudget: 8 });
    const spent = result.selected.reduce(
      (sum, candidate) => sum + (candidate.tokenCost ?? 0),
      0,
    );
    expect(spent).toBeLessThanOrEqual(8);
    expect(result.selected.length).toBeGreaterThan(0);

    const zeroBudget = selectCoverageConstrainedSet(pool, { k: 5, tokenBudget: 0 });
    expect(zeroBudget.selected).toEqual([]);
    expect(zeroBudget.dropped).toHaveLength(pool.length);
  });

  test("deterministic under shuffled inputs", () => {
    const options = { k: 3, tokenBudget: 12 };
    const reference = selectCoverageConstrainedSet(pool, options);
    const permutations: CoverageConstrainedCandidate[][] = [
      [...pool].reverse(),
      [pool[3]!, pool[1]!, pool[4]!, pool[0]!, pool[2]!],
      [pool[2]!, pool[0]!, pool[4]!, pool[3]!, pool[1]!],
    ];

    const summarize = (result: ReturnType<typeof selectCoverageConstrainedSet>) => ({
      selected: result.selected.map((candidate) => candidate.id),
      dropped: result.dropped.map((candidate) => candidate.id),
      coverageFraction: result.coverageFraction,
      corroboratedPairs: result.corroboratedPairs,
      preservedConflicts: result.preservedConflicts,
      redundancyPenalized: result.redundancyPenalized,
    });

    const expected = summarize(reference);
    for (const permutation of permutations) {
      expect(summarize(selectCoverageConstrainedSet(permutation, options))).toEqual(
        expected,
      );
    }
  });
});
