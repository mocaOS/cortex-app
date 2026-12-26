/**
 * Wave 80 — scoped epoch LRU independent positive control.
 *
 * Frozen-contract assertions:
 *  - the schema constant identifies cortex/p80-scope-epoch-lru@1;
 *  - an unrelated write on scope B leaves hot scope A fresh and readable at
 *    its existing epoch (`get("scope:a", "ep1")` still hits, staleWithheld 0);
 *  - invalidating scope B leaves hot scope A cached with its rows accounted;
 *  - touching hot scope A keeps it resident when an unrelated scope pushes the
 *    scope-count cap.
 */

import { describe, expect, test } from "bun:test";

import {
  P80_SCOPE_EPOCH_LRU_SCHEMA,
  createScopedEpochLruCache,
  type ScopedEpochCacheStats,
  type ScopedEpochLruCache,
} from "../src/p80-scope-epoch-lru.ts";

interface CachedRows {
  label: string;
  rows: readonly string[];
}

function newCache(maxScopes: number, maxTotalRows: number): ScopedEpochLruCache<CachedRows> {
  return createScopedEpochLruCache<CachedRows>({ maxScopes, maxTotalRows });
}

describe("p80-scope-epoch-lru positive control", () => {
  test("schema constant identifies the scoped epoch LRU contract", () => {
    expect(P80_SCOPE_EPOCH_LRU_SCHEMA).toBe("cortex/p80-scope-epoch-lru@1");
  });

  test("preserves hot scope A after an unrelated write on scope B", () => {
    const cache = newCache(8, 1_000);
    const hotA: CachedRows = {
      label: "scope:a:ep1",
      rows: ["a-row-1", "a-row-2"],
    };
    const coldB: CachedRows = {
      label: "scope:b:ep1",
      rows: ["b-row-1"],
    };
    const bumpedB: CachedRows = {
      label: "scope:b:ep2",
      rows: ["b-row-1", "b-row-2", "b-row-3"],
    };

    cache.set("scope:a", "ep1", hotA, 12);
    cache.set("scope:b", "ep1", coldB, 6);
    expect(cache.get("scope:a", "ep1")).toBe(hotA);

    // Unrelated write: scope B advances to a new epoch and row count.
    cache.set("scope:b", "ep2", bumpedB, 18);

    const preserved = cache.get("scope:a", "ep1");
    const stats: ScopedEpochCacheStats = cache.stats();

    expect(preserved).toBe(hotA);
    expect(stats.staleWithheld).toBe(0);
    expect(stats.misses).toBe(0);
    expect(stats.hits).toBeGreaterThanOrEqual(2);
    expect(stats.evictions).toBe(0);
    expect(stats.cachedScopes).toBe(2);
    expect(stats.totalRows).toBe(30);
    expect(cache.hasFresh("scope:a", "ep1")).toBe(true);
    expect(cache.hasFresh("scope:b", "ep2")).toBe(true);
  });

  test("preserves hot scope A after invalidating unrelated scope B", () => {
    const cache = newCache(8, 1_000);
    const hotA: CachedRows = {
      label: "scope:a:ep1",
      rows: ["a-row-1", "a-row-2"],
    };
    const coldB: CachedRows = {
      label: "scope:b:ep1",
      rows: ["b-row-1"],
    };

    cache.set("scope:a", "ep1", hotA, 12);
    cache.set("scope:b", "ep1", coldB, 6);
    expect(cache.get("scope:a", "ep1")).toBe(hotA);

    const invalidated = cache.invalidateScope("scope:b");
    const preserved = cache.get("scope:a", "ep1");
    const stats: ScopedEpochCacheStats = cache.stats();

    expect(invalidated).toBe(true);
    expect(preserved).toBe(hotA);
    expect(stats.staleWithheld).toBe(0);
    expect(stats.misses).toBe(0);
    expect(stats.hits).toBeGreaterThanOrEqual(2);
    expect(stats.evictions).toBe(0);
    expect(stats.cachedScopes).toBe(1);
    expect(stats.totalRows).toBe(12);
    expect(cache.hasFresh("scope:a", "ep1")).toBe(true);
    expect(cache.hasFresh("scope:b", "ep1")).toBe(false);
  });

  test("keeps hot scope A resident when an unrelated scope pushes the scope cap", () => {
    const cache = newCache(2, 1_000);
    const hotA: CachedRows = {
      label: "scope:a:ep1",
      rows: ["a-row-1", "a-row-2"],
    };
    const coldB: CachedRows = {
      label: "scope:b:ep1",
      rows: ["b-row-1"],
    };
    const unrelatedC: CachedRows = {
      label: "scope:c:ep1",
      rows: ["c-row-1"],
    };

    cache.set("scope:a", "ep1", hotA, 10);
    cache.set("scope:b", "ep1", coldB, 10);
    // Touch hot scope A so unrelated scope B is the least-recently-used entry.
    expect(cache.get("scope:a", "ep1")).toBe(hotA);

    cache.set("scope:c", "ep1", unrelatedC, 10);

    const preserved = cache.get("scope:a", "ep1");
    const stats: ScopedEpochCacheStats = cache.stats();

    expect(preserved).toBe(hotA);
    expect(stats.staleWithheld).toBe(0);
    expect(stats.misses).toBe(0);
    expect(stats.hits).toBeGreaterThanOrEqual(2);
    expect(stats.evictions).toBe(1);
    expect(stats.cachedScopes).toBe(2);
    expect(stats.totalRows).toBe(20);
    expect(cache.hasFresh("scope:a", "ep1")).toBe(true);
    expect(cache.hasFresh("scope:b", "ep1")).toBe(false);
    expect(cache.hasFresh("scope:c", "ep1")).toBe(true);
  });
});
