/**
 * Wave 28 — entity-scoped claim keys + EvLink noisy-OR facet coverage.
 *
 * CORE-KG (arXiv:2510.26512) writes every fact under
 * `<entity>#<attribute>`; EvLink (arXiv:2609.29695) selects a passage set by
 * noisy-OR facet coverage instead of rank. These tests pin the two behaviours
 * that make the difference measurable:
 *
 * 1. A generic subject (`study`, `user`, `trial`, `paper`) can never form a
 *    valid claim key, so it can never silently hold contradictory values; a
 *    legacy dotted key survives only when a concrete entity resolves.
 * 2. With three near-duplicate high-scoring passages covering one facet and two
 *    complementary lower-scoring passages covering two others, budget 3 must
 *    buy one of each — while naive top-3 buys three copies of facet A.
 */

import { describe, expect, test } from "bun:test";

import {
  GENERIC_CLAIM_SUBJECTS,
  MAX_QUERY_FACETS,
  buildEntityScopedClaimKey,
  computeRedundancy,
  estimateFacetProbability,
  extractQueryFacets,
  isValidEntityScopedClaimKey,
  normalizeClaimSegment,
  selectNoisyOrFacetSet,
  upgradeLegacyClaimKey,
  type FacetCandidate,
  type QueryFacet,
} from "../src/facet-coverage.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const threeFacets: QueryFacet[] = [
  {
    id: "facet:0",
    label: "brown adipose tissue",
    tokens: ["brown", "adipose", "tissue"],
    weight: 1,
  },
  { id: "facet:1", label: "cold exposure", tokens: ["cold", "exposure"], weight: 1 },
  {
    id: "facet:2",
    label: "energy expenditure",
    tokens: ["energy", "expenditure"],
    weight: 1,
  },
];

/**
 * Three near-duplicate passages about facet A (scores 0.95/0.93/0.91) and one
 * passage each for facets B and C (score 0.80). This is the textbook starvation
 * case: ranking alone spends the whole budget on facet A.
 */
const duplicateHeavyCandidates: FacetCandidate[] = [
  {
    id: "a1",
    score: 0.95,
    content: "brown adipose tissue sample size 128 participants",
  },
  {
    id: "a2",
    score: 0.93,
    content: "brown adipose tissue sample size 128 participants",
  },
  {
    id: "a3",
    score: 0.91,
    content: "brown adipose tissue cohort 128 participants",
  },
  { id: "b1", score: 0.8, content: "cold exposure protocol twelve weeks" },
  { id: "c1", score: 0.8, content: "energy expenditure indirect calorimetry" },
];

/** Naive rank-only baseline: top-k by score, ignoring facet coverage. */
function naiveTopK(candidates: readonly FacetCandidate[], k: number): FacetCandidate[] {
  return [...candidates]
    .sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : 1))
    .slice(0, k);
}

function facetOf(tokens: string[], id = "facet:0", weight = 1): QueryFacet {
  return { id, label: tokens.join(" "), tokens, weight };
}

// ---------------------------------------------------------------------------
// Part 1 — claim-key normalization and entity scoping
// ---------------------------------------------------------------------------

describe("normalizeClaimSegment", () => {
  test("NFKC, lowercase, underscore-collapsed and trimmed", () => {
    expect(normalizeClaimSegment("  Brown Adipose Tissue Study  ")).toBe(
      "brown_adipose_tissue_study",
    );
    expect(normalizeClaimSegment("Sample -- Size!!")).toBe("sample_size");
    expect(normalizeClaimSegment("___leading_and_trailing___")).toBe(
      "leading_and_trailing",
    );
  });

  test("folds full-width characters instead of dropping them", () => {
    expect(normalizeClaimSegment("Ｓｔｕｄｙ")).toBe("study");
    expect(normalizeClaimSegment("Kündigungsfrist")).toBe("kündigungsfrist");
  });

  test("pure punctuation and empty input normalize to the empty string", () => {
    expect(normalizeClaimSegment("")).toBe("");
    expect(normalizeClaimSegment("!!! ??? ...")).toBe("");
    expect(normalizeClaimSegment("   ")).toBe("");
  });

  test("caps the segment at 64 characters with no dangling underscore", () => {
    const capped = normalizeClaimSegment(`${"a".repeat(70)} !!!`);
    expect(capped.length).toBe(64);
    expect(capped.endsWith("_")).toBe(false);
    expect(normalizeClaimSegment(`${"b".repeat(63)} tail`)).toBe("b".repeat(63));
  });
});

