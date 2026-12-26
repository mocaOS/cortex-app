/**
 * Independent negative/failure controls for p79-fixed-pool.
 *
 * Consumes only the frozen contract from "../src/p79-fixed-pool.ts".
 * A reranked arm must return an exact permutation of the frozen top-k pool.
 * Adding a doc outside the pool, dropping a doc, substituting one doc for
 * another, or duplicating a doc must all be rejected with valid === false and
 * the offending ids surfaced in addedIds, droppedIds or duplicateIds.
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

const QUERY_ID = "q:p79-fixed-pool-negative";
const OUTSIDE_DOC_ID = "doc-outside-pool";

const FROZEN_CANDIDATES: readonly FrozenCandidateItem[] = [
  { docId: "doc-a", baseScore: 9.5, features: { bm25: 6.2, dense: 0.91 } },
  { docId: "doc-b", baseScore: 8.1, features: { bm25: 5.4, dense: 0.84 } },
  { docId: "doc-c", baseScore: 6.7 },
  { docId: "doc-d", baseScore: 4.3, features: { bm25: 3.1, dense: 0.55 } },
  { docId: "doc-e", baseScore: 2.9, features: { bm25: 2.0, dense: 0.31 } },
];

function buildFrozenPool(): FrozenCandidatePool {
  return freezeTopKCandidatePool({
    queryId: QUERY_ID,
    candidates: FROZEN_CANDIDATES,
    topK: FROZEN_CANDIDATES.length,
  });
}

function validPermutation(pool: FrozenCandidatePool): string[] {
  // Reversing the frozen order is still an exact permutation of the pool.
  return [...pool.orderedDocIds].reverse();
}

function expectRejected(
  check: PoolPermutationCheck,
  pool: FrozenCandidatePool,
  expected: {
    addedIds?: readonly string[];
    droppedIds?: readonly string[];
    duplicateIds?: readonly string[];
  },
): void {
  expect(check.schema).toBe(P79_FIXED_POOL_SCHEMA);
  expect(check.expectedPoolDigest).toBe(pool.poolDigest);
  expect(check.valid).toBe(false);
  expect(check.reasons.length).toBeGreaterThan(0);

  const addedIds = expected.addedIds ?? [];
  const droppedIds = expected.droppedIds ?? [];
  const duplicateIds = expected.duplicateIds ?? [];

  expect([...check.addedIds].sort()).toEqual([...addedIds].sort());
  expect([...check.droppedIds].sort()).toEqual([...droppedIds].sort());
  expect([...check.duplicateIds].sort()).toEqual([...duplicateIds].sort());
}

describe("p79 fixed pool negative controls", () => {
  test("baseline exact permutations are accepted", () => {
    const pool = buildFrozenPool();
    expect(pool.schema).toBe(P79_FIXED_POOL_SCHEMA);

    for (const order of [
      [...pool.orderedDocIds],
      validPermutation(pool),
    ]) {
      const check = verifyExactPoolPermutation(pool, order);
      expect(check.schema).toBe(P79_FIXED_POOL_SCHEMA);
      expect(check.expectedPoolDigest).toBe(pool.poolDigest);
      expect(check.valid).toBe(true);
      expect(check.addedIds).toEqual([]);
      expect(check.droppedIds).toEqual([]);
      expect(check.duplicateIds).toEqual([]);
      expect(check.reasons).toEqual([]);
    }
  });

  test("rejects an arm that adds a doc outside the frozen pool", () => {
    const pool = buildFrozenPool();
    const order = [...validPermutation(pool), OUTSIDE_DOC_ID];

    const check = verifyExactPoolPermutation(pool, order);

    expectRejected(check, pool, { addedIds: [OUTSIDE_DOC_ID] });
  });

  test("rejects an arm that drops a doc from the frozen pool", () => {
    const pool = buildFrozenPool();
    const droppedDocId = pool.orderedDocIds[pool.orderedDocIds.length - 1]!;
    const order = validPermutation(pool).filter((id) => id !== droppedDocId);

    const check = verifyExactPoolPermutation(pool, order);

    expectRejected(check, pool, { droppedIds: [droppedDocId] });
  });

  test("rejects an arm that substitutes one doc for another", () => {
    const pool = buildFrozenPool();
    const order = validPermutation(pool);
    const substitutedDocId = order[0]!;
    order[0] = OUTSIDE_DOC_ID;

    const check = verifyExactPoolPermutation(pool, order);

    expectRejected(check, pool, {
      addedIds: [OUTSIDE_DOC_ID],
      droppedIds: [substitutedDocId],
    });
  });

  test("rejects an arm that duplicates a doc", () => {
    const pool = buildFrozenPool();
    const base = validPermutation(pool);
    const duplicatedDocId = base[0]!;
    const order = [...base, duplicatedDocId];

    const check = verifyExactPoolPermutation(pool, order);

    expectRejected(check, pool, { duplicateIds: [duplicatedDocId] });
  });
});
