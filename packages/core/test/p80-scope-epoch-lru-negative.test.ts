/**
 * Independent negative/failure control for the scoped epoch LRU cache.
 *
 * Only the frozen public symbols from `../src/p80-scope-epoch-lru.ts` are
 * imported. The suite proves two failure-sensitive properties:
 *
 *  1. Immediate withholding: once a scope's epoch (or grant revision token)
 *     changes, `get` must return `undefined` and count the rejection in
 *     `stats().staleWithheld`; explicit scope invalidation must likewise
 *     withhold the cached value on the very next read.
 *  2. Bounded memory: crossing `maxScopes` or `maxTotalRows` must evict the
 *     least-recently-used scope, increment `stats().evictions`, and keep
 *     `stats().totalRows <= maxTotalRows`.
 */

import { describe, expect, test } from "bun:test";

import {
  P80_SCOPE_EPOCH_LRU_SCHEMA,
  createScopedEpochLruCache,
  type ScopedEpochCacheStats,
  type ScopedEpochLruCache,
} from "../src/p80-scope-epoch-lru.ts";

describe("p80 scope epoch LRU negative controls", () => {
  test("exports the frozen schema identifier", () => {
    expect(P80_SCOPE_EPOCH_LRU_SCHEMA).toBe("cortex/p80-scope-epoch-lru@1");
  });

  test("scope epoch bump immediately withholds the cached entry", () => {
    const cache: ScopedEpochLruCache<string> = createScopedEpochLruCache<string>({
      maxScopes: 4,
      maxTotalRows: 20,
    });

    cache.set("scope-a", "epoch-1", "rows-v1", 3);
    expect(cache.hasFresh("scope-a", "epoch-1")).toBe(true);
    expect(cache.get("scope-a", "epoch-1")).toBe("rows-v1");

    const freshReadStats: ScopedEpochCacheStats = cache.stats();
    expect(freshReadStats.hits).toBeGreaterThanOrEqual(1);
    expect(freshReadStats.staleWithheld).toBe(0);

    // The scope's epoch bumped to epoch-2; the cached epoch-1 rows must not
    // be served even once under the new epoch.
    expect(cache.get("scope-a", "epoch-2")).toBeUndefined();
    expect(cache.hasFresh("scope-a", "epoch-2")).toBe(false);

    const staleReadStats: ScopedEpochCacheStats = cache.stats();
    expect(staleReadStats.staleWithheld).toBeGreaterThanOrEqual(1);

    // Re-populating under the new epoch restores service for that epoch only.
    cache.set("scope-a", "epoch-2", "rows-v2", 3);
    expect(cache.hasFresh("scope-a", "epoch-2")).toBe(true);
    expect(cache.get("scope-a", "epoch-2")).toBe("rows-v2");
    expect(cache.get("scope-a", "epoch-3")).toBeUndefined();
    expect(cache.stats().staleWithheld).toBeGreaterThanOrEqual(2);
  });

  test("grant revision change immediately withholds only the affected scope", () => {
    const cache = createScopedEpochLruCache<{ id: string }>({
      maxScopes: 4,
      maxTotalRows: 50,
    });

    cache.set("scope-a", "grant:members@rev1", { id: "a-v1" }, 2);
    cache.set("scope-b", "grant:members@rev1", { id: "b-v1" }, 2);

    // Grant for scope-a moved to rev2; the rev1 entry must be withheld.
    expect(cache.get("scope-a", "grant:members@rev2")).toBeUndefined();
    expect(cache.hasFresh("scope-a", "grant:members@rev2")).toBe(false);
    expect(cache.stats().staleWithheld).toBeGreaterThanOrEqual(1);

    // An unrelated scope with an unchanged grant still serves its fresh row.
    expect(cache.hasFresh("scope-b", "grant:members@rev1")).toBe(true);
    expect(cache.get("scope-b", "grant:members@rev1")).toEqual({ id: "b-v1" });
  });

  test("invalidateScope withholds the cached entry on the next read", () => {
    const cache = createScopedEpochLruCache<string>({
      maxScopes: 4,
      maxTotalRows: 50,
    });

    cache.set("scope-granted", "grant-v1", "visible-rows", 4);
    expect(cache.get("scope-granted", "grant-v1")).toBe("visible-rows");
    expect(cache.hasFresh("scope-granted", "grant-v1")).toBe(true);

    const invalidated = cache.invalidateScope("scope-granted");
    expect(invalidated).toBe(true);
    expect(cache.hasFresh("scope-granted", "grant-v1")).toBe(false);
    expect(cache.get("scope-granted", "grant-v1")).toBeUndefined();
    expect(cache.stats().totalRows).toBe(0);
    expect(cache.invalidateScope("scope-granted")).toBe(false);
  });

  test("exceeding maxScopes evicts the least-recently-used scope", () => {
    const cache = createScopedEpochLruCache<string>({
      maxScopes: 2,
      maxTotalRows: 100,
    });

    cache.set("scope-a", "e1", "a", 1);
    cache.set("scope-b", "e1", "b", 1);

    // Touch scope-a so scope-b becomes the least-recently-used entry.
    expect(cache.get("scope-a", "e1")).toBe("a");

    cache.set("scope-c", "e1", "c", 1);

    const stats: ScopedEpochCacheStats = cache.stats();
    expect(stats.evictions).toBeGreaterThanOrEqual(1);
    expect(stats.cachedScopes).toBeLessThanOrEqual(2);
    expect(stats.totalRows).toBeLessThanOrEqual(100);

    expect(cache.get("scope-b", "e1")).toBeUndefined();
    expect(cache.hasFresh("scope-b", "e1")).toBe(false);
    expect(cache.get("scope-a", "e1")).toBe("a");
    expect(cache.get("scope-c", "e1")).toBe("c");
  });

  test("exceeding maxTotalRows evicts LRU scopes and keeps totalRows bounded", () => {
    const cache = createScopedEpochLruCache<string>({
      maxScopes: 10,
      maxTotalRows: 5,
    });

    cache.set("scope-a", "epoch-1", "a-rows", 2);
    cache.set("scope-b", "epoch-1", "b-rows", 2);
    // Refresh scope-a: scope-b is now LRU.
    expect(cache.get("scope-a", "epoch-1")).toBe("a-rows");
    expect(cache.stats().totalRows).toBe(4);

    // 4 + 2 = 6 > maxTotalRows(5): scope-b must be evicted to fit scope-c.
    cache.set("scope-c", "epoch-1", "c-rows", 2);

    const stats: ScopedEpochCacheStats = cache.stats();
    expect(stats.evictions).toBeGreaterThanOrEqual(1);
    expect(stats.totalRows).toBeLessThanOrEqual(5);
    expect(stats.cachedScopes).toBeLessThanOrEqual(10);

    expect(cache.get("scope-b", "epoch-1")).toBeUndefined();
    expect(cache.hasFresh("scope-b", "epoch-1")).toBe(false);
    expect(cache.get("scope-a", "epoch-1")).toBe("a-rows");
    expect(cache.get("scope-c", "epoch-1")).toBe("c-rows");
  });
});
