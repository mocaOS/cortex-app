/**
 * Wave 61 — correction-safe, scope-revision-keyed bounded cache (spec 24 §8).
 *
 * Spec 24 §8 requires recall caches to be keyed by scope, visibility revision,
 * model and query options, invalidated at correction, and honest across cold,
 * warm and post-write runs: "Never return an old answer to meet a deadline."
 *
 * Three cooperating pieces:
 *
 *  1. {@link buildRevisionSafeCacheKey} — hashes a canonical tuple containing
 *     the sorted authorized scope set, the *per-scope* revision/epoch of every
 *     authorized scope, the visibility watermark, model identities, both read
 *     clocks, the standing filter, `k`, `maxTokens`, an options digest and a
 *     query digest. Any change to any field yields a different SHA-256 key,
 *     which the cache treats as a guaranteed miss (zero stale reuse, zero
 *     cross-scope leak).
 *  2. {@link RevisionSafeLruCache} — bounded O(1) LRU keyed by those hashes,
 *     with `maxEntries` / `maxBytes` caps, `invalidateScope(scopeId)`,
 *     `invalidateAll()` and purely numeric (content-free) counters.
 *  3. {@link withColdCacheBarrier} — benchmark-arm isolation so a cold run
 *     starts empty, a warm run reuses only its own arm's entries, and switching
 *     arms is a hard barrier (zero cross-arm contamination).
 *
 * Freshness contract (important): this module is pure and deterministic — it
 * never reads SQLite, a clock or `process.env`. Callers pass the current
 * revision truth (for example per-scope epoch tuples from
 * `readScopeEpochTuple` / `scope_change_epochs`) when building a key. A write,
 * correction, revocation, forget or permission change that bumps an epoch or
 * changes the authorized scope set therefore changes the key immediately. On
 * top of that key guard, an explicit `invalidateScope(scopeId)` (wired to the
 * write/correction/forget path) drops every cached entry tagged with that
 * scope, including multi-scope entries and any late store under a stale key.
 */

import { encodeUtf8 } from "./utf8-spans.ts";
import { canonicalize, sha256Hex } from "./crypto.ts";
import type { Standing } from "./types.ts";

// ---------------------------------------------------------------------------
// 1. Canonical revision-safe cache key
// ---------------------------------------------------------------------------

/** One scope's revision value: epoch counter, tuple string or opaque revision. */
export type ScopeEpochValue = string | number | bigint;

/** Per-scope epoch source: a plain record or a `Map` keyed by scope id. */
export type ScopeEpochSource =
  | Readonly<Record<string, ScopeEpochValue | null | undefined>>
  | ReadonlyMap<string, ScopeEpochValue | null | undefined>;

/**
 * Everything that can change the answer to one recall attempt.
 *
 * `authorizedScopeIds` is sorted and deduplicated before hashing, so scope
 * order never changes the key while any membership change does. `scopeEpochs`
 * is projected onto the authorized scopes only (sorted by scope id): a write to
 * an unauthorized scope does not invalidate an authorized warm entry, while
 * every authorized scope's own epoch participates in the key.
 */
export interface RevisionSafeCacheKeyInput {
  /** Scopes the caller is authorized to read (order irrelevant). */
  authorizedScopeIds: readonly string[];
  /** Current revision/epoch for each scope (every authorized scope included). */
  scopeEpochs: ScopeEpochSource;
  /** Visibility revision/watermark of the read (e.g. evidence visibility tuple). */
  visibilityWatermark: string;
  /** Embedder identity, e.g. `embedder.id`. */
  embedderId: string;
  /** Reranker identity; `null`/`undefined` means no reranker in this read. */
  rerankerId?: string | null;
  /** Bi-temporal valid-time clock (UTC ms); `null`/`undefined` means unset. */
  asOfValid?: number | null;
  /** Bi-temporal recorded-time clock (UTC ms); `null`/`undefined` means unset. */
  asOfRecorded?: number | null;
  /** Minimum standing filter; `null`/`undefined` means no filter. */
  minStanding?: Standing | null;
  /** Top-k request size. */
  k: number;
  /** Token budget of the read. */
  maxTokens: number;
  /** Digest of query options (routing mode, flags, weights, ...). */
  optionsDigest?: string | null;
  /** Digest of the query text/sub-queries (never the raw text). */
  queryDigest: string;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`p61-revision-cache: ${field} must be a string`);
  }
  return value;
}

