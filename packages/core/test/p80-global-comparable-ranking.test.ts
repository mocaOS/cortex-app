import { describe, expect, test } from 'bun:test';

import {
  P80_GLOBAL_RANKING_SCHEMA,
  computeGloballyComparableBm25,
  mergeCrossScopeComparableResults,
  type CrossScopeScoredDoc,
} from '../src/p80-global-comparable-ranking.ts';

function scored(
  id: string,
  scopeId: string,
  globalScore: number,
  localRank?: number,
): CrossScopeScoredDoc {
  return localRank === undefined
    ? { id, scopeId, globalScore }
    : { id, scopeId, globalScore, localRank };
}

describe('computeGloballyComparableBm25', () => {
  test('matches the exact BM25+ formula using global statistics', () => {
    const input = {
      tf: 3,
      docLen: 120,
      globalAvgDocLen: 90,
      globalDocFreq: 25,
      globalDocCount: 10_000,
    };
    const k1 = 1.2;
    const b = 0.75;
    const idf = Math.log(1 + (10_000 - 25 + 0.5) / (25 + 0.5));
    const tfNorm =
      (3 * (k1 + 1)) /
      (3 + k1 * (1 - b + b * (120 / 90)));
    const expected = idf * tfNorm;

    const score = computeGloballyComparableBm25(input);
    expect(score).toBeCloseTo(expected, 12);
    expect(score).toBeGreaterThan(0);
  });

  test('respects custom k1 and b parameters', () => {
    const base = {
      tf: 2,
      docLen: 40,
      globalAvgDocLen: 80,
      globalDocFreq: 5,
      globalDocCount: 1000,
    };
    const idf = Math.log(1 + (1000 - 5 + 0.5) / (5 + 0.5));
    const k1 = 2.0;
    const b = 0.5;
    const tfNorm =
      (2 * (k1 + 1)) /
      (2 + k1 * (1 - b + b * (40 / 80)));

    expect(
      computeGloballyComparableBm25({ ...base, k1, b }),
    ).toBeCloseTo(idf * tfNorm, 12);
  });

  test('identical documents receive identical global scores across scopes', () => {
    const doc = { tf: 2, docLen: 75, globalDocFreq: 10, globalDocCount: 50_000 };
    const globalAvgDocLen = 100;

    const inSmallScope = computeGloballyComparableBm25({
      ...doc,
      globalAvgDocLen,
    });
    const inLargeScope = computeGloballyComparableBm25({
      ...doc,
      globalAvgDocLen,
    });

    expect(inSmallScope).toBe(inLargeScope);
    expect(inSmallScope).toBeGreaterThan(0);
  });

  test('global statistics change the score when local scope size changes', () => {
    const doc = { tf: 1, docLen: 100, globalAvgDocLen: 100 };
    const smallCorpus = computeGloballyComparableBm25({
      ...doc,
      globalDocFreq: 1,
      globalDocCount: 100,
    });
    const largeCorpus = computeGloballyComparableBm25({
      ...doc,
      globalDocFreq: 1,
      globalDocCount: 50_000,
    });

    expect(largeCorpus).toBeGreaterThan(smallCorpus);
  });

  test('returns zero when term frequency is zero or negative', () => {
    const base = {
      docLen: 10,
      globalAvgDocLen: 10,
      globalDocFreq: 1,
      globalDocCount: 100,
    };
    expect(computeGloballyComparableBm25({ ...base, tf: 0 })).toBe(0);
    expect(computeGloballyComparableBm25({ ...base, tf: -2 })).toBe(0);
  });

  test('returns zero when global document count is zero or negative', () => {
    const base = {
      tf: 1,
      docLen: 10,
      globalAvgDocLen: 10,
      globalDocFreq: 1,
    };
    expect(
      computeGloballyComparableBm25({ ...base, globalDocCount: 0 }),
    ).toBe(0);
    expect(
      computeGloballyComparableBm25({ ...base, globalDocCount: -5 }),
    ).toBe(0);
  });

  test('clamps global average document length at one', () => {
    const base = {
      tf: 2,
      docLen: 3,
      globalDocFreq: 4,
      globalDocCount: 200,
    };
    const zeroAvg = computeGloballyComparableBm25({
      ...base,
      globalAvgDocLen: 0,
    });
    const oneAvg = computeGloballyComparableBm25({
      ...base,
      globalAvgDocLen: 1,
    });

    expect(zeroAvg).toBe(oneAvg);
    expect(zeroAvg).toBeGreaterThan(0);
  });
});

