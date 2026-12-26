/**
 * Independent negative/failure controls for globally comparable cross-scope ranking.
 *
 * Imports only the frozen contract symbols from
 * "../src/p80-global-comparable-ranking.ts".
 *
 * Focus: a small-scope local-rank-1 document with a LOW globalScore (0.4) must
 * never outrank a large-scope local-rank-2 document with a HIGH globalScore
 * (3.5) in mergeCrossScopeComparableResults, eliminating local-rank and
 * corpus-size bias.
 */

import { describe, expect, test } from "bun:test";

import {
  P80_GLOBAL_RANKING_SCHEMA,
  mergeCrossScopeComparableResults,
  type CrossScopeScoredDoc,
  type GlobalMergeResult,
} from "../src/p80-global-comparable-ranking.ts";

const SMALL_SCOPE = "scope:small";
const LARGE_SCOPE = "scope:large";

const SMALL_RANK_1: CrossScopeScoredDoc = {
  id: "doc:small-rank-1",
  scopeId: SMALL_SCOPE,
  globalScore: 0.4,
  localRank: 1,
};

const LARGE_RANK_2: CrossScopeScoredDoc = {
  id: "doc:large-rank-2",
  scopeId: LARGE_SCOPE,
  globalScore: 3.5,
  localRank: 2,
};

function assertGlobalMergeShape(result: GlobalMergeResult): void {
  expect(result.schema).toBe(P80_GLOBAL_RANKING_SCHEMA);
  expect(result.schema).toBe("cortex/p80-global-ranking@1");
  expect(Array.isArray(result.merged)).toBe(true);
  expect(Array.isArray(result.orderedIds)).toBe(true);
  expect(result.merged.map((doc) => doc.id)).toEqual(result.orderedIds);
  expect(new Set(result.orderedIds).size).toBe(result.orderedIds.length);

  for (let index = 1; index < result.merged.length; index += 1) {
    const previous = result.merged[index - 1]!;
    const current = result.merged[index]!;
    expect(previous.globalScore).toBeGreaterThanOrEqual(current.globalScore);
  }

  expect(result.matchesExactReference).toBe(true);
  expect(result.localRankBiasDetected).toBe(false);
}