function normalizeNullableString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  return requireString(value, field);
}

function normalizeClock(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(
      `p61-revision-cache: ${field} must be a finite number or null`,
    );
  }
  return value;
}

function normalizeFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new TypeError(`p61-revision-cache: ${field} must be a finite number`);
  }
  return value;
}

function normalizeScopeEpochValue(
  value: ScopeEpochValue | null | undefined,
  scopeId: string,
): ScopeEpochValue | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new TypeError(
        `p61-revision-cache: scopeEpochs[${JSON.stringify(scopeId)}] must be finite`,
      );
    }
    return value;
  }
  if (typeof value === "bigint") return value;
  throw new TypeError(
    `p61-revision-cache: scopeEpochs[${JSON.stringify(scopeId)}] must be a string, number or bigint`,
  );
}

function lookupScopeEpoch(
  source: ScopeEpochSource,
  scopeId: string,
): ScopeEpochValue | null | undefined {
  if (source instanceof Map) {
    const map = source as ReadonlyMap<string, ScopeEpochValue | null | undefined>;
    return map.has(scopeId) ? map.get(scopeId) : undefined;
  }
  const record = source as Readonly<
    Record<string, ScopeEpochValue | null | undefined>
  >;
  if (!Object.prototype.hasOwnProperty.call(record, scopeId)) return undefined;
  return record[scopeId];
}

/**
 * Builds the canonical SHA-256 cache key for one recall read.
 *
 * The returned digest is a pure function of:
 *
 * ```text
 * {
 *   authorizedScopeIds,   // sorted + deduplicated
 *   scopeEpochs,          // [{ scopeId, epoch }] in sorted scope order, missing = null
 *   visibilityWatermark,
 *   embedderId,
 *   rerankerId,
 *   asOfValid,
 *   asOfRecorded,
 *   minStanding,
 *   k,
 *   maxTokens,
 *   optionsDigest,
 *   queryDigest
 * }
 * ```
 *
 * Changing ANY authorized scope's epoch, the permission set, visibility
 * watermark, a model id, either read clock, the standing filter, `k`,
 * `maxTokens`, the options digest or the query digest produces a different key.
 * Because "unset" normalizes to `null`, omitted and explicit-null clocks produce
 * the same key; `undefined` and `null` are otherwise equivalent.
 */
export function buildRevisionSafeCacheKey(
  input: RevisionSafeCacheKeyInput,
): string {
  if (input === null || typeof input !== "object") {
    throw new TypeError("p61-revision-cache: key input must be an object");
  }
  if (!Array.isArray(input.authorizedScopeIds)) {
    throw new TypeError(
      "p61-revision-cache: authorizedScopeIds must be an array",
    );
  }
  const uniqueScopes = new Set<string>();
  for (const rawScopeId of input.authorizedScopeIds) {
    uniqueScopes.add(requireString(rawScopeId, "authorizedScopeIds[]"));
  }
  const authorizedScopeIds = [...uniqueScopes].sort(compareStrings);

  const scopeEpochs = authorizedScopeIds.map((scopeId) => ({
    scopeId,
    epoch: normalizeScopeEpochValue(
      lookupScopeEpoch(input.scopeEpochs, scopeId),
      scopeId,
    ),
  }));

  const payload = {
    authorizedScopeIds,
    scopeEpochs,
    visibilityWatermark: requireString(
      input.visibilityWatermark,
      "visibilityWatermark",
    ),
    embedderId: requireString(input.embedderId, "embedderId"),
    rerankerId: normalizeNullableString(input.rerankerId, "rerankerId"),
    asOfValid: normalizeClock(input.asOfValid, "asOfValid"),
    asOfRecorded: normalizeClock(input.asOfRecorded, "asOfRecorded"),
    minStanding: normalizeNullableString(input.minStanding, "minStanding"),
    k: normalizeFiniteNumber(input.k, "k"),
    maxTokens: normalizeFiniteNumber(input.maxTokens, "maxTokens"),
    optionsDigest: normalizeNullableString(
      input.optionsDigest,
      "optionsDigest",
    ),
    queryDigest: requireString(input.queryDigest, "queryDigest"),
  };

  return sha256Hex(canonicalize(payload));
}

