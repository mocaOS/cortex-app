import { describe, expect, test } from "bun:test";

import {
  P80_SCOPE_EPOCH_LRU_SCHEMA,
  createScopedEpochLruCache,
} from "../src/p80-scope-epoch-lru.ts";

describe("scoped epoch LRU cache", () => {
  test("schema constant is exported", () => {
    expect(P80_SCOPE_EPOCH_LRU_SCHEMA).toBe("cortex/p80-scope-epoch-lru@1");
  });

  test("returns fresh values and tracks hits and misses", () => {
    const cache = createScopedEpochLruCache<string>({ maxScopes: 4, maxTotalRows: 100 });
    expect(cache.get("scope-a", "e1")).toBeUndefined();
    expect(cache.stats()).toEqual({
      cachedScopes: 0,
      totalRows: 0,
      hits: 0,
      misses: 1,
      staleWithheld: 0,
      evictions: 0,
    });

    cache.set("scope-a", "e1", "alpha", 3);
    expect(cache.get("scope-a", "e1")).toBe("alpha");
    expect(cache.stats().hits).toBe(1);
    expect(cache.stats().cachedScopes).toBe(1);
    expect(cache.stats().totalRows).toBe(3);
  });

  test("withholds and immediately drops stale epoch entries", () => {
    const cache = createScopedEpochLruCache<string>({ maxScopes: 4, maxTotalRows: 100 });
    cache.set("scope-a", "e1", "alpha", 5);
    cache.set("scope-b", "e1", "beta", 7);

    expect(cache.get("scope-a", "e2")).toBeUndefined();
    expect(cache.get("scope-a", "e1")).toBeUndefined();
    expect(cache.stats().staleWithheld).toBe(1);
    expect(cache.stats().misses).toBe(2);
    expect(cache.stats().cachedScopes).toBe(1);
    expect(cache.stats().totalRows).toBe(7);
    // Unrelated scope remains fresh and intact.
    expect(cache.get("scope-b", "e1")).toBe("beta");
  });

  test("hasFresh is a pure check with no stats or eviction side effects", () => {
    const cache = createScopedEpochLruCache<string>({ maxScopes: 4, maxTotalRows: 100 });
    cache.set("scope-a", "e1", "alpha", 5);
    const before = cache.stats();

    expect(cache.hasFresh("scope-a", "e1")).toBe(true);
    expect(cache.hasFresh("scope-a", "e2")).toBe(false);
    expect(cache.hasFresh("scope-missing", "e1")).toBe(false);
    expect(cache.stats()).toEqual(before);

    // A stale hasFresh check does not delete the entry; get does.
    expect(cache.get("scope-a", "e2")).toBeUndefined();
    expect(cache.stats().staleWithheld).toBe(1);
  });

  test("LRU eviction respects maxScopes and protects recently touched scopes", () => {
    const cache = createScopedEpochLruCache<string>({ maxScopes: 2, maxTotalRows: 100 });
    cache.set("a", "e1", "A", 1);
    cache.set("b", "e1", "B", 1);

    // Touch "a" so "b" is the least recently used scope.
    expect(cache.get("a", "e1")).toBe("A");
    cache.set("c", "e1", "C", 1);

    expect(cache.hasFresh("b", "e1")).toBe(false);
    expect(cache.hasFresh("a", "e1")).toBe(true);
    expect(cache.hasFresh("c", "e1")).toBe(true);
    expect(cache.stats().evictions).toBe(1);
    expect(cache.stats().cachedScopes).toBe(2);
  });

  test("LRU eviction respects maxTotalRows exactly", () => {
    const cache = createScopedEpochLruCache<string>({ maxScopes: 10, maxTotalRows: 10 });
    cache.set("a", "e1", "A", 4);
    cache.set("b", "e1", "B", 4);
    cache.set("c", "e1", "C", 4);

    expect(cache.stats().totalRows).toBeLessThanOrEqual(10);
    expect(cache.stats().cachedScopes).toBe(2);
    expect(cache.hasFresh("a", "e1")).toBe(false);
    expect(cache.hasFresh("b", "e1")).toBe(true);
    expect(cache.hasFresh("c", "e1")).toBe(true);
    expect(cache.stats().evictions).toBe(1);
  });

  test("a single oversized entry is evicted rather than exceeding caps", () => {
    const cache = createScopedEpochLruCache<string>({ maxScopes: 2, maxTotalRows: 5 });
    cache.set("small", "e1", "S", 2);
    cache.set("huge", "e1", "H", 50);

    expect(cache.stats().totalRows).toBeLessThanOrEqual(5);
    expect(cache.hasFresh("huge", "e1")).toBe(false);
    // The oversized insert evicts the LRU entries including itself.
    expect(cache.stats().cachedScopes).toBe(0);
    expect(cache.stats().evictions).toBeGreaterThanOrEqual(2);
  });

  test("set replaces an existing scope and adjusts row accounting", () => {
    const cache = createScopedEpochLruCache<string>({ maxScopes: 4, maxTotalRows: 100 });
    cache.set("a", "e1", "A1", 10);
    cache.set("b", "e1", "B1", 20);
    cache.set("a", "e2", "A2", 4);

    expect(cache.stats().totalRows).toBe(24);
    expect(cache.stats().cachedScopes).toBe(2);
    expect(cache.get("a", "e2")).toBe("A2");
    expect(cache.get("b", "e1")).toBe("B1");
    expect(cache.get("a", "e1")).toBeUndefined();
    expect(cache.stats().totalRows).toBe(20);
    expect(cache.stats().cachedScopes).toBe(1);
  });

  test("invalidateScope removes only the named scope", () => {
    const cache = createScopedEpochLruCache<string>({ maxScopes: 4, maxTotalRows: 100 });
    cache.set("a", "e1", "A", 3);
    cache.set("b", "e1", "B", 4);

    expect(cache.invalidateScope("a")).toBe(true);
    expect(cache.invalidateScope("a")).toBe(false);
    expect(cache.get("a", "e1")).toBeUndefined();
    expect(cache.get("b", "e1")).toBe("B");
    expect(cache.stats().cachedScopes).toBe(1);
    expect(cache.stats().totalRows).toBe(4);
  });

  test("invalidation of one scope preserves hot unrelated scopes under cap pressure", () => {
    const cache = createScopedEpochLruCache<string>({ maxScopes: 2, maxTotalRows: 10 });
    cache.set("hot", "e1", "H", 3);
    cache.set("cold", "e1", "C", 3);
    expect(cache.get("hot", "e1")).toBe("H"); // hot is MRU
    expect(cache.invalidateScope("cold")).toBe(true);

    cache.set("new", "e1", "N", 3);
    expect(cache.hasFresh("hot", "e1")).toBe(true);
    expect(cache.hasFresh("new", "e1")).toBe(true);
    expect(cache.stats().evictions).toBe(0);
  });

  test("stats returns snapshot copies", () => {
    const cache = createScopedEpochLruCache<number>({ maxScopes: 1, maxTotalRows: 10 });
    cache.set("a", "e1", 1, 2);
    const snap = cache.stats();
    cache.set("b", "e1", 2, 2);
    expect(snap.cachedScopes).toBe(1);
    expect(cache.stats().cachedScopes).toBe(1);
    expect(cache.stats().evictions).toBe(1);
  });
});
