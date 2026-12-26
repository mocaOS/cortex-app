export const P80_SCOPE_EPOCH_LRU_SCHEMA = 'cortex/p80-scope-epoch-lru@1' as const;

export interface ScopedEpochCacheStats {
  cachedScopes: number;
  totalRows: number;
  hits: number;
  misses: number;
  staleWithheld: number;
  evictions: number;
}

export interface ScopedEpochLruCache<V> {
  get(scopeId: string, currentEpoch: string): V | undefined;
  /** Inspect a cached entry without mutating LRU recency or miss counters. */
  peek(scopeId: string): { epoch: string; value: V; rowCount: number } | undefined;
  /** List currently cached scope IDs (oldest first). */
  keys(): string[];
  set(scopeId: string, epoch: string, value: V, rowCount: number): void;
  invalidateScope(scopeId: string): boolean;
  hasFresh(scopeId: string, currentEpoch: string): boolean;
  stats(): ScopedEpochCacheStats;
}

interface CacheEntry<V> {
  epoch: string;
  value: V;
  rowCount: number;
}

export function createScopedEpochLruCache<V>(options: {
  maxScopes: number;
  maxTotalRows: number;
}): ScopedEpochLruCache<V> {
  const maxScopes = Math.max(0, Math.floor(options.maxScopes));
  const maxTotalRows = Math.max(0, Math.floor(options.maxTotalRows));

  // Map insertion order is recency order: oldest (least recently used) first,
  // most recently used last. Hits and sets delete-then-set to move to the end.
  const entries = new Map<string, CacheEntry<V>>();

  let totalRows = 0;
  let hits = 0;
  let misses = 0;
  let staleWithheld = 0;
  let evictions = 0;

  const removeEntry = (scopeId: string, entry: CacheEntry<V>): void => {
    entries.delete(scopeId);
    totalRows -= entry.rowCount;
  };

  const evictToCaps = (): void => {
    while (entries.size > maxScopes || totalRows > maxTotalRows) {
      const oldest = entries.entries().next();
      if (oldest.done) break;
      const [scopeId, entry] = oldest.value;
      removeEntry(scopeId, entry);
      evictions += 1;
    }
  };

  return {
    get(scopeId: string, currentEpoch: string): V | undefined {
      const entry = entries.get(scopeId);
      if (!entry) {
        misses += 1;
        return undefined;
      }
      if (entry.epoch !== currentEpoch) {
        // Immediately drop stale data so a later call can never observe it.
        removeEntry(scopeId, entry);
        staleWithheld += 1;
        misses += 1;
        return undefined;
      }
      // Touch LRU order without disturbing unrelated scopes.
      entries.delete(scopeId);
      entries.set(scopeId, entry);
      hits += 1;
      return entry.value;
    },

    peek(scopeId: string): { epoch: string; value: V; rowCount: number } | undefined {
      const entry = entries.get(scopeId);
      if (!entry) return undefined;
      return { epoch: entry.epoch, value: entry.value, rowCount: entry.rowCount };
    },

    keys(): string[] {
      return [...entries.keys()];
    },

    set(scopeId: string, epoch: string, value: V, rowCount: number): void {
      const safeRowCount = Math.max(0, rowCount);
      const existing = entries.get(scopeId);
      if (existing) {
        totalRows -= existing.rowCount;
        entries.delete(scopeId);
      }
      entries.set(scopeId, { epoch, value, rowCount: safeRowCount });
      totalRows += safeRowCount;
      evictToCaps();
    },

    invalidateScope(scopeId: string): boolean {
      const entry = entries.get(scopeId);
      if (!entry) return false;
      removeEntry(scopeId, entry);
      return true;
    },

    hasFresh(scopeId: string, currentEpoch: string): boolean {
      const entry = entries.get(scopeId);
      return entry !== undefined && entry.epoch === currentEpoch;
    },

    stats(): ScopedEpochCacheStats {
      return {
        cachedScopes: entries.size,
        totalRows,
        hits,
        misses,
        staleWithheld,
        evictions,
      };
    },
  };
}