// ---------------------------------------------------------------------------
// 2. Bounded LRU with explicit invalidation
// ---------------------------------------------------------------------------

/** Default bounded entry cap (one cache instance). */
export const DEFAULT_REVISION_CACHE_MAX_ENTRIES = 512;
/** Default bounded accounted-byte cap (one cache instance). */
export const DEFAULT_REVISION_CACHE_MAX_BYTES = 8 * 1024 * 1024;

export interface RevisionSafeLruCacheOptions<T = unknown> {
  /** Maximum retained entries (default 512; `0` disables retention). */
  maxEntries?: number;
  /** Maximum accounted bytes (default 8 MiB; `Infinity` allowed). */
  maxBytes?: number;
  /**
   * Optional custom byte measurement for one entry. Defaults to a
   * deterministic estimate over the key, value and scope ids.
   */
  measureBytes?: (
    key: string,
    value: T,
    scopeIds: readonly string[],
  ) => number;
}

export interface RevisionSafeCacheSetOptions {
  /**
   * Scopes whose revisions/visibility produced this entry. `invalidateScope`
   * drops every entry listing that scope, including multi-scope entries.
   * Default: no scope tag (removed only by `invalidateAll` or eviction).
   */
  scopeIds?: readonly string[];
  /** Optional exact accounted byte size, overriding the byte estimator. */
  bytes?: number;
}

/** Content-free counters plus current gauges. */
export interface RevisionSafeCacheStats {
  /** Current retained entries. */
  entries: number;
  /** Current accounted bytes. */
  bytes: number;
  hits: number;
  misses: number;
  /** Capacity-driven LRU evictions (entry or byte cap). */
  evictions: number;
  /** Total entries removed by explicit invalidation (scope + all). */
  invalidations: number;
  /** Entries removed by `invalidateScope`. */
  scopeInvalidations: number;
  /** Entries removed by `invalidateAll`. */
  fullInvalidations: number;
  /** Successful `set` calls (including replacements and rejected oversized sets). */
  sets: number;
  /** `set` calls that replaced an existing key. */
  replacements: number;
  /** `delete` calls that removed an entry. */
  deletes: number;
  /** Oversized (or cap-disabled) `set` calls refused without evicting others. */
  rejects: number;
}

interface RevisionSafeLruEntry<T> {
  value: T;
  bytes: number;
  scopeIds: readonly string[];
}

function estimateValueBytes(value: unknown): number {
  if (value === null || value === undefined) return 8;
  if (typeof value === "string") return encodeUtf8(value).length;
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return 8;
  }
  if (value instanceof Uint8Array) return value.byteLength;
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  try {
    const json = JSON.stringify(value);
    return typeof json === "string" ? encodeUtf8(json).length : 8;
  } catch {
    return 64;
  }
}

function defaultMeasureBytes<T>(
  key: string,
  value: T,
  scopeIds: readonly string[],
): number {
  let total = encodeUtf8(key).length + estimateValueBytes(value);
  for (const scopeId of scopeIds) total += encodeUtf8(scopeId).length;
  return total;
}

function normalizeBytes(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new TypeError(
      `p61-revision-cache: ${field} must be a finite non-negative number`,
    );
  }
  return value;
}