describe('mergeCrossScopeComparableResults', () => {
  test('flattens all scopes and sorts by globalScore descending', () => {
    const result = mergeCrossScopeComparableResults(
      {
        alpha: [
          scored('a1', 'alpha', 2.5, 1),
          scored('a2', 'alpha', 7.25, 2),
        ],
        beta: [
          scored('b1', 'beta', 4.0, 1),
          scored('b2', 'beta', 9.5, 2),
        ],
      },
      4,
    );

    expect(result.schema).toBe(P80_GLOBAL_RANKING_SCHEMA);
    expect(result.orderedIds).toEqual(['b2', 'a2', 'b1', 'a1']);
    expect(result.merged.map((doc) => doc.globalScore)).toEqual([
      9.5, 7.25, 4.0, 2.5,
    ]);
    expect(result.matchesExactReference).toBe(true);
    expect(result.localRankBiasDetected).toBe(false);
  });

  test('breaks equal global scores deterministically by id ascending', () => {
    const scopeLists = {
      one: [
        scored('delta', 'one', 5),
        scored('bravo', 'one', 5),
      ],
      two: [
        scored('charlie', 'two', 5),
        scored('alpha', 'two', 5),
      ],
    };

    const first = mergeCrossScopeComparableResults(scopeLists, 4);
    const reversed = mergeCrossScopeComparableResults(
      {
        two: [...scopeLists.two].reverse(),
        one: [...scopeLists.one].reverse(),
      },
      4,
    );

    expect(first.orderedIds).toEqual(['alpha', 'bravo', 'charlie', 'delta']);
    expect(reversed.orderedIds).toEqual(first.orderedIds);
    expect(first.matchesExactReference).toBe(true);
    expect(first.localRankBiasDetected).toBe(false);
  });

  test('slices merged output to topK', () => {
    const result = mergeCrossScopeComparableResults(
      {
        a: [scored('a', 'a', 1), scored('c', 'a', 3)],
        b: [scored('b', 'b', 2), scored('d', 'b', 4)],
      },
      2,
    );

    expect(result.orderedIds).toEqual(['d', 'c']);
    expect(result.merged).toHaveLength(2);
    expect(result.matchesExactReference).toBe(true);
    expect(result.localRankBiasDetected).toBe(false);
  });

  test('ignores localRank when ordering globally comparable results', () => {
    const result = mergeCrossScopeComparableResults(
      {
        weakScope: [
          scored('weak-local-rank-one', 'weakScope', 1.1, 1),
          scored('weak-local-rank-two', 'weakScope', 0.9, 2),
        ],
        strongScope: [scored('strong-global', 'strongScope', 8.4, 7)],
      },
      3,
    );

    expect(result.orderedIds).toEqual([
      'strong-global',
      'weak-local-rank-one',
      'weak-local-rank-two',
    ]);
    expect(result.matchesExactReference).toBe(true);
    expect(result.localRankBiasDetected).toBe(false);
  });

  test('preserves scopeId and optional localRank on merged documents', () => {
    const doc = scored('doc', 'scope-a', 3.5, 2);
    const result = mergeCrossScopeComparableResults({ 'scope-a': [doc] }, 1);

    expect(result.merged).toEqual([doc]);
    expect(result.merged[0]).not.toBe(doc);
    expect(result.matchesExactReference).toBe(true);
    expect(result.localRankBiasDetected).toBe(false);
  });

  test('matches the exact merged reference for imbalanced bounded lists', () => {
    const scopeLists = {
      small: [
        scored('s3', 'small', 3.2, 3),
        scored('s1', 'small', 9.0, 1),
        scored('s2', 'small', 4.4, 2),
      ],
      large: [
        scored('l1', 'large', 12.5, 1),
        scored('l2', 'large', 9.0, 2),
        scored('l3', 'large', 6.1, 3),
        scored('l4', 'large', 4.4, 4),
        scored('l5', 'large', 1.0, 5),
      ],
    };
    const exactReference = [
      'l1',
      'l2',
      's1',
      'l3',
      'l4',
      's2',
      's3',
      'l5',
    ];

    const result = mergeCrossScopeComparableResults(scopeLists, 8);
    expect(result.orderedIds).toEqual(exactReference);
    expect(result.matchesExactReference).toBe(true);
    expect(result.localRankBiasDetected).toBe(false);
  });

  test('handles zero, negative, oversized and empty topK inputs', () => {
    const scopeLists = {
      a: [scored('a', 'a', 2), scored('b', 'a', 1)],
    };

    const zero = mergeCrossScopeComparableResults(scopeLists, 0);
    expect(zero.merged).toEqual([]);
    expect(zero.orderedIds).toEqual([]);
    expect(zero.matchesExactReference).toBe(true);
    expect(zero.localRankBiasDetected).toBe(false);

    const negative = mergeCrossScopeComparableResults(scopeLists, -3);
    expect(negative.orderedIds).toEqual([]);

    const oversized = mergeCrossScopeComparableResults(scopeLists, 99);
    expect(oversized.orderedIds).toEqual(['a', 'b']);

    const empty = mergeCrossScopeComparableResults({}, 5);
    expect(empty.merged).toEqual([]);
    expect(empty.orderedIds).toEqual([]);
    expect(empty.matchesExactReference).toBe(true);
    expect(empty.localRankBiasDetected).toBe(false);
  });

  test('is independent of scope map insertion order', () => {
    const one = scored('x', 'scope-1', 3.3, 1);
    const two = scored('y', 'scope-2', 3.3, 1);
    const first = mergeCrossScopeComparableResults(
      { 'scope-1': [one], 'scope-2': [two] },
      2,
    );
    const second = mergeCrossScopeComparableResults(
      { 'scope-2': [two], 'scope-1': [one] },
      2,
    );

    expect(first.orderedIds).toEqual(['x', 'y']);
    expect(second.orderedIds).toEqual(first.orderedIds);
    expect(second.merged).toEqual(first.merged);
  });
});
