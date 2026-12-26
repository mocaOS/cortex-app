/**
 * Wave 80 — global comparable ranking independent positive control.
 *
 * Frozen-contract assertions:
 *  - computeGloballyComparableBm25 returns the same globally-comparable score
 *    for identical document and global corpus statistics regardless of the
 *    imbalanced scope each document comes from;
 *  - mergeCrossScopeComparableResults preserves the exact merged reference
 *    order with matchesExactReference true and localRankBiasDetected false,
 *    including when bounded by topK.
 */

import { describe, expect, test } from "bun:test";

import {
  P80_GLOBAL_RANKING_SCHEMA,
  computeGloballyComparableBm25,
  mergeCrossScopeComparableResults,
  type CrossScopeScoredDoc,
  type GlobalMergeResult,
} from "../src/p80-global-comparable-ranking.ts";

const GLOBAL_DOC_COUNT = 8000;
const GLOBAL_AVG_DOC_LEN = 200;

interface DocSeed {
  id: string;
  scopeId: string;
  tf: number;
  docLen: number;
  df: number;
}

function makeScoredDoc(seed: DocSeed): CrossScopeScoredDoc {
  return {
    id: seed.id,
    scopeId: seed.scopeId,
    globalScore: computeGloballyComparableBm25({
      tf: seed.tf,
      docLen: seed.docLen,
      globalAvgDocLen: GLOBAL_AVG_DOC_LEN,
      globalDocFreq: seed.df,
      globalDocCount: GLOBAL_DOC_COUNT,
    }),
  };
}

function rankScope(seeds: readonly DocSeed[]): CrossScopeScoredDoc[] {
  return seeds
    .map(makeScoredDoc)
    .sort((left, right) => right.globalScore - left.globalScore)
    .map((doc, index) => ({ ...doc, localRank: index + 1 }));
}

function buildImbalancedScopeLists(): Readonly<
  Record<string, readonly CrossScopeScoredDoc[]>
> {
  return {
    tiny: rankScope([
      { id: "tiny-1", scopeId: "tiny", tf: 5, docLen: 100, df: 8 },
    ]),
    medium: rankScope([
      { id: "med-1", scopeId: "medium", tf: 3, docLen: 150, df: 20 },
      { id: "med-2", scopeId: "medium", tf: 1, docLen: 320, df: 20 },
    ]),
    huge: rankScope([
      { id: "huge-1", scopeId: "huge", tf: 6, docLen: 220, df: 45 },
      { id: "huge-2", scopeId: "huge", tf: 4, docLen: 180, df: 32 },
      { id: "huge-3", scopeId: "huge", tf: 2, docLen: 140, df: 18 },
      { id: "huge-4", scopeId: "huge", tf: 2, docLen: 260, df: 40 },
      { id: "huge-5", scopeId: "huge", tf: 1, docLen: 120, df: 25 },
      { id: "huge-6", scopeId: "huge", tf: 3, docLen: 300, df: 15 },
      { id: "huge-7", scopeId: "huge", tf: 1, docLen: 400, df: 50 },
    ]),
  };
}

function exactMergedReference(
  scopeLists: Readonly<Record<string, readonly CrossScopeScoredDoc[]>>,
): CrossScopeScoredDoc[] {
  return Object.values(scopeLists)
    .flatMap((docs) => docs.map((doc) => ({ ...doc })))
    .sort((left, right) => right.globalScore - left.globalScore);
}