describe("p80 global comparable ranking independent negative controls", () => {
  test("small-scope rank-1 with low globalScore never beats large-scope rank-2 with high globalScore", () => {
    const largeRank1: CrossScopeScoredDoc = {
      id: "doc:large-rank-1",
      scopeId: LARGE_SCOPE,
      globalScore: 4.2,
      localRank: 1,
    };
    const largeRank3: CrossScopeScoredDoc = {
      id: "doc:large-rank-3",
      scopeId: LARGE_SCOPE,
      globalScore: 0.35,
      localRank: 3,
    };

    const result = mergeCrossScopeComparableResults(
      {
        [SMALL_SCOPE]: [SMALL_RANK_1],
        [LARGE_SCOPE]: [largeRank1, LARGE_RANK_2, largeRank3],
      },
      10,
    );

    assertGlobalMergeShape(result);
    expect(result.orderedIds).toEqual([
      "doc:large-rank-1",
      "doc:large-rank-2",
      "doc:small-rank-1",
      "doc:large-rank-3",
    ]);
    expect(result.orderedIds.indexOf("doc:large-rank-2")).toBeLessThan(
      result.orderedIds.indexOf("doc:small-rank-1"),
    );
    // The small-scope rank-1 doc still beats a lower-scoring large-scope doc,
    // so the merge is ordered by globalScore rather than blanketing one scope.
    expect(result.orderedIds.indexOf("doc:small-rank-1")).toBeLessThan(
      result.orderedIds.indexOf("doc:large-rank-3"),
    );
    expect(result.merged[1]).toMatchObject(LARGE_RANK_2);
    expect(result.merged[2]).toMatchObject(SMALL_RANK_1);
  });

  test("scope and document iteration order cannot flip global-score dominance", () => {
    const largeDocs: CrossScopeScoredDoc[] = [
      {
        id: "doc:large-rank-1",
        scopeId: LARGE_SCOPE,
        globalScore: 4.2,
        localRank: 1,
      },
      LARGE_RANK_2,
      {
        id: "doc:large-rank-3",
        scopeId: LARGE_SCOPE,
        globalScore: 0.35,
        localRank: 3,
      },
      {
        id: "doc:large-rank-4",
        scopeId: LARGE_SCOPE,
        globalScore: 0.15,
        localRank: 4,
      },
    ];
    const expectedIds = [
      "doc:large-rank-1",
      "doc:large-rank-2",
      "doc:small-rank-1",
      "doc:large-rank-3",
      "doc:large-rank-4",
    ];

    const inputs: ReadonlyArray<
      Readonly<Record<string, readonly CrossScopeScoredDoc[]>>
    > = [
      { [SMALL_SCOPE]: [SMALL_RANK_1], [LARGE_SCOPE]: largeDocs },
      { [LARGE_SCOPE]: largeDocs, [SMALL_SCOPE]: [SMALL_RANK_1] },
      {
        [SMALL_SCOPE]: [SMALL_RANK_1],
        [LARGE_SCOPE]: [...largeDocs].reverse(),
      },
      {
        [LARGE_SCOPE]: [
          largeDocs[2]!,
          LARGE_RANK_2,
          largeDocs[3]!,
          largeDocs[0]!,
        ],
        [SMALL_SCOPE]: [SMALL_RANK_1],
      },
    ];

    for (const input of inputs) {
      const result = mergeCrossScopeComparableResults(input, 10);

      assertGlobalMergeShape(result);
      expect(result.orderedIds).toEqual(expectedIds);
      expect(result.orderedIds.indexOf("doc:large-rank-2")).toBeLessThan(
        result.orderedIds.indexOf("doc:small-rank-1"),
      );
    }
  });

  test("large corpus of 250 docs never lets a rank-1 small-scope doc jump a higher globalScore", () => {
    const largeDocs: CrossScopeScoredDoc[] = [
      {
        id: "doc:large-rank-1",
        scopeId: LARGE_SCOPE,
        globalScore: 4.8,
        localRank: 1,
      },
      {
        id: "doc:large-rank-2",
        scopeId: LARGE_SCOPE,
        globalScore: 3.5,
        localRank: 2,
      },
    ];

    for (let rank = 3; rank <= 250; rank += 1) {
      // Every remaining large-scope doc still scores above the small-scope
      // rank-1 doc (0.4), even though the large scope has 250x the documents.
      const globalScore = 3.5 - ((rank - 2) * 3.0) / 248;
      largeDocs.push({
        id: `doc:large-rank-${rank}`,
        scopeId: LARGE_SCOPE,
        globalScore,
        localRank: rank,
      });
    }

    // Feed the large scope in descending local-rank order to maximize any
    // accidental input-order or local-rank bias.
    const adversarialLargeDocs = [...largeDocs].sort(
      (left, right) => (right.localRank ?? 0) - (left.localRank ?? 0),
    );
    const input: Readonly<Record<string, readonly CrossScopeScoredDoc[]>> = {
      [SMALL_SCOPE]: [SMALL_RANK_1],
      [LARGE_SCOPE]: adversarialLargeDocs,
    };

    const full = mergeCrossScopeComparableResults(input, 300);
    assertGlobalMergeShape(full);
    expect(full.orderedIds).toHaveLength(251);
    expect(full.orderedIds[0]).toBe("doc:large-rank-1");
    expect(full.orderedIds[1]).toBe("doc:large-rank-2");
    expect(full.orderedIds[full.orderedIds.length - 1]).toBe(
      "doc:small-rank-1",
    );
    expect(full.orderedIds.indexOf("doc:large-rank-2")).toBeLessThan(
      full.orderedIds.indexOf("doc:small-rank-1"),
    );

    const topTwo = mergeCrossScopeComparableResults(input, 2);
    assertGlobalMergeShape(topTwo);
    expect(topTwo.orderedIds).toEqual([
      "doc:large-rank-1",
      "doc:large-rank-2",
    ]);

    const top250 = mergeCrossScopeComparableResults(input, 250);
    assertGlobalMergeShape(top250);
    expect(top250.orderedIds).toHaveLength(250);
    expect(top250.orderedIds).not.toContain("doc:small-rank-1");
    expect(top250.orderedIds[0]).toBe("doc:large-rank-1");
    expect(top250.orderedIds[1]).toBe("doc:large-rank-2");

    const top251 = mergeCrossScopeComparableResults(input, 251);
    assertGlobalMergeShape(top251);
    expect(top251.orderedIds).toHaveLength(251);
    expect(top251.orderedIds[250]).toBe("doc:small-rank-1");
  });

  test("high-score large-scope rank-2 wins even without localRank metadata across topK boundaries", () => {
    const unrankedLargeRank2: CrossScopeScoredDoc = {
      id: "doc:large-rank-2-unranked",
      scopeId: LARGE_SCOPE,
      globalScore: 3.5,
    };
    const largeRank1: CrossScopeScoredDoc = {
      id: "doc:large-rank-1",
      scopeId: LARGE_SCOPE,
      globalScore: 4.1,
      localRank: 1,
    };
    const input: Readonly<Record<string, readonly CrossScopeScoredDoc[]>> = {
      [LARGE_SCOPE]: [unrankedLargeRank2, largeRank1],
      [SMALL_SCOPE]: [SMALL_RANK_1],
    };

    const expectedByTopK: ReadonlyArray<readonly [number, readonly string[]]> =
      [
        [1, ["doc:large-rank-1"]],
        [
          2,
          ["doc:large-rank-1", "doc:large-rank-2-unranked"],
        ],
        [
          3,
          [
            "doc:large-rank-1",
            "doc:large-rank-2-unranked",
            "doc:small-rank-1",
          ],
        ],
        [
          10,
          [
            "doc:large-rank-1",
            "doc:large-rank-2-unranked",
            "doc:small-rank-1",
          ],
        ],
      ];

    for (const [topK, expectedIds] of expectedByTopK) {
      const result = mergeCrossScopeComparableResults(input, topK);

      assertGlobalMergeShape(result);
      expect(result.orderedIds).toEqual([...expectedIds]);
      expect(result.orderedIds.length).toBeLessThanOrEqual(topK);
    }
  });
});