function normalizeScopeIds(scopeIds: readonly string[]): readonly string[] {
  const unique = new Set<string>();
  for (const scopeId of scopeIds) {
    unique.add(requireString(scopeId, "scopeIds[]"));
  }
  return [...unique];
}

/**
 * Bounded true-LRU cache keyed by revision-safe digests.
 *
 * - `get`: O(1) map lookup, refreshes recency on a hit.
 * - `set`: O(1) insert/replace plus O(evicted) cap enforcement.
 * - `invalidateScope(scopeId)`: O(entries tagged with that scope) via a
 *   secondary `scopeId -> key set` index; removes multi-scope entries too.
 * - `invalidateAll()`: O(1) clear of the entry and scope indexes.
 * - Counters contain only numbers — no keys, queries, texts or scope ids.
 */
export class RevisionSafeLruCache<T> {
  private readonly entries = new Map<string, RevisionSafeLruEntry<T>>();
  private readonly keysByScope = new Map<string, Set<string>>();
  private readonly maxEntriesCap: number;
  private readonly maxBytesCap: number;
  private readonly measure: (
    key: string,
    value: T,
    scopeIds: readonly string[],
  ) => number;
  private totalBytes = 0;
  private readonly counters = {
    hits: 0,
    misses: 0,
    evictions: 0,
    invalidations: 0,
    scopeInvalidations: 0,
    fullInvalidations: 0,
    sets: 0,
    replacements: 0,
    deletes: 0,
    rejects: 0,
  };

  constructor(options: RevisionSafeLruCacheOptions<T> = {}) {
    const maxEntries =
      options.maxEntries ?? DEFAULT_REVISION_CACHE_MAX_ENTRIES;
    if (
      typeof maxEntries !== "number" ||
      !Number.isFinite(maxEntries) ||
      !Number.isInteger(maxEntries) ||
      maxEntries < 0
    ) {
      throw new TypeError(
        "p61-revision-cache: maxEntries must be a non-negative integer",
      );
    }
    const maxBytes = options.maxBytes ?? DEFAULT_REVISION_CACHE_MAX_BYTES;
    if (
      typeof maxBytes !== "number" ||
      Number.isNaN(maxBytes) ||
      maxBytes < 0 ||
      (maxBytes !== Number.POSITIVE_INFINITY && !Number.isFinite(maxBytes))
    ) {
      throw new TypeError(
        "p61-revision-cache: maxBytes must be a non-negative number or Infinity",
      );
    }
    if (
      options.measureBytes !== undefined &&
      typeof options.measureBytes !== "function"
    ) {
      throw new TypeError(
        "p61-revision-cache: measureBytes must be a function",
      );
    }
    this.maxEntriesCap = maxEntries;
    this.maxBytesCap = maxBytes;
    this.measure = options.measureBytes ?? defaultMeasureBytes;
  }

  /** Current retained entry count. */
  get size(): number {
    return this.entries.size;
  }

  /** Current accounted bytes. */
  get byteSize(): number {
    return this.totalBytes;
  }

  /** Configured entry cap. */
  get maxEntries(): number {
    return this.maxEntriesCap;
  }

  /** Configured byte cap (`Infinity` when unbounded). */
  get maxBytes(): number {
    return this.maxBytesCap;
  }

