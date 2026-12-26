/**
 * Tests for fixed top-K candidate pool freezing and exact permutation checks.
 */

import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";

import {
  P79_FIXED_POOL_SCHEMA,
  freezeTopKCandidatePool,
  verifyExactPoolPermutation,
  type FrozenCandidateItem,
} from "../src/p79-fixed-pool.ts";

function sha256OfSortedIds(ids: readonly string[]): string {
  const uniqueSorted = [...new Set(ids)].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return createHash("sha256")
    .update(JSON.stringify(uniqueSorted), "utf8")
    .digest("hex");
}

function makeCandidates(count: number): FrozenCandidateItem[] {
  return Array.from({ length: count }, (_, index) => ({
    docId: `doc-${String(index).padStart(3, "0")}`,
    baseScore: count - index,
  }));
}

describe("freezeTopKCandidatePool", () => {
  test("exports the schema constant", () => {
    expect(P79_FIXED_POOL_SCHEMA).toBe("cortex/p79-fixed-pool@1");
  });

  test("defaults to topK=100 and records pool fields", () => {
    const candidates = makeCandidates(120);
    const pool = freezeTopKCandidatePool({
      queryId: "q-1",
      candidates,
    });

    expect(pool.schema).toBe(P79_FIXED_POOL_SCHEMA);
    expect(pool.queryId).toBe("q-1");
    expect(pool.topK).toBe(100);
    expect(pool.items).toHaveLength(100);
    expect(pool.orderedDocIds).toHaveLength(100);
    expect(pool.orderedDocIds[0]).toBe("doc-000");
    expect(pool.orderedDocIds[99]).toBe("doc-099");
    expect(pool.poolDigest).toBe(sha256OfSortedIds(pool.orderedDocIds));
    expect(pool.poolDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  test("deduplicates by docId keeping the highest baseScore", () => {
    const candidates: FrozenCandidateItem[] = [
      { docId: "a", baseScore: 1, features: { old: 1 } },
      { docId: "b", baseScore: 5 },
      { docId: "a", baseScore: 9, features: { fresh: 2 } },
      { docId: "c", baseScore: 3 },
      { docId: "b", baseScore: 2 },
    ];

    const pool = freezeTopKCandidatePool({
      queryId: "q-dedupe",
      candidates,
      topK: 10,
    });

    expect(pool.items).toHaveLength(3);
    expect(pool.items.map((item) => item.docId)).toEqual(["a", "b", "c"]);
    expect(pool.items[0]!.baseScore).toBe(9);
    expect(pool.items[0]!.features).toEqual({ fresh: 2 });
    expect(pool.items[1]!.baseScore).toBe(5);
    expect(pool.orderedDocIds).toEqual(["a", "b", "c"]);
  });

  test("sorts deterministically by baseScore DESC then docId ASC", () => {
    const candidates: FrozenCandidateItem[] = [
      { docId: "z", baseScore: 5 },
      { docId: "b", baseScore: 7 },
      { docId: "a", baseScore: 7 },
      { docId: "c", baseScore: 7 },
      { docId: "m", baseScore: 1 },
    ];

    const pool = freezeTopKCandidatePool({
      queryId: "q-sort",
      candidates,
    });

    expect(pool.orderedDocIds).toEqual(["a", "b", "c", "z", "m"]);
  });

  test("is independent of input order for unique candidates", () => {
    const candidates = makeCandidates(30);
    const reference = freezeTopKCandidatePool({
      queryId: "q-order",
      candidates,
      topK: 10,
    });

    const reversed = freezeTopKCandidatePool({
      queryId: "q-order",
      candidates: [...candidates].reverse(),
      topK: 10,
    });
    const shuffled = freezeTopKCandidatePool({
      queryId: "q-order",
      candidates: [
        candidates[17]!,
        candidates[2]!,
        candidates[29]!,
        ...candidates.filter((_, index) => ![2, 17, 29].includes(index)),
      ],
      topK: 10,
    });

    expect(reversed).toEqual(reference);
    expect(shuffled).toEqual(reference);
  });

  test("slices exactly topK after dedupe and ordering", () => {
    const candidates: FrozenCandidateItem[] = [
      { docId: "d4", baseScore: 4 },
      { docId: "d1", baseScore: 10 },
      { docId: "d3", baseScore: 20 },
      { docId: "d2", baseScore: 30 },
      { docId: "d4", baseScore: 12 },
    ];

    const pool = freezeTopKCandidatePool({
      queryId: "q-slice",
      candidates,
      topK: 2,
    });

    expect(pool.topK).toBe(2);
    expect(pool.items.map((item) => item.docId)).toEqual(["d2", "d3"]);
    expect(pool.items.map((item) => item.baseScore)).toEqual([30, 20]);
    expect(pool.orderedDocIds).toEqual(["d2", "d3"]);
    expect(pool.poolDigest).toBe(sha256OfSortedIds(["d2", "d3"]));
  });

  test("handles fewer candidates than topK, topK=0 and empty input", () => {
    const few = freezeTopKCandidatePool({
      queryId: "q-few",
      candidates: [{ docId: "only", baseScore: 1 }],
    });
    expect(few.topK).toBe(100);
    expect(few.items).toHaveLength(1);
    expect(few.orderedDocIds).toEqual(["only"]);

    const zero = freezeTopKCandidatePool({
      queryId: "q-zero",
      candidates: [{ docId: "only", baseScore: 1 }],
      topK: 0,
    });
    expect(zero.topK).toBe(0);
    expect(zero.items).toEqual([]);
    expect(zero.orderedDocIds).toEqual([]);
    expect(zero.poolDigest).toBe(sha256OfSortedIds([]));

    const empty = freezeTopKCandidatePool({
      queryId: "q-empty",
      candidates: [],
    });
    expect(empty.items).toEqual([]);
    expect(empty.poolDigest).toBe(sha256OfSortedIds([]));
  });

  test("computes poolDigest over sorted unique orderedDocIds", () => {
    const pool = freezeTopKCandidatePool({
      queryId: "q-digest",
      candidates: [
        { docId: "b", baseScore: 2 },
        { docId: "a", baseScore: 1 },
      ],
    });

    expect(pool.orderedDocIds).toEqual(["b", "a"]);
    expect(pool.poolDigest).toBe(sha256OfSortedIds(["a", "b"]));
    expect(pool.poolDigest).not.toBe(
      createHash("sha256").update(JSON.stringify(["b", "a"])).digest("hex"),
    );
  });

  test("does not mutate inputs and preserves features", () => {
    const features = { bm25: 1.5, dense: 0.25 };
    const candidates: FrozenCandidateItem[] = [
      { docId: "x", baseScore: 1, features },
      { docId: "y", baseScore: 2 },
    ];
    const snapshot = JSON.parse(JSON.stringify(candidates));

    const pool = freezeTopKCandidatePool({
      queryId: "q-immut",
      candidates,
    });

    expect(candidates).toEqual(snapshot);
    expect(pool.items.find((item) => item.docId === "x")!.features).toEqual(
      features,
    );
  });
});

describe("verifyExactPoolPermutation", () => {
  function frozenPool() {
    return freezeTopKCandidatePool({
      queryId: "q-perm",
      candidates: [
        { docId: "a", baseScore: 9 },
        { docId: "b", baseScore: 7 },
        { docId: "c", baseScore: 5 },
      ],
    });
  }

  test("accepts an exact permutation with preserved pool digest", () => {
    const pool = frozenPool();
    const check = verifyExactPoolPermutation(pool, ["c", "a", "b"]);

    expect(check.schema).toBe(P79_FIXED_POOL_SCHEMA);
    expect(check.valid).toBe(true);
    expect(check.expectedPoolDigest).toBe(pool.poolDigest);
    expect(check.observedPoolDigest).toBe(pool.poolDigest);
    expect(check.addedIds).toEqual([]);
    expect(check.droppedIds).toEqual([]);
    expect(check.duplicateIds).toEqual([]);
    expect(check.reasons).toEqual([]);
  });

  test("accepts identity ordering and empty pools", () => {
    const pool = frozenPool();
    const identity = verifyExactPoolPermutation(pool, pool.orderedDocIds);
    expect(identity.valid).toBe(true);

    const emptyPool = freezeTopKCandidatePool({
      queryId: "q-empty-perm",
      candidates: [],
    });
    const emptyCheck = verifyExactPoolPermutation(emptyPool, []);
    expect(emptyCheck.valid).toBe(true);
    expect(emptyCheck.observedPoolDigest).toBe(emptyPool.poolDigest);
    expect(emptyCheck.reasons).toEqual([]);
  });

  test("flags duplicates", () => {
    const pool = frozenPool();
    const check = verifyExactPoolPermutation(pool, ["a", "b", "b", "c"]);

    expect(check.valid).toBe(false);
    expect(check.duplicateIds).toEqual(["b"]);
    expect(check.addedIds).toEqual([]);
    expect(check.droppedIds).toEqual([]);
    expect(check.reasons).toContain("duplicate_ids");
    expect(check.reasons).toContain("pool_size_mismatch");
  });

  test("flags duplicates that substitute for a missing pool member", () => {
    const pool = frozenPool();
    const check = verifyExactPoolPermutation(pool, ["a", "b", "b"]);

    expect(check.valid).toBe(false);
    expect(check.duplicateIds).toEqual(["b"]);
    expect(check.droppedIds).toEqual(["c"]);
    expect(check.addedIds).toEqual([]);
    expect(check.observedPoolDigest).toBe(sha256OfSortedIds(["a", "b"]));
    expect(check.observedPoolDigest).not.toBe(pool.poolDigest);
    expect(check.reasons).toContain("dropped_ids");
  });

  test("flags added IDs not in the frozen pool", () => {
    const pool = frozenPool();
    // Extra added ID.
    const extra = verifyExactPoolPermutation(pool, ["a", "b", "c", "d"]);
    expect(extra.valid).toBe(false);
    expect(extra.addedIds).toEqual(["d"]);
    expect(extra.droppedIds).toEqual([]);
    expect(extra.duplicateIds).toEqual([]);
    expect(extra.observedPoolDigest).toBe(
      sha256OfSortedIds(["a", "b", "c", "d"]),
    );
    expect(extra.observedPoolDigest).not.toBe(pool.poolDigest);
    expect(extra.reasons).toContain("added_ids");
    expect(extra.reasons).toContain("pool_size_mismatch");

    // Same-length substitution with an added ID.
    const substituted = verifyExactPoolPermutation(pool, ["a", "b", "z"]);
    expect(substituted.valid).toBe(false);
    expect(substituted.addedIds).toEqual(["z"]);
    expect(substituted.droppedIds).toEqual(["c"]);
    expect(substituted.observedPoolDigest).toBe(
      sha256OfSortedIds(["a", "b", "z"]),
    );
    expect(substituted.reasons).toContain("added_ids");
    expect(substituted.reasons).toContain("dropped_ids");
    expect(substituted.reasons).not.toContain("pool_size_mismatch");
  });

  test("flags dropped IDs missing from rerankedDocIds", () => {
    const pool = frozenPool();
    const check = verifyExactPoolPermutation(pool, ["a", "b"]);

    expect(check.valid).toBe(false);
    expect(check.droppedIds).toEqual(["c"]);
    expect(check.addedIds).toEqual([]);
    expect(check.duplicateIds).toEqual([]);
    expect(check.observedPoolDigest).toBe(sha256OfSortedIds(["a", "b"]));
    expect(check.reasons).toContain("dropped_ids");
    expect(check.reasons).toContain("pool_size_mismatch");
  });

  test("lists multiple duplicate, added and dropped IDs deterministically", () => {
    const pool = frozenPool();
    const check = verifyExactPoolPermutation(pool, ["z", "c", "c", "y", "z"]);

    expect(check.valid).toBe(false);
    expect(check.duplicateIds).toEqual(["c", "z"]);
    expect(check.addedIds).toEqual(["y", "z"]);
    expect(check.droppedIds).toEqual(["a", "b"]);
    expect(check.observedPoolDigest).toBe(
      sha256OfSortedIds(["z", "c", "y"]),
    );
    expect(check.reasons).toEqual([
      "added_ids",
      "dropped_ids",
      "duplicate_ids",
      "pool_size_mismatch",
    ]);
  });

  test("validity requires all four conditions", () => {
    const pool = frozenPool();

    expect(verifyExactPoolPermutation(pool, ["a", "b", "c"]).valid).toBe(true);
    expect(verifyExactPoolPermutation(pool, ["a", "b"]).valid).toBe(false);
    expect(verifyExactPoolPermutation(pool, ["a", "b", "c", "d"]).valid).toBe(
      false,
    );
    expect(verifyExactPoolPermutation(pool, ["a", "b", "b"]).valid).toBe(false);
    expect(verifyExactPoolPermutation(pool, ["a", "b", "x", "x"]).valid).toBe(
      false,
    );
  });
});
