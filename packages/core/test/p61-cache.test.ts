/**
 * Wave 61 — correction-safe revision-keyed cache tests (spec 24 §8).
 *
 * Pins the cache contracts:
 *   - identical `(scopes, epochs, clocks, models, k, maxTokens, digests)`
 *     repeats hit cleanly;
 *   - a single write / correction / revocation / forget bumping one scope's
 *     epoch causes an immediate miss for that scope's reads and never
 *     invalidates an unrelated authorized scope's warm entry;
 *   - changed `asOfValid`, `asOfRecorded`, reduced/expanded authorized scope
 *     set, visibility watermark, embedder/reranker id, or any other key field
 *     causes an immediate miss (zero stale reuse, zero cross-scope leak);
 *   - entry/byte caps evict true LRU cleanly, explicit scope/all invalidation
 *     drops the right entries, and counters stay content-free;
 *   - contention interleaving writes and reads never returns pre-write entries;
 *   - cold/warm barrier resets cold arms, preserves same-arm warm entries,
 *     isolates arms, supports async bodies and rejects overlapping barriers.
 */

import { describe, expect, test } from "bun:test";

import {
  buildRevisionSafeCacheKey,
  DEFAULT_REVISION_CACHE_MAX_BYTES,
  DEFAULT_REVISION_CACHE_MAX_ENTRIES,
  RevisionSafeLruCache,
  withColdCacheBarrier,
  type RevisionSafeCacheKeyInput,
  type RevisionSafeCacheStats,
} from "../src/p61-revision-cache.ts";
import { CortexEngine, generateKeypair } from "../src/index.ts";

const SCOPE_A = "scope:alpha";
const SCOPE_B = "scope:beta";
const SCOPE_C = "scope:gamma";

interface RecallResponse {
  version: number;
  items: readonly string[];
}

function baseInput(
  overrides: Partial<RevisionSafeCacheKeyInput> = {},
): RevisionSafeCacheKeyInput {
  return {
    authorizedScopeIds: [SCOPE_A],
    scopeEpochs: { [SCOPE_A]: 1 },
    visibilityWatermark: "data=1|schema=1:evidence=0,beliefs=0",
    embedderId: "embedder:hash-384",
    rerankerId: "reranker:cpu",
    asOfValid: 1_700_000_000_000,
    asOfRecorded: 1_700_000_000_500,
    minStanding: "corroborated",
    k: 5,
    maxTokens: 1024,
    optionsDigest: "opts:v1",
    queryDigest: "sha256:query-1",
    ...overrides,
  };
}

function keyFor(overrides: Partial<RevisionSafeCacheKeyInput> = {}): string {
  return buildRevisionSafeCacheKey(baseInput(overrides));
}

function response(version: number, label: string): RecallResponse {
  return { version, items: [label] };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((resolveFn) => {
    resolve = resolveFn;
  });
  return { promise, resolve };
}

