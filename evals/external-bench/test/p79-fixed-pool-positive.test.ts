/**
 * Independent positive control for the p79 fixed-pool contract.
 *
 * Exercises only the frozen symbols from ../src/p79-fixed-pool.ts:
 * - freezing a 120-document candidate list to the top 100 with deterministic
 *   score-descending / docId-ascending tie-breaking, including ties that straddle
 *   the cutoff and a shuffled input order;
 * - input-order invariance, non-mutation of the caller's candidate list, and
 *   stable pool digests;
 * - verifyExactPoolPermutation accepts reversed and feature-reranked exact
 *   permutations of the frozen pool with matching digests and no pool drift.
 */

import { describe, expect, test } from "bun:test";

import {
  P79_FIXED_POOL_SCHEMA,
  freezeTopKCandidatePool,
  verifyExactPoolPermutation,
  type FrozenCandidateItem,
  type FrozenCandidatePool,
  type PoolPermutationCheck,
} from "../src/p79-fixed-pool.ts";

const QUERY_ID = "q-p79-fixed-pool-positive";
const CANDIDATE_COUNT = 120;
const POOL_SIZE = 100;

function shuffleDeterministically<T>(items: readonly T[], seed = 0x79): T[] {
  const shuffled = items.slice();
  let state = seed >>> 0;
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const left = shuffled[i] as T;
    shuffled[i] = shuffled[j] as T;
    shuffled[j] = left;
  }
  return shuffled;
}

function buildCandidates(): FrozenCandidateItem[] {
  // 20 score bands of 6 documents each (9.5 down to 0.0). The top-100 cut
  // slices through band 3 (doc-096..doc-101), forcing an ID tie-break.
  return Array.from({ length: CANDIDATE_COUNT }, (_, index) => {
    const reverseIndex = CANDIDATE_COUNT - 1 - index;
    const band = Math.floor(reverseIndex / 6);
    return {
      docId: `doc-${String(index).padStart(3, "0")}`,
      baseScore: band * 0.5,
      features: {
        lexical: band / 4,
        rerankSignal: ((index * 37) % 101) / 10,
      },
    };
  });
}

function oracleTop(candidates: readonly FrozenCandidateItem[], topK: number): FrozenCandidateItem[] {
  return candidates
    .slice()
    .sort((left, right) => {
      if (right.baseScore !== left.baseScore) {
        return right.baseScore - left.baseScore;
      }
      if (left.docId < right.docId) return -1;
      if (left.docId > right.docId) return 1;
      return 0;
    })
    .slice(0, topK);
}

function frozenPool(candidates: readonly FrozenCandidateItem[]): FrozenCandidatePool {
  return freezeTopKCandidatePool({
    queryId: QUERY_ID,
    candidates: shuffleDeterministically(candidates),
  });
}