  /**
   * Returns the cached value for `key` and marks it most-recently-used.
   * Counts one hit or one miss; never returns an entry for another key.
   */
  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) {
      this.counters.misses += 1;
      return undefined;
    }
    // Refresh LRU position: Map preserves insertion order.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.counters.hits += 1;
    return entry.value;
  }

  /** Membership check without changing recency or counters. */
  has(key: string): boolean {
    return this.entries.has(key);
  }

  /**
   * Stores `value` under `key` with scope metadata for explicit invalidation.
   *
   * Replacing an existing key drops the old bytes/scope tags first. An entry
   * whose single-entry byte size exceeds `maxBytes` (or when `maxEntries` is
   * `0`) is refused without disturbing existing entries (`rejects += 1`).
   * Otherwise LRU entries are evicted until both caps are satisfied.
   */
  set(
    key: string,
    value: T,
    options: RevisionSafeCacheSetOptions | readonly string[] = {},
  ): void {
    requireString(key, "key");
    let scopeIds: readonly string[];
    let explicitBytes: number | undefined;
    if (Array.isArray(options)) {
      scopeIds = normalizeScopeIds(options as readonly string[]);
    } else {
      const opts = (options ?? {}) as RevisionSafeCacheSetOptions;
      if (opts.scopeIds !== undefined && !Array.isArray(opts.scopeIds)) {
        throw new TypeError(
          "p61-revision-cache: set scopeIds must be an array",
        );
      }
      scopeIds = normalizeScopeIds(opts.scopeIds ?? []);
      explicitBytes = opts.bytes;
    }
    const measured =
      explicitBytes !== undefined
        ? normalizeBytes(explicitBytes, "bytes")
        : normalizeBytes(this.measure(key, value, scopeIds), "measured bytes");

    this.counters.sets += 1;
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.removeEntry(key, existing);
      this.counters.replacements += 1;
    }
    if (this.maxEntriesCap === 0 || measured > this.maxBytesCap) {
      this.counters.rejects += 1;
      return;
    }

    const entry: RevisionSafeLruEntry<T> = {
      value,
      bytes: measured,
      scopeIds,
    };
    this.entries.set(key, entry);
    for (const scopeId of scopeIds) {
      let keys = this.keysByScope.get(scopeId);
      if (keys === undefined) {
        keys = new Set<string>();
        this.keysByScope.set(scopeId, keys);
      }
      keys.add(key);
    }
    this.totalBytes += measured;
    this.evictLeastRecentlyUsedToFit();
  }

  /** Removes one key without counting an invalidation. */
  delete(key: string): boolean {
    const entry = this.entries.get(key);
    if (entry === undefined) return false;
    this.removeEntry(key, entry);
    this.counters.deletes += 1;
    return true;
  }

  /**
   * Drops every entry whose scope tags include `scopeId` (including entries
   * shared across several scopes). Returns the number of removed entries.
   */
  invalidateScope(scopeId: string): number {
    requireString(scopeId, "scopeId");
    const keys = this.keysByScope.get(scopeId);
    if (keys === undefined || keys.size === 0) {
      if (keys !== undefined) this.keysByScope.delete(scopeId);
      return 0;
    }
    let removed = 0;
    for (const key of [...keys]) {
      const entry = this.entries.get(key);
      if (entry === undefined) continue;
      this.removeEntry(key, entry);
      removed += 1;
    }
    // removeEntry prunes empty scope sets; this is a defensive cleanup.
    this.keysByScope.delete(scopeId);
    return this.recordInvalidations(removed, true);
  }

  /**
   * Drops every entry and clears the scope index. Cumulative counters are
   * preserved; returns the number of removed entries.
   */
  invalidateAll(): number {
    const removed = this.entries.size;
    this.entries.clear();
    this.keysByScope.clear();
    this.totalBytes = 0;
    return this.recordInvalidations(removed, false);
  }

  /** Reset every cumulative counter (used by an explicit cache-clear boundary). */
  resetStats(): void {
    this.counters.hits = 0;
    this.counters.misses = 0;
    this.counters.evictions = 0;
    this.counters.invalidations = 0;
    this.counters.scopeInvalidations = 0;
    this.counters.fullInvalidations = 0;
    this.counters.sets = 0;
    this.counters.replacements = 0;
    this.counters.deletes = 0;
    this.counters.rejects = 0;
  }

  /** Returns a content-free snapshot of counters and current gauges. */
  stats(): RevisionSafeCacheStats {
    return {
      entries: this.entries.size,
      bytes: this.totalBytes,
      hits: this.counters.hits,
      misses: this.counters.misses,
      evictions: this.counters.evictions,
      invalidations: this.counters.invalidations,
      scopeInvalidations: this.counters.scopeInvalidations,
      fullInvalidations: this.counters.fullInvalidations,
      sets: this.counters.sets,
      replacements: this.counters.replacements,
      deletes: this.counters.deletes,
      rejects: this.counters.rejects,
    };
  }

  private recordInvalidations(removed: number, scoped: boolean): number {
    this.counters.invalidations += removed;
    if (scoped) this.counters.scopeInvalidations += removed;
    else this.counters.fullInvalidations += removed;
    return removed;
  }

  private evictLeastRecentlyUsedToFit(): void {
    while (
      this.entries.size > this.maxEntriesCap ||
      this.totalBytes > this.maxBytesCap
    ) {
      const oldestKey = this.entries.keys().next().value as string | undefined;
      if (oldestKey === undefined) break;
      const oldest = this.entries.get(oldestKey);
      if (oldest === undefined) {
        this.entries.delete(oldestKey);
        continue;
      }
      this.removeEntry(oldestKey, oldest);
      this.counters.evictions += 1;
    }
  }

  private removeEntry(key: string, entry: RevisionSafeLruEntry<T>): void {
    this.entries.delete(key);
    this.totalBytes -= entry.bytes;
    for (const scopeId of entry.scopeIds) {
      const keys = this.keysByScope.get(scopeId);
      if (keys === undefined) continue;
      keys.delete(key);
      if (keys.size === 0) this.keysByScope.delete(scopeId);
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Cold/warm isolation helper for benchmark arms
// ---------------------------------------------------------------------------

export type CacheBarrierPhase = "cold" | "warm";

/** Minimal cache contract the barrier needs (satisfied by RevisionSafeLruCache). */
export interface ColdCacheBarrierCache {
  invalidateAll(): unknown;
}

export interface ColdCacheBarrierOptions {
  /**
   * Benchmark arm label. Switching arms is a hard barrier: a cache last used
   * by another arm is cleared before this arm runs, even for a "warm" phase.
   */
  arm?: string;
  /** "cold" clears before running; "warm" reuses same-arm entries. Default "cold". */
  phase?: CacheBarrierPhase;
  /** Cache(s) to isolate; the same cache may not be active in two barriers at once. */
  caches: ColdCacheBarrierCache | readonly ColdCacheBarrierCache[];
}

interface BarrierCacheState {
  arm: string | undefined;
  active: boolean;
}

const BARRIER_STATES = new WeakMap<ColdCacheBarrierCache, BarrierCacheState>();

function normalizeBarrierCaches(
  input: ColdCacheBarrierCache | readonly ColdCacheBarrierCache[],
): ColdCacheBarrierCache[] {
  const list = Array.isArray(input)
    ? (input as readonly ColdCacheBarrierCache[])
    : [input as ColdCacheBarrierCache];
  if (list.length === 0) {
    throw new TypeError(
      "p61-revision-cache: withColdCacheBarrier requires at least one cache",
    );
  }
  const unique: ColdCacheBarrierCache[] = [];
  const seen = new Set<ColdCacheBarrierCache>();
  for (const cache of list) {
    if (
      cache === null ||
      typeof cache !== "object" ||
      typeof (cache as { invalidateAll?: unknown }).invalidateAll !== "function"
    ) {
      throw new TypeError(
        "p61-revision-cache: barrier caches must expose invalidateAll()",
      );
    }
    if (!seen.has(cache)) {
      seen.add(cache);
      unique.push(cache);
    }
  }
  return unique;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as { then?: unknown }).then === "function"
  );
}