describe("buildEntityScopedClaimKey", () => {
  test("builds entity#attribute for a concrete subject", () => {
    expect(
      buildEntityScopedClaimKey("Brown Adipose Tissue Study", "sample_size"),
    ).toBe("brown_adipose_tissue_study#sample_size");
    expect(buildEntityScopedClaimKey("Maya Chen", "Interest")).toBe(
      "maya_chen#interest",
    );
  });

  test("rejects the generic subjects that cannot contradict themselves", () => {
    expect(buildEntityScopedClaimKey("study", "sample_size")).toBeNull();
    expect(buildEntityScopedClaimKey("Study", "sample_size")).toBeNull();
    expect(buildEntityScopedClaimKey("user", "interest")).toBeNull();
    expect(buildEntityScopedClaimKey("trial", "participants")).toBeNull();
    expect(buildEntityScopedClaimKey("paper", "sample_size")).toBeNull();
    expect(buildEntityScopedClaimKey("it", "interest")).toBeNull();
  });

  test("rejects an empty or one-character entity or attribute", () => {
    expect(buildEntityScopedClaimKey("", "sample_size")).toBeNull();
    expect(buildEntityScopedClaimKey("  !!!  ", "sample_size")).toBeNull();
    expect(buildEntityScopedClaimKey("x", "sample_size")).toBeNull();
    expect(buildEntityScopedClaimKey("brown_adipose", "")).toBeNull();
    expect(buildEntityScopedClaimKey("brown_adipose", "!")).toBeNull();
    expect(buildEntityScopedClaimKey("brown_adipose", "i")).toBeNull();
  });

  test("normalizes both segments, so casing and spacing never fork a key", () => {
    const first = buildEntityScopedClaimKey("Brown Adipose Tissue Study", "Sample Size");
    const second = buildEntityScopedClaimKey("brown  adipose   tissue study", "sample-size");
    expect(first).toBe("brown_adipose_tissue_study#sample_size");
    expect(second).toBe(first);
  });
});

describe("isValidEntityScopedClaimKey", () => {
  test("accepts exactly one separator with a concrete subject", () => {
    expect(isValidEntityScopedClaimKey("brown_adipose_tissue_study#sample_size")).toBe(
      true,
    );
    expect(isValidEntityScopedClaimKey("maya_chen#interest")).toBe(true);
  });

  test("rejects generic subjects", () => {
    expect(isValidEntityScopedClaimKey("study#sample_size")).toBe(false);
    expect(isValidEntityScopedClaimKey("user#interest")).toBe(false);
    expect(isValidEntityScopedClaimKey("trial#participants")).toBe(false);
    expect(isValidEntityScopedClaimKey("assistant#preference")).toBe(false);
  });

  test("rejects legacy dot keys, missing halves and multiple separators", () => {
    expect(isValidEntityScopedClaimKey("brown_adipose.sample_size")).toBe(false);
    expect(isValidEntityScopedClaimKey("#sample_size")).toBe(false);
    expect(isValidEntityScopedClaimKey("brown_adipose#")).toBe(false);
    expect(isValidEntityScopedClaimKey("brown_adipose#x")).toBe(false);
    expect(isValidEntityScopedClaimKey("brown_adipose#sample#size")).toBe(false);
    expect(isValidEntityScopedClaimKey("")).toBe(false);
  });

  test("the generic-subject list is the one the brief specifies", () => {
    expect(GENERIC_CLAIM_SUBJECTS.size).toBe(25);
    for (const subject of ["study", "trial", "paper", "user", "model", "it", "they"]) {
      expect(GENERIC_CLAIM_SUBJECTS.has(subject)).toBe(true);
    }
  });
});