describe("p79 fixed candidate pool positive control", () => {
  test("freezes 120 candidates to the deterministic top 100 by score then docId", () => {
    const candidates = buildCandidates();
    const candidateById = new Map(candidates.map((item) => [item.docId, item]));

    expect(P79_FIXED_POOL_SCHEMA).toBe("cortex/p79-fixed-pool@1");

    const pool = frozenPool(candidates);
    const oracle = oracleTop(candidates, POOL_SIZE);
    const oracleIds = oracle.map((item) => item.docId);

    expect(pool.schema).toBe(P79_FIXED_POOL_SCHEMA);
    expect(pool.queryId).toBe(QUERY_ID);
    expect(pool.topK).toBe(POOL_SIZE);
    expect(pool.items).toHaveLength(POOL_SIZE);
    expect(pool.orderedDocIds).toEqual(oracleIds);
    expect(pool.items.map((item) => item.docId)).toEqual(oracleIds);
    expect(new Set(pool.orderedDocIds).size).toBe(POOL_SIZE);
    expect(typeof pool.poolDigest).toBe("string");
    expect(pool.poolDigest.length).toBeGreaterThan(0);

    // The cutoff splits a six-way tie: the four smallest ids survive and the
    // two larger ids at the same score are dropped.
    expect(pool.orderedDocIds[95]).toBe("doc-095");
    expect(pool.orderedDocIds[96]).toBe("doc-096");
    expect(pool.orderedDocIds[99]).toBe("doc-099");
    expect(pool.orderedDocIds).toContain("doc-096");
    expect(pool.orderedDocIds).toContain("doc-099");
    expect(pool.orderedDocIds).not.toContain("doc-100");
    expect(pool.orderedDocIds).not.toContain("doc-101");
    expect(pool.orderedDocIds).not.toContain("doc-119");

    for (const item of pool.items) {
      const source = candidateById.get(item.docId);
      expect(source).toBeDefined();
      expect(item.baseScore).toBe(source!.baseScore);
      expect(item.features).toEqual(source?.features);
    }
  });

  test("is invariant to input order, supports explicit topK 100, and leaves inputs untouched", () => {
    const candidates = buildCandidates();
    const shuffled = shuffleDeterministically(candidates);
    const shuffledOrderBefore = shuffled.map((item) => item.docId);

    const shuffledPool = freezeTopKCandidatePool({
      queryId: QUERY_ID,
      candidates: shuffled,
    });
    const reversedPool = freezeTopKCandidatePool({
      queryId: QUERY_ID,
      candidates: candidates.slice().reverse(),
    });
    const explicitPool = freezeTopKCandidatePool({
      queryId: QUERY_ID,
      candidates: shuffled,
      topK: POOL_SIZE,
    });

    expect(shuffled.map((item) => item.docId)).toEqual(shuffledOrderBefore);

    expect(shuffledPool.topK).toBe(POOL_SIZE);
    expect(reversedPool.topK).toBe(POOL_SIZE);
    expect(explicitPool.topK).toBe(POOL_SIZE);

    expect(reversedPool.orderedDocIds).toEqual(shuffledPool.orderedDocIds);
    expect(reversedPool.items).toEqual(shuffledPool.items);
    expect(reversedPool.poolDigest).toBe(shuffledPool.poolDigest);

    expect(explicitPool.orderedDocIds).toEqual(shuffledPool.orderedDocIds);
    expect(explicitPool.items).toEqual(shuffledPool.items);
    expect(explicitPool.poolDigest).toBe(shuffledPool.poolDigest);
  });

  test("accepts a reversed exact pool permutation with matching digests and no drift", () => {
    const pool = frozenPool(buildCandidates());
    const originalOrder = pool.orderedDocIds.slice();
    const originalItems = pool.items.slice();
    const originalDigest = pool.poolDigest;

    const reversed = pool.orderedDocIds.slice().reverse();
    expect(reversed).toHaveLength(POOL_SIZE);
    expect(reversed[0]).toBe(originalOrder[POOL_SIZE - 1]);
    expect(new Set(reversed)).toEqual(new Set(originalOrder));

    const check: PoolPermutationCheck = verifyExactPoolPermutation(pool, reversed);

    expect(check.schema).toBe(P79_FIXED_POOL_SCHEMA);
    expect(check.valid).toBe(true);
    expect(check.expectedPoolDigest).toBe(pool.poolDigest);
    expect(check.expectedPoolDigest).toBe(originalDigest);
    expect(check.observedPoolDigest).toBe(check.expectedPoolDigest);
    expect(check.addedIds).toEqual([]);
    expect(check.droppedIds).toEqual([]);
    expect(check.duplicateIds).toEqual([]);
    expect(Array.isArray(check.reasons)).toBe(true);

    // Verification must not mutate the frozen pool.
    expect(pool.orderedDocIds).toEqual(originalOrder);
    expect(pool.items).toEqual(originalItems);
    expect(pool.poolDigest).toBe(originalDigest);
  });

  test("accepts a reranked exact permutation of the same frozen candidate set", () => {
    const pool = frozenPool(buildCandidates());

    const reranked = pool.items
      .slice()
      .sort((left, right) => {
        const leftSignal = left.features?.rerankSignal ?? 0;
        const rightSignal = right.features?.rerankSignal ?? 0;
        if (rightSignal !== leftSignal) return rightSignal - leftSignal;
        if (left.docId < right.docId) return -1;
        if (left.docId > right.docId) return 1;
        return 0;
      })
      .map((item) => item.docId);

    expect(reranked).toHaveLength(POOL_SIZE);
    expect(new Set(reranked)).toEqual(new Set(pool.orderedDocIds));
    expect(reranked).not.toEqual(pool.orderedDocIds);

    const check: PoolPermutationCheck = verifyExactPoolPermutation(pool, reranked);

    expect(check.schema).toBe(P79_FIXED_POOL_SCHEMA);
    expect(check.valid).toBe(true);
    expect(check.expectedPoolDigest).toBe(pool.poolDigest);
    expect(check.observedPoolDigest).toBe(check.expectedPoolDigest);
    expect(check.addedIds).toEqual([]);
    expect(check.droppedIds).toEqual([]);
    expect(check.duplicateIds).toEqual([]);
    expect(Array.isArray(check.reasons)).toBe(true);
  });
});