function stateForCache(cache: ColdCacheBarrierCache): BarrierCacheState {
  let state = BARRIER_STATES.get(cache);
  if (state === undefined) {
    state = { arm: undefined, active: false };
    BARRIER_STATES.set(cache, state);
  }
  return state;
}

/**
 * Runs a benchmark arm phase behind a cold/warm cache barrier.
 *
 * Semantics:
 *  - `phase: "cold"` invalidates every listed cache before `run` starts.
 *  - `phase: "warm"` keeps entries created by the same `arm` (or by prior
 *    unlabelled warm barriers when no arm is supplied).
 *  - Whenever `arm` changes — including entering a labelled arm after an
 *    unlabelled one, or vice versa — the cache is cleared before `run`, so one
 *    arm can never observe another arm's entries even if a caller mislabels a
 *    phase as warm.
 *  - Calls are allowed to return sync values or promises; the cache stays
 *    marked active until a promise settles. Overlapping barriers on the same
 *    cache instance throw rather than interleave two arms, so parallel arms
 *    must use distinct cache instances.
 *
 * Two call styles are accepted:
 *
 * ```ts
 * withColdCacheBarrier(cache, "cold", () => runArm());
 * withColdCacheBarrier({ caches: [cache], arm: "A", phase: "warm" }, () => runArm());
 * ```
 */