describe("upgradeLegacyClaimKey", () => {
  test("upgrades a generic dotted key when a concrete entity resolves", () => {
    expect(
      upgradeLegacyClaimKey("study.sample_size", "Brown Adipose Tissue Study"),
    ).toBe("brown_adipose_tissue_study#sample_size");
    expect(upgradeLegacyClaimKey("user.interest", "Maya Chen")).toBe(
      "maya_chen#interest",
    );
  });

  test("rejects a generic dotted key when no entity resolves", () => {
    expect(upgradeLegacyClaimKey("study.sample_size")).toBeNull();
    expect(upgradeLegacyClaimKey("user.interest")).toBeNull();
    expect(upgradeLegacyClaimKey("trial.participants", "study")).toBeNull();
    expect(upgradeLegacyClaimKey("study.sample_size", "it")).toBeNull();
  });

  test("keeps a concrete legacy subject as-is", () => {
    expect(upgradeLegacyClaimKey("brown_adipose.sample_size")).toBe(
      "brown_adipose#sample_size",
    );
    expect(upgradeLegacyClaimKey("Brown Adipose Tissue Study.sample_size")).toBe(
      "brown_adipose_tissue_study#sample_size",
    );
  });

  test("valid entity-scoped keys are returned normalized and idempotent", () => {
    const upgraded = upgradeLegacyClaimKey("Brown Adipose Tissue Study#Sample Size");
    expect(upgraded).toBe("brown_adipose_tissue_study#sample_size");
    expect(upgradeLegacyClaimKey(upgraded as string)).toBe(upgraded);
  });

  test("rejects keys with no separator or an unusable attribute", () => {
    expect(upgradeLegacyClaimKey("")).toBeNull();
    expect(upgradeLegacyClaimKey("sample_size")).toBeNull();
    expect(upgradeLegacyClaimKey("study.")).toBeNull();
    expect(upgradeLegacyClaimKey(".sample_size")).toBeNull();
    expect(upgradeLegacyClaimKey("study.x", "Maya Chen")).toBeNull();
    expect(upgradeLegacyClaimKey("study#sample_size", "Maya Chen")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Part 2 — facet extraction
// ---------------------------------------------------------------------------

describe("extractQueryFacets", () => {
  test("derives facets from decomposition sub-queries and dedupes their anchors", () => {
    const facets = extractQueryFacets("Compare Brown Adipose Tissue and Cold Exposure", {
      kind: "comparison",
      subQueries: ["brown adipose tissue", "cold exposure"],
      anchorEntities: ["Brown Adipose Tissue", "Cold Exposure"],
    });
    expect(facets.length).toBeGreaterThanOrEqual(2);
    expect(facets[0]?.id).toBe("facet:0");
    expect(facets[1]?.id).toBe("facet:1");
    expect(facets[0]?.tokens).toEqual(["brown", "adipose", "tissue"]);
    expect(facets[0]?.weight).toBe(1);
    expect(facets[1]?.tokens).toEqual(["cold", "exposure"]);
    const keys = facets.map((facet) => [...facet.tokens].sort().join(" "));
    expect(new Set(keys).size).toBe(keys.length);
  });

  test("splits multi-clause queries on commas, and/or/versus", () => {
    const facets = extractQueryFacets(
      "brown adipose tissue, cold exposure and energy expenditure",
    );
    expect(facets.map((facet) => facet.tokens)).toEqual([
      ["brown", "adipose", "tissue"],
      ["cold", "exposure"],
      ["energy", "expenditure"],
    ]);
    expect(facets.map((facet) => facet.id)).toEqual([
      "facet:0",
      "facet:1",
      "facet:2",
    ]);
  });

  test("a simple single-clause query falls back to per-token facets", () => {
    const facets = extractQueryFacets("brown adipose tissue energy expenditure");
    expect(facets.length).toBe(5);
    for (const facet of facets) {
      expect(facet.tokens.length).toBe(1);
      expect(facet.label).toBe(facet.tokens[0] as string);
      expect(facet.weight).toBe(0.6);
    }
  });

  test("caps the facet count and keeps ids deterministic", () => {
    const query = Array.from({ length: 12 }, (unused, index) => `token${index}`).join(
      ", ",
    );
    const facets = extractQueryFacets(query);
    expect(facets.length).toBe(MAX_QUERY_FACETS);
    expect(facets.map((facet) => facet.id)).toEqual(
      Array.from({ length: MAX_QUERY_FACETS }, (unused, index) => `facet:${index}`),
    );
  });

  test("returns nothing for empty or stopword-only queries", () => {
    expect(extractQueryFacets("")).toEqual([]);
    expect(extractQueryFacets("the of and it they")).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Part 2 — per-candidate facet probability
// ---------------------------------------------------------------------------

describe("estimateFacetProbability", () => {
  const facet = facetOf(["brown", "adipose"]);

  test("explicit facet probabilities win and are clamped to [0, 1]", () => {
    const explicit = (value: number): FacetCandidate => ({
      id: "c",
      score: 1,
      content: "unrelated text",
      facetProbabilities: { "facet:0": value },
    });
    expect(estimateFacetProbability(explicit(0.25), facet)).toBe(0.25);
    expect(estimateFacetProbability(explicit(5), facet)).toBe(1);
    expect(estimateFacetProbability(explicit(-2), facet)).toBe(0);
    // Non-finite explicit values fall through to the lexical estimate.
    expect(estimateFacetProbability(explicit(Number.NaN), facet)).toBe(0);
  });

  test("scales full overlap by (0.4 + 0.6 * score)", () => {
    const full = facetOf(["brown", "adipose"]);
    expect(
      estimateFacetProbability(
        { id: "c", score: 1, content: "brown adipose tissue" },
        full,
      ),
    ).toBeCloseTo(1, 6);
    expect(
      estimateFacetProbability(
        { id: "c", score: 0.5, content: "brown adipose tissue" },
        full,
      ),
    ).toBeCloseTo(0.7, 6);
    expect(
      estimateFacetProbability({ id: "c", score: 0, content: "brown adipose tissue" }, full),
    ).toBeCloseTo(0.4, 6);
    expect(
      estimateFacetProbability({ id: "c", score: 9, content: "brown adipose tissue" }, full),
    ).toBeCloseTo(1, 6);
    expect(
      estimateFacetProbability({ id: "c", score: -9, content: "brown adipose tissue" }, full),
    ).toBeCloseTo(0.4, 6);
  });

  test("partial overlap is partial coverage, never full", () => {
    const probability = estimateFacetProbability(
      { id: "c", score: 1, content: "brown coffee" },
      facetOf(["brown", "adipose"]),
    );
    expect(probability).toBeCloseTo(0.5, 6);
  });

  test("claim attributes and theme count as facet evidence", () => {
    const probability = estimateFacetProbability(
      {
        id: "c",
        score: 1,
        content: "cohort of 128",
        theme: "adipose tissue",
        claimAttributes: ["brown"],
      },
      facet,
    );
    expect(probability).toBeCloseTo(1, 6);
  });

  test("an empty facet token list covers nothing", () => {
    expect(
      estimateFacetProbability({ id: "c", score: 1, content: "brown adipose" }, facetOf([])),
    ).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Part 2 — redundancy
// ---------------------------------------------------------------------------

describe("computeRedundancy", () => {
  test("sets of zero or one passage are never redundant", () => {
    expect(computeRedundancy([])).toBe(0);
    expect(
      computeRedundancy([{ id: "a", score: 1, content: "brown adipose tissue" }]),
    ).toBe(0);
  });

  test("identical passages score 1, disjoint passages score 0", () => {
    expect(
      computeRedundancy([
        { id: "a", score: 1, content: "brown adipose tissue" },
        { id: "b", score: 1, content: "Brown adipose tissue!!" },
      ]),
    ).toBeCloseTo(1, 6);
    expect(
      computeRedundancy([
        { id: "a", score: 1, content: "brown adipose tissue" },
        { id: "b", score: 1, content: "cold exposure protocol" },
      ]),
    ).toBeCloseTo(0, 6);
  });

  test("repeated themes add half-weight redundancy on top of the jaccard mean", () => {
    expect(
      computeRedundancy([
        { id: "a", score: 1, content: "brown adipose tissue", theme: "adipose" },
        { id: "b", score: 1, content: "cold exposure protocol", theme: "adipose" },
      ]),
    ).toBeCloseTo(0.5, 6);
    expect(
      computeRedundancy([
        { id: "a", score: 1, content: "brown adipose tissue", theme: "adipose" },
        { id: "b", score: 1, content: "brown adipose tissue", theme: "cold" },
      ]),
    ).toBeCloseTo(0.5, 6);
  });

  test("three near-duplicates are redundant, complementary passages are not", () => {
    const duplicates = duplicateHeavyCandidates.slice(0, 3);
    const complementary = [
      duplicateHeavyCandidates[0] as FacetCandidate,
      duplicateHeavyCandidates[3] as FacetCandidate,
      duplicateHeavyCandidates[4] as FacetCandidate,
    ];
    expect(computeRedundancy(duplicates)).toBeGreaterThan(0.5);
    expect(computeRedundancy(complementary)).toBeLessThan(0.2);
  });
});

// ---------------------------------------------------------------------------
// Part 2 — noisy-OR greedy selection
// ---------------------------------------------------------------------------

describe("selectNoisyOrFacetSet", () => {
  test("budget 3 buys one passage per facet, not three copies of facet A", () => {
    const result = selectNoisyOrFacetSet({
      query: "brown adipose tissue, cold exposure, energy expenditure",
      candidates: duplicateHeavyCandidates,
      facets: threeFacets,
      budget: 3,
    });

    expect(result.selectedIds.length).toBe(3);
    const facetAPicks = result.selectedIds.filter((id) => id.startsWith("a"));
    expect(facetAPicks.length).toBe(1);
    expect(result.selectedIds).toContain("b1");
    expect(result.selectedIds).toContain("c1");

    // Facet coverage is near 1 and the set repeats nothing.
    expect(result.meanFacetCoverage).toBeGreaterThan(0.9);
    expect(result.facetCoverageProb).toBeGreaterThan(0.99);
    expect(result.redundancy).toBeLessThan(0.2);
    expect(result.perFacetProb["facet:0"]).toBeCloseTo(0.97, 6);
    expect(result.perFacetProb["facet:1"]).toBeCloseTo(0.88, 6);
    expect(result.perFacetProb["facet:2"]).toBeCloseTo(0.88, 6);
  });

  test("the naive top-3 baseline is exactly the starvation case it fixes", () => {
    const naive = naiveTopK(duplicateHeavyCandidates, 3);
    expect(naive.map((candidate) => candidate.id)).toEqual(["a1", "a2", "a3"]);
    const naiveRedundancy = computeRedundancy(naive);
    expect(naiveRedundancy).toBeGreaterThan(0.5);

    const result = selectNoisyOrFacetSet({
      query: "brown adipose tissue, cold exposure, energy expenditure",
      candidates: duplicateHeavyCandidates,
      facets: threeFacets,
      budget: 3,
    });
    expect(result.redundancy).toBeLessThan(naiveRedundancy);
    expect(result.meanFacetCoverage).toBeGreaterThan(1 / 3);
  });

  test("facets are derived from the query when the caller passes none", () => {
    const result = selectNoisyOrFacetSet({
      query: "brown adipose tissue, cold exposure, energy expenditure",
      candidates: duplicateHeavyCandidates,
      budget: 3,
    });
    expect(result.facets.map((facet) => facet.id)).toEqual([
      "facet:0",
      "facet:1",
      "facet:2",
    ]);
    expect(result.selectedIds.filter((id) => id.startsWith("a")).length).toBe(1);
    expect(result.selectedIds).toContain("b1");
    expect(result.selectedIds).toContain("c1");
  });

  test("respects the budget strictly, including 0 and over-large budgets", () => {
    const base = {
      query: "brown adipose tissue, cold exposure, energy expenditure",
      candidates: duplicateHeavyCandidates,
      facets: threeFacets,
    };
    expect(selectNoisyOrFacetSet({ ...base, budget: 0 }).selectedIds).toEqual([]);
    expect(selectNoisyOrFacetSet({ ...base, budget: -4 }).selectedIds).toEqual([]);
    expect(selectNoisyOrFacetSet({ ...base, budget: 1 }).selectedIds.length).toBe(1);
    expect(selectNoisyOrFacetSet({ ...base, budget: 2 }).selectedIds.length).toBe(2);
    expect(selectNoisyOrFacetSet({ ...base, budget: 2.9 }).selectedIds.length).toBe(2);
    expect(selectNoisyOrFacetSet({ ...base, budget: 10 }).selectedIds.length).toBe(
      duplicateHeavyCandidates.length,
    );
  });

  test("a zero budget reports zero coverage and no per-facet probability", () => {
    const result = selectNoisyOrFacetSet({
      query: "brown adipose tissue",
      candidates: duplicateHeavyCandidates,
      facets: threeFacets,
      budget: 0,
    });
    expect(result.facetCoverageProb).toBe(0);
    expect(result.meanFacetCoverage).toBe(0);
    expect(result.redundancy).toBe(0);
    expect(result.perFacetProb).toEqual({
      "facet:0": 0,
      "facet:1": 0,
      "facet:2": 0,
    });
  });

  test("a filled budget saturates every facet it has evidence for", () => {
    const result = selectNoisyOrFacetSet({
      query: "brown adipose tissue, cold exposure, energy expenditure",
      candidates: duplicateHeavyCandidates,
      facets: threeFacets,
      budget: duplicateHeavyCandidates.length,
    });
    expect(result.selectedIds.length).toBe(duplicateHeavyCandidates.length);
    expect(result.meanFacetCoverage).toBeGreaterThan(0.9);
    expect(result.facetCoverageProb).toBeGreaterThan(0.99);
  });

  test("explicit facet probabilities drive coverage without lexical overlap", () => {
    const candidates: FacetCandidate[] = [
      {
        id: "x",
        score: 0.6,
        content: "completely different wording",
        facetProbabilities: { "facet:0": 1 },
      },
      {
        id: "y",
        score: 0.7,
        content: "also different wording",
        facetProbabilities: { "facet:1": 1 },
      },
    ];
    const result = selectNoisyOrFacetSet({
      query: "brown adipose tissue, cold exposure",
      candidates,
      facets: [threeFacets[0] as QueryFacet, threeFacets[1] as QueryFacet],
      budget: 2,
    });
    expect([...result.selectedIds].sort()).toEqual(["x", "y"]);
    expect(result.perFacetProb["facet:0"]).toBe(1);
    expect(result.perFacetProb["facet:1"]).toBe(1);
    expect(result.meanFacetCoverage).toBe(1);
    expect(result.facetCoverageProb).toBe(1);
  });

  test("weights shift the objective from coverage to relevance", () => {
    const coverageFirst = selectNoisyOrFacetSet({
      query: "brown adipose tissue, cold exposure, energy expenditure",
      candidates: duplicateHeavyCandidates,
      facets: threeFacets,
      budget: 2,
      coverageWeight: 1,
      relevanceWeight: 0,
    });
    const relevanceFirst = selectNoisyOrFacetSet({
      query: "brown adipose tissue, cold exposure, energy expenditure",
      candidates: duplicateHeavyCandidates,
      facets: threeFacets,
      budget: 2,
      coverageWeight: 0,
      relevanceWeight: 1,
    });
    expect(coverageFirst.selectedIds).toContain("b1");
    expect(relevanceFirst.selectedIds).toEqual(["a1", "a2"]);
  });

  test("is deterministic and never mutates its input", () => {
    const snapshot = JSON.stringify(duplicateHeavyCandidates);
    const input = {
      query: "brown adipose tissue, cold exposure, energy expenditure",
      candidates: duplicateHeavyCandidates,
      facets: threeFacets,
      budget: 3,
    };
    const first = selectNoisyOrFacetSet(input);
    const second = selectNoisyOrFacetSet(input);
    expect(first).toEqual(second);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(JSON.stringify(duplicateHeavyCandidates)).toBe(snapshot);
  });

  test("empty candidates or facets degrade cleanly", () => {
    const noCandidates = selectNoisyOrFacetSet({
      query: "brown adipose tissue",
      candidates: [],
      facets: threeFacets,
      budget: 3,
    });
    expect(noCandidates.selectedIds).toEqual([]);
    expect(noCandidates.facetCoverageProb).toBe(0);

    const noFacets = selectNoisyOrFacetSet({
      query: "",
      candidates: duplicateHeavyCandidates,
      facets: [],
      budget: 2,
    });
    expect(noFacets.selectedIds).toEqual(["a1", "a2"]);
    expect(noFacets.facets).toEqual([]);
    expect(noFacets.meanFacetCoverage).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Part 2 — contested-claim governance
// ---------------------------------------------------------------------------

describe("selectNoisyOrFacetSet contested-sibling governance", () => {
  const contestedCandidates: FacetCandidate[] = [
    {
      id: "claim-a",
      score: 0.95,
      content: "brown adipose tissue increases energy expenditure",
      contestedSiblingOf: "claim-b",
    },
    {
      id: "claim-b",
      score: 0.6,
      content: "brown adipose tissue decreases energy expenditure",
      contestedSiblingOf: "claim-a",
    },
    {
      id: "dup-a",
      score: 0.9,
      content: "brown adipose tissue raises energy expenditure",
    },
    {
      id: "dup-b",
      score: 0.88,
      content: "brown adipose tissue boosts energy expenditure",
    },
  ];
  const contestedFacets = [
    threeFacets[0] as QueryFacet,
    threeFacets[2] as QueryFacet,
  ];

  test("a contested sibling replaces the weakest unprotected duplicate", () => {
    const result = selectNoisyOrFacetSet({
      query: "brown adipose tissue energy expenditure",
      candidates: contestedCandidates,
      facets: contestedFacets,
      budget: 2,
    });
    expect(result.selectedIds.length).toBe(2);
    expect(result.selectedIds).toContain("claim-a");
    expect(result.selectedIds).toContain("claim-b");
  });

  test("budget 1 cannot hold a pair, so it is not forced", () => {
    const result = selectNoisyOrFacetSet({
      query: "brown adipose tissue energy expenditure",
      candidates: contestedCandidates,
      facets: contestedFacets,
      budget: 1,
    });
    expect(result.selectedIds).toEqual(["claim-a"]);
  });

  test("a sibling id that is not in the candidate set is harmless", () => {
    const result = selectNoisyOrFacetSet({
      query: "brown adipose tissue energy expenditure",
      candidates: [
        {
          id: "lonely",
          score: 0.9,
          content: "brown adipose tissue raises energy expenditure",
          contestedSiblingOf: "ghost",
        },
        {
          id: "other",
          score: 0.5,
          content: "cold exposure protocol",
        },
      ],
      facets: contestedFacets,
      budget: 2,
    });
    expect(result.selectedIds.length).toBe(2);
    expect(result.selectedIds).toContain("lonely");
  });

  test("the repaired set is still deterministic", () => {
    const input = {
      query: "brown adipose tissue energy expenditure",
      candidates: contestedCandidates,
      facets: contestedFacets,
      budget: 2,
    };
    expect(selectNoisyOrFacetSet(input)).toEqual(selectNoisyOrFacetSet(input));
  });
});