describe("p80-global-comparable-ranking positive control", () => {
  test("P80_GLOBAL_RANKING_SCHEMA is the frozen schema identifier", () => {
    expect(P80_GLOBAL_RANKING_SCHEMA).toBe("cortex/p80-global-ranking@1");
  });

  test("computeGloballyComparableBm25 is identical across imbalanced scopes", () => {
    const globalStats = {
      globalAvgDocLen: GLOBAL_AVG_DOC_LEN,
      globalDocFreq: 24,
      globalDocCount: GLOBAL_DOC_COUNT,
    } as const;

    const tinyScopeScore = computeGloballyComparableBm25({
      tf: 2,
      docLen: 140,
      ...globalStats,
    });
    const hugeScopeScore = computeGloballyComparableBm25({
      tf: 2,
      docLen: 140,
      ...globalStats,
    });

    expect(Number.isFinite(tinyScopeScore)).toBe(true);
    expect(tinyScopeScore).toBeGreaterThan(0);
    expect(tinyScopeScore).toBe(hugeScopeScore);

    const explicitDefaultScore = computeGloballyComparableBm25({
      tf: 2,
      docLen: 140,
      ...globalStats,
      k1: 1.2,
      b: 0.75,
    });
    expect(tinyScopeScore).toBeCloseTo(explicitDefaultScore, 12);

    const tfOne = computeGloballyComparableBm25({
      tf: 1,
      docLen: 140,
      ...globalStats,
    });
    const tfThree = computeGloballyComparableBm25({
      tf: 3,
      docLen: 140,
      ...globalStats,
    });
    const tfEight = computeGloballyComparableBm25({
      tf: 8,
      docLen: 140,
      ...globalStats,
    });
    expect(tfOne).toBeLessThan(tfThree);
    expect(tfThree).toBeLessThan(tfEight);

    const shortDoc = computeGloballyComparableBm25({
      tf: 3,
      docLen: 80,
      ...globalStats,
    });
    const longDoc = computeGloballyComparableBm25({
      tf: 3,
      docLen: 400,
      ...globalStats,
    });
    expect(shortDoc).toBeGreaterThan(longDoc);

    const noLengthPenaltyShort = computeGloballyComparableBm25({
      tf: 3,
      docLen: 80,
      ...globalStats,
      b: 0,
    });
    const noLengthPenaltyLong = computeGloballyComparableBm25({
      tf: 3,
      docLen: 400,
      ...globalStats,
      b: 0,
    });
    expect(noLengthPenaltyShort).toBeCloseTo(noLengthPenaltyLong, 12);

    const rareTerm = computeGloballyComparableBm25({
      tf: 2,
      docLen: 140,
      globalAvgDocLen: GLOBAL_AVG_DOC_LEN,
      globalDocFreq: 12,
      globalDocCount: GLOBAL_DOC_COUNT,
    });
    const commonTerm = computeGloballyComparableBm25({
      tf: 2,
      docLen: 140,
      globalAvgDocLen: GLOBAL_AVG_DOC_LEN,
      globalDocFreq: 1200,
      globalDocCount: GLOBAL_DOC_COUNT,
    });
    expect(rareTerm).toBeGreaterThan(commonTerm);
  });

  test("mergeCrossScopeComparableResults preserves exact merged reference order across imbalanced scopes", () => {
    const scopeLists = buildImbalancedScopeLists();
    expect(scopeLists.tiny!.length).toBe(1);
    expect(scopeLists.medium!.length).toBe(2);
    expect(scopeLists.huge!.length).toBe(7);

    const reference = exactMergedReference(scopeLists);
    expect(reference).toHaveLength(10);
    expect(new Set(reference.map((doc) => doc.globalScore)).size).toBe(reference.length);
    const expectedIds = reference.map((doc) => doc.id);

    const result: GlobalMergeResult = mergeCrossScopeComparableResults(scopeLists, 10);

    expect(result.schema).toBe(P80_GLOBAL_RANKING_SCHEMA);
    expect(result.orderedIds).toEqual(expectedIds);
    expect(result.merged.map((doc) => doc.id)).toEqual(expectedIds);
    expect(result.merged.map((doc) => doc.scopeId)).toEqual(
      reference.map((doc) => doc.scopeId),
    );
    expect(result.matchesExactReference).toBe(true);
    expect(result.localRankBiasDetected).toBe(false);
    expect(result.orderedIds[0]).toBe("tiny-1");
    expect(result.orderedIds).toContain("huge-1");
  });

  test("mergeCrossScopeComparableResults keeps the exact merged prefix for bounded topK", () => {
    const scopeLists = buildImbalancedScopeLists();
    const reference = exactMergedReference(scopeLists);
    const expectedTopIds = reference.slice(0, 4).map((doc) => doc.id);

    const bounded: GlobalMergeResult = mergeCrossScopeComparableResults(scopeLists, 4);

    expect(bounded.schema).toBe(P80_GLOBAL_RANKING_SCHEMA);
    expect(bounded.orderedIds).toEqual(expectedTopIds);
    expect(bounded.merged.map((doc) => doc.id)).toEqual(expectedTopIds);
    expect(bounded.merged).toHaveLength(4);
    expect(bounded.matchesExactReference).toBe(true);
    expect(bounded.localRankBiasDetected).toBe(false);
    expect(bounded.orderedIds[0]).toBe("tiny-1");

    const full: GlobalMergeResult = mergeCrossScopeComparableResults(scopeLists, 50);
    expect(full.orderedIds).toEqual(reference.map((doc) => doc.id));
    expect(full.matchesExactReference).toBe(true);
    expect(full.localRankBiasDetected).toBe(false);
  });
});