export function withColdCacheBarrier<T>(
  caches: ColdCacheBarrierCache | readonly ColdCacheBarrierCache[],
  phase: CacheBarrierPhase,
  run: () => T,
  options?: { arm?: string },
): T;
export function withColdCacheBarrier<T>(
  options: ColdCacheBarrierOptions,
  run: () => T,
): T;
export function withColdCacheBarrier<T>(
  cachesOrOptions:
    | ColdCacheBarrierCache
    | readonly ColdCacheBarrierCache[]
    | ColdCacheBarrierOptions,
  phaseOrRun: CacheBarrierPhase | (() => T),
  maybeRun?: () => T,
  maybeOptions?: { arm?: string },
): T {
  let caches: ColdCacheBarrierCache[];
  let phase: CacheBarrierPhase;
  let arm: string | undefined;
  let run: () => T;

  if (typeof phaseOrRun === "function") {
    const options = cachesOrOptions as ColdCacheBarrierOptions;
    if (options === null || typeof options !== "object") {
      throw new TypeError(
        "p61-revision-cache: withColdCacheBarrier options must be an object",
      );
    }
    caches = normalizeBarrierCaches(options.caches);
    phase = options.phase ?? "cold";
    arm = options.arm;
    run = phaseOrRun;
  } else {
    caches = normalizeBarrierCaches(
      cachesOrOptions as ColdCacheBarrierCache | readonly ColdCacheBarrierCache[],
    );
    phase = phaseOrRun;
    if (typeof maybeRun !== "function") {
      throw new TypeError(
        "p61-revision-cache: withColdCacheBarrier requires a run function",
      );
    }
    arm = maybeOptions?.arm;
    run = maybeRun;
  }

  if (phase !== "cold" && phase !== "warm") {
    throw new TypeError(
      `p61-revision-cache: barrier phase must be "cold" or "warm"`,
    );
  }
  if (arm !== undefined && typeof arm !== "string") {
    throw new TypeError("p61-revision-cache: barrier arm must be a string");
  }

  const states = caches.map(stateForCache);
  for (const state of states) {
    if (state.active) {
      throw new Error(
        "p61-revision-cache: overlapping cold/warm barriers on the same cache",
      );
    }
  }

  for (let index = 0; index < caches.length; index += 1) {
    const cache = caches[index] as ColdCacheBarrierCache;
    const state = states[index] as BarrierCacheState;
    // Cold always starts empty. Warm clears on any arm switch (including
    // labelled -> unlabelled and unlabelled -> labelled).
    if (phase === "cold" || state.arm !== arm) {
      cache.invalidateAll();
    }
    state.arm = arm;
    state.active = true;
  }

  const release = (): void => {
    for (const state of states) state.active = false;
  };

  let result: T;
  try {
    result = run();
  } catch (error) {
    release();
    throw error;
  }
  if (isPromiseLike(result)) {
    return Promise.resolve(result).then(
      (value) => {
        release();
        return value;
      },
      (error) => {
        release();
        throw error;
      },
    ) as T;
  }
  release();
  return result;
}