describe("buildRevisionSafeCacheKey", () => {
  test("is deterministic, canonical over scope order and epoch source shape", () => {
    const key = keyFor();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(keyFor()).toBe(key);

    const ordered = keyFor({
      authorizedScopeIds: [SCOPE_A, SCOPE_B],
      scopeEpochs: { [SCOPE_A]: 4, [SCOPE_B]: 9 },
    });
    const reordered = keyFor({
      authorizedScopeIds: [SCOPE_B, SCOPE_A, SCOPE_A],
      scopeEpochs: { [SCOPE_B]: 9, [SCOPE_A]: 4 },
    });
    expect(reordered).toBe(ordered);

    const fromMap = keyFor({
      authorizedScopeIds: [SCOPE_B, SCOPE_A],
      scopeEpochs: new Map([
        [SCOPE_A, 4],
        [SCOPE_B, 9],
      ]),
    });
    expect(fromMap).toBe(ordered);
  });

  test("normalizes unset clocks/reranker to null but distinguishes set values", () => {
    expect(
      keyFor({ asOfValid: undefined, asOfRecorded: undefined, rerankerId: undefined }),
    ).toBe(keyFor({ asOfValid: null, asOfRecorded: null, rerankerId: null }));
    expect(keyFor({ asOfValid: 0 })).not.toBe(keyFor({ asOfValid: null }));
    expect(keyFor({ asOfRecorded: 0 })).not.toBe(keyFor({ asOfRecorded: null }));
    expect(keyFor({ rerankerId: "" })).not.toBe(keyFor({ rerankerId: null }));
  });

  test("any single field change produces a different key", () => {
    const base = keyFor();
    const mutations: Array<[string, Partial<RevisionSafeCacheKeyInput>]> = [
      ["authorized scopes", { authorizedScopeIds: [SCOPE_A, SCOPE_B] }],
      ["scope epoch", { scopeEpochs: { [SCOPE_A]: 2 } }],
      ["visibility watermark", { visibilityWatermark: "data=2|schema=1:evidence=1,beliefs=0" }],
      ["embedder id", { embedderId: "embedder:other-1024" }],
      ["reranker id", { rerankerId: "reranker:onnx" }],
      ["reranker removed", { rerankerId: null }],
      ["asOfValid", { asOfValid: 1_700_000_000_001 }],
      ["asOfValid unset", { asOfValid: null }],
      ["asOfRecorded", { asOfRecorded: 1_700_000_000_501 }],
      ["asOfRecorded unset", { asOfRecorded: null }],
      ["minStanding", { minStanding: "accepted" }],
      ["minStanding unset", { minStanding: null }],
      ["k", { k: 10 }],
      ["maxTokens", { maxTokens: 2048 }],
      ["optionsDigest", { optionsDigest: "opts:v2" }],
      ["queryDigest", { queryDigest: "sha256:query-2" }],
    ];
    for (const [label, override] of mutations) {
      const mutated = keyFor(override);
      expect(mutated, label).not.toBe(base);
      expect(mutated, label).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test("only authorized scopes participate in per-scope epochs", () => {
    const aOnly = keyFor({
      authorizedScopeIds: [SCOPE_A],
      scopeEpochs: { [SCOPE_A]: 1, [SCOPE_B]: 1 },
    });
    const aOnlyAfterBWrite = keyFor({
      authorizedScopeIds: [SCOPE_A],
      scopeEpochs: { [SCOPE_A]: 1, [SCOPE_B]: 999 },
    });
    // A write to an unauthorized scope must not invalidate scope A's warm key.
    expect(aOnlyAfterBWrite).toBe(aOnly);

    const both = keyFor({
      authorizedScopeIds: [SCOPE_A, SCOPE_B],
      scopeEpochs: { [SCOPE_A]: 1, [SCOPE_B]: 1 },
    });
    const bothAfterBWrite = keyFor({
      authorizedScopeIds: [SCOPE_A, SCOPE_B],
      scopeEpochs: { [SCOPE_A]: 1, [SCOPE_B]: 2 },
    });
    // When B is authorized, B's epoch is part of the key.
    expect(bothAfterBWrite).not.toBe(both);
  });

  test("missing per-scope epoch differs from an explicit epoch", () => {
    const missing = keyFor({ scopeEpochs: {} });
    const zero = keyFor({ scopeEpochs: { [SCOPE_A]: 0 } });
    expect(missing).not.toBe(zero);
  });

  test("rejects malformed key inputs loudly", () => {
    expect(() =>
      buildRevisionSafeCacheKey({ ...baseInput(), k: Number.NaN }),
    ).toThrow(TypeError);
    expect(() =>
      buildRevisionSafeCacheKey({ ...baseInput(), maxTokens: Number.POSITIVE_INFINITY }),
    ).toThrow(TypeError);
    expect(() =>
      buildRevisionSafeCacheKey({ ...baseInput(), asOfValid: Number.NaN }),
    ).toThrow(TypeError);
    expect(() =>
      buildRevisionSafeCacheKey({ ...baseInput(), embedderId: 7 as unknown as string }),
    ).toThrow(TypeError);
    expect(() =>
      buildRevisionSafeCacheKey({
        ...baseInput(),
        authorizedScopeIds: [SCOPE_A, 12 as unknown as string],
      }),
    ).toThrow(TypeError);
    expect(() =>
      buildRevisionSafeCacheKey({
        ...baseInput(),
        scopeEpochs: { [SCOPE_A]: Number.POSITIVE_INFINITY },
      }),
    ).toThrow(TypeError);
  });
});

describe("RevisionSafeLruCache warm hits and misses", () => {
  test("warm repeat on identical scope/epoch/clock/model tuple hits cleanly", () => {
    const cache = new RevisionSafeLruCache<RecallResponse>({ maxEntries: 8 });
    const key = keyFor();
    const cached = response(1, "warm");

    expect(cache.get(key)).toBeUndefined();
    cache.set(key, cached, { scopeIds: [SCOPE_A], bytes: 128 });

    expect(keyFor()).toBe(key);
    expect(cache.get(key)).toBe(cached);
    expect(cache.get(keyFor())).toBe(cached);
    expect(cache.size).toBe(1);

    const stats = cache.stats();
    expect(stats.hits).toBe(2);
    expect(stats.misses).toBe(1);
    expect(stats.sets).toBe(1);
    expect(stats.bytes).toBe(128);

    // Unknown key misses without touching the retained entry.
    expect(cache.get(keyFor({ queryDigest: "sha256:other" }))).toBeUndefined();
    expect(cache.stats().misses).toBe(2);
    expect(cache.get(key)).toBe(cached);
  });

  test("single write, correction, revocation and forget bumping one scope epoch miss immediately", () => {
    const cache = new RevisionSafeLruCache<RecallResponse>({ maxEntries: 32 });
    let epochA = 1;
    const epochB = 1;
    const keyA = (epoch: number): string =>
      keyFor({
        authorizedScopeIds: [SCOPE_A],
        scopeEpochs: { [SCOPE_A]: epoch },
      });
    const keyB = keyFor({
      authorizedScopeIds: [SCOPE_B],
      scopeEpochs: { [SCOPE_B]: epochB },
    });

    const initialA = keyA(epochA);
    cache.set(initialA, response(1, "before-events"), { scopeIds: [SCOPE_A] });
    cache.set(keyB, response(1, "scope-b"), { scopeIds: [SCOPE_B] });
    expect(cache.get(initialA)).toEqual(response(1, "before-events"));

    const events: Array<{ label: string; apply: () => void }> = [
      { label: "write", apply: () => { epochA += 1; } },
      { label: "correction", apply: () => { epochA += 1; } },
      { label: "revocation", apply: () => { epochA += 1; } },
      { label: "forget", apply: () => { epochA += 1; } },
    ];

    let expectedVersion = 1;
    let previousKey = initialA;
    for (const event of events) {
      event.apply();
      expectedVersion += 1;
      const freshKey = keyA(epochA);
      expect(freshKey, event.label).not.toBe(previousKey);

      // Zero stale reuse: the new epoch's key must miss before being filled.
      expect(cache.get(freshKey), event.label).toBeUndefined();
      const fresh = response(expectedVersion, `after-${event.label}`);
      cache.set(freshKey, fresh, { scopeIds: [SCOPE_A] });
      expect(cache.get(freshKey), event.label).toBe(fresh);

      // The old epoch key is unreachable for the current epoch.
      expect(cache.get(keyA(epochA)), event.label).toBe(fresh);
      previousKey = freshKey;
    }

    // Writing scope A never invalidated scope B's warm entry.
    expect(cache.get(keyB)).toEqual(response(1, "scope-b"));
    expect(cache.stats().misses).toBe(events.length);
  });
});

describe("RevisionSafeLruCache cross-clock and cross-scope isolation", () => {
  test("changing asOfValid or asOfRecorded misses immediately", () => {
    const cache = new RevisionSafeLruCache<RecallResponse>({ maxEntries: 16 });
    const baseKey = keyFor({ asOfValid: 100, asOfRecorded: 200 });
    const baseValue = response(1, "clock-base");
    cache.set(baseKey, baseValue, { scopeIds: [SCOPE_A] });
    expect(cache.get(baseKey)).toBe(baseValue);

    const validChanged = keyFor({ asOfValid: 101, asOfRecorded: 200 });
    const recordedChanged = keyFor({ asOfValid: 100, asOfRecorded: 201 });
    const bothChanged = keyFor({ asOfValid: 101, asOfRecorded: 201 });
    expect(new Set([baseKey, validChanged, recordedChanged, bothChanged]).size).toBe(4);

    expect(cache.get(validChanged)).toBeUndefined();
    expect(cache.get(recordedChanged)).toBeUndefined();
    expect(cache.get(bothChanged)).toBeUndefined();

    cache.set(validChanged, response(2, "valid-changed"), { scopeIds: [SCOPE_A] });
    cache.set(recordedChanged, response(3, "recorded-changed"), { scopeIds: [SCOPE_A] });
    expect(cache.get(validChanged)).toEqual(response(2, "valid-changed"));
    expect(cache.get(recordedChanged)).toEqual(response(3, "recorded-changed"));
    expect(cache.get(baseKey)).toBe(baseValue);
    // Neither clock subsumes the other.
    expect(cache.get(bothChanged)).toBeUndefined();
  });

  test("reduced or expanded authorized scope set misses with zero cross-scope leak", () => {
    const cache = new RevisionSafeLruCache<RecallResponse>({ maxEntries: 16 });
    const epochs = { [SCOPE_A]: 3, [SCOPE_B]: 7, [SCOPE_C]: 11 };
    const keyA = keyFor({ authorizedScopeIds: [SCOPE_A], scopeEpochs: epochs });
    const keyB = keyFor({ authorizedScopeIds: [SCOPE_B], scopeEpochs: epochs });
    const keyAB = keyFor({ authorizedScopeIds: [SCOPE_A, SCOPE_B], scopeEpochs: epochs });
    const keyABC = keyFor({
      authorizedScopeIds: [SCOPE_A, SCOPE_B, SCOPE_C],
      scopeEpochs: epochs,
    });
    expect(new Set([keyA, keyB, keyAB, keyABC]).size).toBe(4);

    const valueAB = response(1, "only-a-and-b");
    cache.set(keyAB, valueAB, { scopeIds: [SCOPE_A, SCOPE_B] });

    // Reducing the permission set to A (or B) must not reuse the AB answer.
    expect(cache.get(keyA)).toBeUndefined();
    expect(cache.get(keyB)).toBeUndefined();
    // Expanding the permission set to C must not reuse the narrowed answer.
    expect(cache.get(keyABC)).toBeUndefined();
    // The authorized AB answer itself still warms.
    expect(cache.get(keyAB)).toBe(valueAB);

    cache.set(keyA, response(2, "only-a"), { scopeIds: [SCOPE_A] });
    cache.set(keyB, response(3, "only-b"), { scopeIds: [SCOPE_B] });
    expect(cache.get(keyA)).toEqual(response(2, "only-a"));
    expect(cache.get(keyB)).toEqual(response(3, "only-b"));
    expect(cache.get(keyAB)).toBe(valueAB);

    // A permission revocation that removes B and bumps A's epoch is a miss too.
    const revokedAndCorrected = keyFor({
      authorizedScopeIds: [SCOPE_A],
      scopeEpochs: { ...epochs, [SCOPE_A]: 4 },
    });
    expect(cache.get(revokedAndCorrected)).toBeUndefined();
  });

  test("changing visibility watermark or model ids misses immediately", () => {
    const cache = new RevisionSafeLruCache<RecallResponse>({ maxEntries: 16 });
    const original = keyFor();
    const valueOriginal = response(1, "embed-v1-rerank-v1");
    cache.set(original, valueOriginal, { scopeIds: [SCOPE_A] });
    expect(cache.get(original)).toBe(valueOriginal);

    const otherEmbedder = keyFor({ embedderId: "embedder:e5-small" });
    const otherReranker = keyFor({ rerankerId: "reranker:onnx" });
    const noReranker = keyFor({ rerankerId: null });
    const otherWatermark = keyFor({ visibilityWatermark: "data=9|schema=1:evidence=4" });
    expect(
      new Set([original, otherEmbedder, otherReranker, noReranker, otherWatermark]).size,
    ).toBe(5);

    expect(cache.get(otherEmbedder)).toBeUndefined();
    expect(cache.get(otherReranker)).toBeUndefined();
    expect(cache.get(noReranker)).toBeUndefined();
    expect(cache.get(otherWatermark)).toBeUndefined();

    cache.set(otherEmbedder, response(2, "embed-v2"), { scopeIds: [SCOPE_A] });
    cache.set(otherReranker, response(3, "rerank-v2"), { scopeIds: [SCOPE_A] });
    cache.set(noReranker, response(4, "no-rerank"), { scopeIds: [SCOPE_A] });
    cache.set(otherWatermark, response(5, "new-watermark"), { scopeIds: [SCOPE_A] });
    expect(cache.get(otherEmbedder)).toEqual(response(2, "embed-v2"));
    expect(cache.get(otherReranker)).toEqual(response(3, "rerank-v2"));
    expect(cache.get(noReranker)).toEqual(response(4, "no-rerank"));
    expect(cache.get(otherWatermark)).toEqual(response(5, "new-watermark"));
    expect(cache.get(original)).toBe(valueOriginal);
  });
});

describe("RevisionSafeLruCache bounds and invalidation", () => {
  test("entry cap evicts true LRU and updates byte accounting", () => {
    const cache = new RevisionSafeLruCache<string>({ maxEntries: 2, maxBytes: 10_000 });
    cache.set("a", "A", { scopeIds: [SCOPE_A], bytes: 10 });
    cache.set("b", "B", { scopeIds: [SCOPE_A], bytes: 10 });
    // Refresh "a": "b" is now the least-recently-used entry.
    expect(cache.get("a")).toBe("A");
    cache.set("c", "C", { scopeIds: [SCOPE_A], bytes: 10 });

    expect(cache.size).toBe(2);
    expect(cache.byteSize).toBe(20);
    expect(cache.get("a")).toBe("A");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")).toBe("C");

    const stats = cache.stats();
    expect(stats.evictions).toBe(1);
    expect(stats.entries).toBe(2);
    expect(stats.bytes).toBe(20);
    expect(cache.maxEntries).toBe(2);
  });

  test("byte cap evicts LRU, rejects oversized entries without flushing the cache", () => {
    const cache = new RevisionSafeLruCache<string>({ maxEntries: 16, maxBytes: 100 });
    cache.set("a", "A", { scopeIds: [SCOPE_A], bytes: 40 });
    cache.set("b", "B", { scopeIds: [SCOPE_A], bytes: 40 });
    // Refresh "a" so "b" becomes LRU.
    expect(cache.get("a")).toBe("A");
    cache.set("c", "C", { scopeIds: [SCOPE_A], bytes: 40 });

    expect(cache.byteSize).toBe(80);
    expect(cache.has("a")).toBe(true);
    expect(cache.has("b")).toBe(false);
    expect(cache.has("c")).toBe(true);
    expect(cache.stats().evictions).toBe(1);

    // An entry larger than maxBytes can never fit: it is refused without
    // evicting the two healthy entries.
    cache.set("huge", "H", { scopeIds: [SCOPE_A], bytes: 500 });
    expect(cache.has("huge")).toBe(false);
    expect(cache.get("a")).toBe("A");
    expect(cache.get("c")).toBe("C");
    expect(cache.size).toBe(2);
    expect(cache.byteSize).toBe(80);
    expect(cache.stats().evictions).toBe(1);
    expect(cache.stats().rejects).toBe(1);

    // maxEntries: 0 disables retention without evicting other caches.
    const disabled = new RevisionSafeLruCache<string>({ maxEntries: 0 });
    disabled.set("k", "v", { scopeIds: [SCOPE_A], bytes: 1 });
    expect(disabled.size).toBe(0);
    expect(disabled.get("k")).toBeUndefined();
    expect(disabled.stats().rejects).toBe(1);
  });

  test("default byte estimator enforces maxBytes deterministically", () => {
    const cache = new RevisionSafeLruCache<string>({ maxEntries: 10, maxBytes: 40 });
    // Each entry accounts key + value + scope id = 5 + 10 + 11 = 26 bytes;
    // two entries (52) overflow the 40-byte cap, so the older one is evicted.
    cache.set("key-a", "0123456789", { scopeIds: [SCOPE_A] });
    expect(cache.byteSize).toBeGreaterThan(0);
    expect(cache.byteSize).toBeLessThanOrEqual(40);
    cache.set("key-b", "0123456789", { scopeIds: [SCOPE_A] });
    expect(cache.has("key-a")).toBe(false);
    expect(cache.has("key-b")).toBe(true);
    expect(cache.byteSize).toBeGreaterThan(0);
    expect(cache.byteSize).toBeLessThanOrEqual(40);
    expect(cache.stats().evictions).toBe(1);
  });

  test("replacement updates bytes and scope ownership; scope invalidation drops multi-scope entries", () => {
    const cache = new RevisionSafeLruCache<string>({ maxEntries: 16, maxBytes: 10_000 });
    cache.set("e1", "v1", { scopeIds: [SCOPE_A], bytes: 25 });
    cache.set("e2", "v2", { scopeIds: [SCOPE_B], bytes: 25 });
    cache.set("e3", "v3", { scopeIds: [SCOPE_A, SCOPE_B], bytes: 25 });
    cache.set("e4", "v4", { scopeIds: [SCOPE_C], bytes: 25 });
    cache.set("e5", "v5", { scopeIds: [SCOPE_A], bytes: 25 });
    cache.set("e5", "v5-replaced", { scopeIds: [SCOPE_B], bytes: 50 });

    expect(cache.byteSize).toBe(25 * 4 + 50);
    expect(cache.get("e5")).toBe("v5-replaced");
    expect(cache.stats().replacements).toBe(1);

    // SCOPE_A owns e1 and e3 (e5 was replaced and moved to SCOPE_B).
    expect(cache.invalidateScope(SCOPE_A)).toBe(2);
    expect(cache.has("e1")).toBe(false);
    expect(cache.has("e3")).toBe(false);
    expect(cache.has("e2")).toBe(true);
    expect(cache.has("e4")).toBe(true);
    expect(cache.has("e5")).toBe(true);
    expect(cache.byteSize).toBe(25 + 25 + 50);

    // Repeating the invalidation is an idempotent no-op.
    expect(cache.invalidateScope(SCOPE_A)).toBe(0);
    expect(cache.invalidateScope("scope:never-seen")).toBe(0);

    // SCOPE_B still owns e2 and e5 (e3 is already gone).
    expect(cache.invalidateScope(SCOPE_B)).toBe(2);
    expect(cache.has("e2")).toBe(false);
    expect(cache.has("e5")).toBe(false);
    expect(cache.has("e4")).toBe(true);
    expect(cache.byteSize).toBe(25);

    // Explicit delete and invalidateAll update accounting and counters.
    expect(cache.delete("missing")).toBe(false);
    expect(cache.delete("e4")).toBe(true);
    expect(cache.size).toBe(0);
    expect(cache.byteSize).toBe(0);
    cache.set("f1", "v", { scopeIds: [SCOPE_C], bytes: 12 });
    cache.set("f2", "v", { scopeIds: [SCOPE_C], bytes: 18 });
    expect(cache.invalidateAll()).toBe(2);
    expect(cache.size).toBe(0);
    expect(cache.byteSize).toBe(0);
    expect(cache.invalidateAll()).toBe(0);

    const stats = cache.stats();
    expect(stats.scopeInvalidations).toBe(4);
    expect(stats.fullInvalidations).toBe(2);
    expect(stats.invalidations).toBe(6);
    expect(stats.deletes).toBe(1);
    expect(stats.entries).toBe(0);
    expect(stats.bytes).toBe(0);
    expect(Object.values(stats).every((value) => typeof value === "number")).toBe(true);
    expect(Object.keys(stats).sort()).toEqual(
      [
        "bytes",
        "deletes",
        "entries",
        "evictions",
        "fullInvalidations",
        "hits",
        "invalidations",
        "misses",
        "rejects",
        "replacements",
        "scopeInvalidations",
        "sets",
      ] satisfies Array<keyof RevisionSafeCacheStats>,
    );
  });

  test("constructor validates caps and defaults stay bounded", () => {
    expect(DEFAULT_REVISION_CACHE_MAX_ENTRIES).toBeGreaterThan(0);
    expect(DEFAULT_REVISION_CACHE_MAX_BYTES).toBeGreaterThan(0);
    const defaults = new RevisionSafeLruCache<number>();
    expect(defaults.maxEntries).toBe(DEFAULT_REVISION_CACHE_MAX_ENTRIES);
    expect(defaults.maxBytes).toBe(DEFAULT_REVISION_CACHE_MAX_BYTES);

    expect(() => new RevisionSafeLruCache({ maxEntries: -1 })).toThrow(TypeError);
    expect(() => new RevisionSafeLruCache({ maxEntries: 1.5 })).toThrow(TypeError);
    expect(() => new RevisionSafeLruCache({ maxBytes: -1 })).toThrow(TypeError);
    expect(() => new RevisionSafeLruCache({ maxBytes: Number.NaN })).toThrow(TypeError);
    expect(() => new RevisionSafeLruCache({ measureBytes: "nope" as unknown as () => number })).toThrow(TypeError);
  });
});

describe("contention: interleaved writes and reads", () => {
  test("late stale stores and concurrent epoch bumps never return pre-write entries", async () => {
    const cache = new RevisionSafeLruCache<RecallResponse>({
      maxEntries: 64,
      maxBytes: 1_000_000,
    });
    const scopeId = SCOPE_A;
    let epoch = 1;
    let snapshot: RecallResponse = response(1, "pre-write");

    const keyForEpoch = (value: number): string =>
      keyFor({
        authorizedScopeIds: [scopeId],
        scopeEpochs: { [scopeId]: value },
        visibilityWatermark: `wm:${value}`,
        queryDigest: "sha256:contended-query",
      });

    // Warm the pre-write revision.
    const key1 = keyForEpoch(epoch);
    cache.set(key1, snapshot, { scopeIds: [scopeId] });
    expect(cache.get(key1)).toBe(snapshot);

    // A reader computes the key and captures the pre-write snapshot, then
    // yields before storing. A write commits while the reader is in flight.
    const readerCaptured = deferred();
    const writerCommitted = deferred();
    const pendingReader = (async (): Promise<string> => {
      const staleKey = keyForEpoch(epoch);
      const staleValue = snapshot;
      readerCaptured.resolve();
      await writerCommitted.promise;
      // Late set after invalidation may only repopulate the stale old-epoch key.
      cache.set(staleKey, staleValue, { scopeIds: [scopeId] });
      return staleKey;
    })();
    await readerCaptured.promise;

    // Write/correction commits atomically: epoch bump, fresh snapshot, scope
    // invalidation. The pre-write entry is gone at the moment of commit.
    epoch += 1;
    snapshot = response(2, "post-write");
    expect(cache.invalidateScope(scopeId)).toBe(1);
    expect(cache.get(key1)).toBeUndefined();

    writerCommitted.resolve();
    const staleKey = await pendingReader;
    expect(staleKey).toBe(key1);
    // The resurrected stale entry lives under the old key only.
    expect(cache.get(key1)).toEqual(response(1, "pre-write"));
    const key2 = keyForEpoch(epoch);
    expect(key2).not.toBe(key1);
    expect(cache.get(key2)).toBeUndefined();
    cache.set(key2, snapshot, { scopeIds: [scopeId] });
    expect(cache.get(key2)).toEqual(response(2, "post-write"));

    // Concurrent writers and readers. Every read uses the epoch captured at
    // read start, retries if an awaited load drifted across a write, and must
    // observe the exact snapshot version for the epoch it returns.
    const observed: Array<{ startedAt: number; returned: number }> = [];

    const writeTask = (async (): Promise<void> => {
      for (let step = 0; step < 12; step += 1) {
        await Promise.resolve();
        epoch += 1;
        snapshot = response(epoch, `post-write-${epoch}`);
        cache.invalidateScope(scopeId);
        await Promise.resolve();
      }
    })();

    const readUnderContention = async (): Promise<void> => {
      for (let attempt = 0; attempt < 64; attempt += 1) {
        await Promise.resolve();
        const startedAt = epoch;
        const key = keyForEpoch(startedAt);
        const cached = cache.get(key);
        if (cached !== undefined) {
          expect(cached.version).toBe(startedAt);
          observed.push({ startedAt, returned: cached.version });
          return;
        }
        const loaded = snapshot;
        expect(loaded.version).toBe(startedAt);
        await Promise.resolve();
        // The stale-or-fresh entry may be stored after a write commits; the
        // epoch-keyed separation keeps it unreachable under the new key.
        cache.set(key, loaded, { scopeIds: [scopeId] });
        if (startedAt === epoch) {
          observed.push({ startedAt, returned: loaded.version });
          return;
        }
        // Epoch moved while loading: stale entry sits under the old key; retry.
      }
      throw new Error("contention reader did not converge");
    };

    const readTasks = Array.from({ length: 16 }, () => readUnderContention());
    await Promise.all([writeTask, ...readTasks]);

    expect(observed.length).toBe(16);
    for (const read of observed) {
      expect(read.returned).toBe(read.startedAt);
      expect(read.returned).toBeGreaterThanOrEqual(2);
      expect(read.returned).toBeLessThanOrEqual(epoch);
    }

    // A fresh read after all writes returns the latest committed version.
    const finalKey = keyForEpoch(epoch);
    const finalHit = cache.get(finalKey);
    const finalValue = finalHit ?? snapshot;
    if (finalHit === undefined) cache.set(finalKey, finalValue, { scopeIds: [scopeId] });
    expect(finalValue.version).toBe(epoch);
    expect(finalValue.items).toEqual([`post-write-${epoch}`]);
    expect(cache.stats().invalidations).toBeGreaterThan(0);
  });
});

describe("withColdCacheBarrier", () => {
  test("cold can never serve another arm's warm entries; warm hits only the same arm", () => {
    const cache = new RevisionSafeLruCache<RecallResponse>({ maxEntries: 8 });
    const key = keyFor();
    cache.set(key, response(1, "stale-pre-barrier"), { scopeIds: [SCOPE_A] });

    // Cold arm A starts empty and warms its own entry.
    const coldResult = withColdCacheBarrier(
      cache,
      "cold",
      () => {
        expect(cache.size).toBe(0);
        expect(cache.get(key)).toBeUndefined();
        cache.set(key, response(2, "arm-a"), { scopeIds: [SCOPE_A] });
        return cache.get(key);
      },
      { arm: "arm-a" },
    );
    expect(coldResult).toEqual(response(2, "arm-a"));
    expect(cache.stats().fullInvalidations).toBe(1);

    // Warm arm A reuses its own entry with no reset.
    const warmResult = withColdCacheBarrier(
      { caches: [cache], arm: "arm-a", phase: "warm" },
      () => cache.get(key),
    );
    expect(warmResult).toEqual(response(2, "arm-a"));
    expect(cache.stats().fullInvalidations).toBe(1);

    // Arm B labeled "warm" still clears arm A's cache: arm switching is a hard
    // barrier, so a mislabeled phase cannot leak entries across arms.
    const armBResult = withColdCacheBarrier(
      { caches: [cache], arm: "arm-b", phase: "warm" },
      () => {
        expect(cache.size).toBe(0);
        expect(cache.get(key)).toBeUndefined();
        cache.set(key, response(3, "arm-b"), { scopeIds: [SCOPE_A] });
        return cache.get(key);
      },
    );
    expect(armBResult).toEqual(response(3, "arm-b"));
    expect(cache.stats().fullInvalidations).toBe(2);

    // Switching back to arm A also starts clean rather than resurrecting A's
    // earlier entry.
    const armARepeat = withColdCacheBarrier(
      { caches: [cache], arm: "arm-a", phase: "warm" },
      () => {
        expect(cache.get(key)).toBeUndefined();
        return "arm-a-fresh";
      },
    );
    expect(armARepeat).toBe("arm-a-fresh");
  });

  test("unlabelled cold/warm phases keep their own entries and reset on cold or label switch", () => {
    const cache = new RevisionSafeLruCache<string>({ maxEntries: 8 });
    cache.set("k", "prewarm", { scopeIds: [SCOPE_A] });

    const cold = withColdCacheBarrier(cache, "cold", () => {
      expect(cache.size).toBe(0);
      cache.set("k", "unlabelled", { scopeIds: [SCOPE_A] });
      return cache.get("k");
    });
    expect(cold).toBe("unlabelled");

    const warm = withColdCacheBarrier(cache, "warm", () => cache.get("k"));
    expect(warm).toBe("unlabelled");

    // Entering a labeled arm clears the unlabelled arm's entries.
    const labeled = withColdCacheBarrier(
      { caches: cache, arm: "arm-labeled", phase: "warm" },
      () => {
        expect(cache.size).toBe(0);
        cache.set("k", "labeled", { scopeIds: [SCOPE_A] });
        return cache.get("k");
      },
    );
    expect(labeled).toBe("labeled");

    // Returning to an unlabelled warm run clears the labeled arm's entries.
    const unlabelledAgain = withColdCacheBarrier(cache, "warm", () => {
      expect(cache.size).toBe(0);
      return "unlabelled-fresh";
    });
    expect(unlabelledAgain).toBe("unlabelled-fresh");
  });

  test("isolates multiple caches together and supports async bodies", async () => {
    const first = new RevisionSafeLruCache<string>({ maxEntries: 4 });
    const second = new RevisionSafeLruCache<string>({ maxEntries: 4 });
    first.set("k", "first-old", { scopeIds: [SCOPE_A] });
    second.set("k", "second-old", { scopeIds: [SCOPE_A] });

    const result = await withColdCacheBarrier(
      { caches: [first, second], arm: "async-arm", phase: "cold" },
      async () => {
        expect(first.size).toBe(0);
        expect(second.size).toBe(0);
        first.set("k", "first-new", { scopeIds: [SCOPE_A] });
        await Promise.resolve();
        second.set("k", "second-new", { scopeIds: [SCOPE_A] });
        return [first.get("k"), second.get("k")];
      },
    );
    expect(result).toEqual(["first-new", "second-new"]);

    const warm = withColdCacheBarrier(
      { caches: [first, second], arm: "async-arm", phase: "warm" },
      () => [first.get("k"), second.get("k")],
    );
    expect(warm).toEqual(["first-new", "second-new"]);
  });

  test("rejects overlapping barriers on the same cache and releases after resolve/reject", async () => {
    const cache = new RevisionSafeLruCache<string>({ maxEntries: 4 });
    const gate = deferred();

    const first = withColdCacheBarrier(
      cache,
      "cold",
      async () => {
        await gate.promise;
        cache.set("k", "first", { scopeIds: [SCOPE_A] });
        return cache.get("k");
      },
      { arm: "arm-1" },
    );

    expect(() =>
      withColdCacheBarrier(cache, "cold", () => "overlap", { arm: "arm-2" }),
    ).toThrow(/overlapping cold\/warm barriers/);

    gate.resolve();
    await expect(first).resolves.toBe("first");

    // The barrier released when the promise resolved: next call works.
    const afterResolve = withColdCacheBarrier(
      { caches: [cache], arm: "arm-1", phase: "warm" },
      () => cache.get("k"),
    );
    expect(afterResolve).toBe("first");

    // Rejection also releases the active state.
    await expect(
      withColdCacheBarrier(
        cache,
        "warm",
        async () => {
          await Promise.resolve();
          throw new Error("arm failed");
        },
        { arm: "arm-1" },
      ),
    ).rejects.toThrow("arm failed");

    const afterReject = withColdCacheBarrier(
      { caches: [cache], arm: "arm-1", phase: "warm" },
      () => "recovered",
    );
    expect(afterReject).toBe("recovered");
  });

  test("validates barrier inputs", () => {
    const cache = new RevisionSafeLruCache<string>({ maxEntries: 4 });
    expect(() => withColdCacheBarrier({ caches: [], phase: "cold" }, () => 1)).toThrow(
      TypeError,
    );
    expect(() =>
      withColdCacheBarrier(
        { caches: [{} as unknown as { invalidateAll(): number }], phase: "cold" },
        () => 1,
      ),
    ).toThrow(TypeError);
    expect(() =>
      withColdCacheBarrier(
        { caches: [cache], phase: "lukewarm" as unknown as "cold" },
        () => 1,
      ),
    ).toThrow(TypeError);
    expect(() =>
      withColdCacheBarrier(cache, "cold", () => 1, { arm: 7 as unknown as string }),
    ).toThrow(TypeError);
  });
});

describe("recall cache — unhashable options disable caching", () => {
  test("function-bearing resolution options never collide across subjects", async () => {
    const engine = new CortexEngine({ now: () => 1_800_000_000_000 });
    try {
      const human = generateKeypair("human:p61-cache-hooks", "human");
      engine.registerPrincipal(human);
      engine.createScope(
        { id: "scope:p61-cache-hooks", name: "p61 cache hooks", kind: "team" },
        human,
      );
      const query = "retention policy";
      const alpha = await engine.recall({
        scopeIds: "*",
        query,
        resolution: {
          subject: "alpha",
          setting: "retention",
          options: { hooks: { beforeRecheck() {} } },
        },
      });
      expect(alpha.resolutionSubject).toBe("alpha");
      expect(alpha.stats.recallCache?.hit ?? false).toBe(false);

      const beta = await engine.recall({
        scopeIds: "*",
        query,
        resolution: {
          subject: "beta",
          setting: "retention",
          options: { hooks: { beforeRecheck() {} } },
        },
      });
      expect(beta.resolutionSubject).toBe("beta");
      expect(beta.stats.recallCache?.hit ?? false).toBe(false);
    } finally {
      engine.close();
    }
  });
});

describe("recall cache — warm hits return cloned cached responses without re-running recallCore", () => {
  test("one cold recall plus two warm repeats execute recallCore exactly once; a write invalidates", async () => {
    const engine = new CortexEngine({ now: () => 1_800_000_000_000 });
    try {
      const human = generateKeypair("human:p61-cache-warm", "human");
      engine.registerPrincipal(human);
      const scopeId = "scope:p61-cache-warm";
      engine.createScope(
        { id: scopeId, name: "p61 cache warm", kind: "team" },
        human,
      );

      const host = engine as unknown as {
        recallCore: (
          ...args: unknown[]
        ) => Promise<Awaited<ReturnType<CortexEngine["recall"]>>>;
      };
      const originalRecallCore = host.recallCore.bind(engine);
      let coreCalls = 0;
      host.recallCore = async (...args: unknown[]) => {
        coreCalls += 1;
        return originalRecallCore(...args);
      };

      await engine.recordEvidence(
        {
          scopeId,
          evidenceId: "ev-retention-1",
          content: "The retention policy keeps signed audit evidence for seven years.",
          sourceUri: "doc://retention-1",
          cryptoShred: false,
        },
        human,
      );
      await engine.recordEvidence(
        {
          scopeId,
          evidenceId: "ev-retention-2",
          content: "The retention policy archives superseded beliefs after review.",
          sourceUri: "doc://retention-2",
          cryptoShred: false,
        },
        human,
      );

      const request = { scopeId, query: "retention policy", k: 5 } as const;

      const cold = await engine.recall({ ...request });
      expect(coreCalls).toBe(1);
      expect(cold.stats.recallCache?.hit).toBe(false);

      const warmOne = await engine.recall({ ...request });
      const warmTwo = await engine.recall({ ...request });
      // Warm repeats are served straight from the revision-safe cache.
      expect(coreCalls).toBe(1);
      expect(warmOne.stats.recallCache?.hit).toBe(true);
      expect(warmTwo.stats.recallCache?.hit).toBe(true);
      expect(warmOne.items).toEqual(cold.items);
      expect(warmTwo.items).toEqual(cold.items);
      expect(warmOne.status).toBe(cold.status);
      expect(warmOne.fencedContext).toBe(cold.fencedContext);

      const stats = engine.recallCacheStats();
      expect(stats.hits).toBe(2);
      expect(stats.misses).toBe(1);
      expect(stats.entries).toBe(1);

      // Returned cached responses are clones: mutating one warm response's
      // items never corrupts the stored entry or the next hit.
      if (warmOne.items.length > 0) {
        (warmOne.items as Array<(typeof warmOne.items)[number]>)[0] = {
          ...warmOne.items[0]!,
          content: "mutated-by-caller",
        };
      }
      const warmThree = await engine.recall({ ...request });
      expect(coreCalls).toBe(1);
      expect(warmThree.stats.recallCache?.hit).toBe(true);
      expect(warmThree.items).toEqual(cold.items);

      // A write bumps the scope epoch and invalidates the warm entry: the
      // next recall must run the core again and observe the new evidence.
      await engine.recordEvidence(
        {
          scopeId,
          evidenceId: "ev-retention-3",
          content: "The retention policy now requires nine years for regulated records.",
          sourceUri: "doc://retention-3",
          cryptoShred: false,
        },
        human,
      );
      const afterWrite = await engine.recall({ ...request });
      expect(coreCalls).toBe(2);
      expect(afterWrite.stats.recallCache?.hit).toBe(false);
      expect(afterWrite.items.length).toBeGreaterThan(0);

      const warmAfterWrite = await engine.recall({ ...request });
      expect(coreCalls).toBe(2);
      expect(warmAfterWrite.stats.recallCache?.hit).toBe(true);
      expect(warmAfterWrite.items).toEqual(afterWrite.items);
    } finally {
      engine.close();
    }
  });
});
