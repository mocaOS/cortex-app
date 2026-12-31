/**
 * Aggregate in-memory vector-slab byte accountant (Wave 106 Lane 5).
 *
 * One explicit reservation ledger shared by every vector typed-array
 * allocation: binary partitions, float snapshots, auxiliary typed arrays,
 * staging buffers and transient compaction copies. Reservations are checked
 * BEFORE allocation against an optional hard byte cap; even one byte over the
 * cap refuses the allocation after deterministically evicting cold LRU scopes.
 */

export type VectorSlabCategory =
  | "binaryPartitions"
  | "floatSnapshots"
  | "auxiliaryTypedArrays"
  | "stagingBuffers"
  | "compactionCopies";

export interface VectorSlabStats {
  capBytes: number | null;
  limitBytes: number | null;
  reservedBytes: number;
  peakReservedBytes: number;
  binaryBytes: number;
  floatSnapshotBytes: number;
  auxBytes: number;
  stagingBytes: number;
  compactionBytes: number;
  byCategory: Record<VectorSlabCategory, number>;
  allocations: number;
  releases: number;
  activeReservations: number;
  evictions: number;
  evictedBytes: number;
  refusals: number;
  refusedBytes: number;
  fallbacks: number;
  streamingFallbacks: number;
}

export interface VectorSlabReservationToken {
  readonly id: number;
  readonly bytes: number;
  readonly category: VectorSlabCategory;
  readonly scopeId: string | null;
  readonly label: string;
  released: boolean;
}

export interface VectorSlabReserveRequest {
  category: VectorSlabCategory;
  bytes: number;
  scopeId?: string | null;
  label: string;
}

interface LedgerEntry {
  token: VectorSlabReservationToken;
  recency: number;
  buffer?: ArrayBufferLike;
}

const TRANSIENT_CATEGORIES: ReadonlySet<VectorSlabCategory> = new Set([
  "stagingBuffers",
  "compactionCopies",
]);

function emptyCategoryMap(): Record<VectorSlabCategory, number> {
  return {
    binaryPartitions: 0,
    floatSnapshots: 0,
    auxiliaryTypedArrays: 0,
    stagingBuffers: 0,
    compactionCopies: 0,
  };
}

export class VectorSlabAccountant {
  readonly limitBytes: number | null;
  private reserved = 0;
  private peak = 0;
  private nextId = 1;
  private tick = 0;
  private readonly entries = new Map<number, LedgerEntry>();
  private readonly buffers = new Map<ArrayBufferLike, number>();
  private readonly pins = new Map<string, number>();
  private evictScopeHandler: ((scopeId: string) => void) | undefined;
  private refusalHandler:
    | ((info: {
        requestedBytes: number;
        reservedBytes: number;
        capBytes: number;
        refusals: number;
        label?: string;
        scopeId?: string | null;
      }) => void)
    | undefined;
  private allocations = 0;
  private releases = 0;
  private evictions = 0;
  private evictedBytes = 0;
  private refusals = 0;
  private refusedBytes = 0;
  private streamingFallbacks = 0;
  private extraFallbacks = 0;

  constructor(limitBytes?: number | null) {
    this.limitBytes =
      typeof limitBytes === "number" && Number.isFinite(limitBytes) && limitBytes >= 0
        ? Math.floor(limitBytes)
        : null;
  }

  get capBytes(): number | null {
    return this.limitBytes;
  }

  get reservedBytes(): number {
    return this.reserved;
  }

  get peakReservedBytes(): number {
    return this.peak;
  }

  setEvictScopeHandler(fn: ((scopeId: string) => void) | undefined): void {
    this.evictScopeHandler = fn;
  }

  setRefusalHandler(
    fn:
      | ((info: {
          requestedBytes: number;
          reservedBytes: number;
          capBytes: number;
          refusals: number;
          label?: string;
          scopeId?: string | null;
        }) => void)
      | undefined,
  ): void {
    this.refusalHandler = fn;
  }

  private sumBytes(reqs: readonly VectorSlabReserveRequest[]): number {
    let sum = 0;
    for (const req of reqs) {
      const bytes = Number.isFinite(req.bytes) ? Math.max(0, Math.ceil(req.bytes)) : 0;
      sum += bytes;
    }
    return sum;
  }

  private tryEvictExisting(needed: number, exclude: readonly (string | null)[]): number {
    const excluded = new Set(exclude.filter((id): id is string => typeof id === "string"));
    for (let guard = 0; guard < 256; guard += 1) {
      if (this.limitBytes === null || this.reserved + needed <= this.limitBytes) return this.reserved;
      const scopeRecency = new Map<string, number>();
      for (const entry of this.entries.values()) {
        const scopeId = entry.token.scopeId;
        if (!scopeId || excluded.has(scopeId)) continue;
        if ((this.pins.get(scopeId) ?? 0) > 0) continue;
        if (TRANSIENT_CATEGORIES.has(entry.token.category)) continue;
        const prev = scopeRecency.get(scopeId);
        if (prev === undefined || entry.recency < prev) scopeRecency.set(scopeId, entry.recency);
      }
      if (scopeRecency.size === 0) return this.reserved;
      const candidates = [...scopeRecency.entries()].sort(
        (a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0),
      );
      let progressed = false;
      for (const [scopeId] of candidates) {
        const before = this.reserved;
        try {
          this.evictScopeHandler?.(scopeId);
        } catch {
          // Eviction callbacks are best-effort; continue to next candidate.
        }
        if (this.reserved < before) {
          this.evictions += 1;
          this.evictedBytes += before - this.reserved;
          progressed = true;
          if (this.limitBytes === null || this.reserved + needed <= this.limitBytes) {
            return this.reserved;
          }
        }
      }
      if (!progressed) return this.reserved;
    }
    return this.reserved;
  }

  private makeToken(
    entry: LedgerEntry,
    req: VectorSlabReserveRequest,
    bytes: number,
  ): VectorSlabReservationToken {
    const id = this.nextId;
    this.nextId += 1;
    const token: VectorSlabReservationToken = {
      id,
      bytes,
      category: req.category,
      scopeId: typeof req.scopeId === "string" && req.scopeId.length > 0 ? req.scopeId : null,
      label: req.label,
      released: false,
    };
    entry.token = token;
    this.tick += 1;
    entry.recency = this.tick;
    return token;
  }

  reserve(req: VectorSlabReserveRequest): VectorSlabReservationToken | undefined {
    const tokens = this.reserveMany([req]);
    return tokens?.[0];
  }

  reserveMany(
    reqs: readonly VectorSlabReserveRequest[],
  ): VectorSlabReservationToken[] | undefined {
    if (reqs.length === 0) return [];
    let total = 0;
    const normalized: Array<{ req: VectorSlabReserveRequest; bytes: number }> = [];
    for (const req of reqs) {
      const bytes = Number.isFinite(req.bytes) ? Math.max(0, Math.ceil(req.bytes)) : 0;
      normalized.push({ req, bytes });
      total += bytes;
    }
    if (this.limitBytes !== null && this.reserved + total > this.limitBytes) {
      this.tryEvictExisting(total, reqs.map((req) => req.scopeId ?? null));
    }
    if (this.limitBytes !== null && this.reserved + total > this.limitBytes) {
      this.refusals += 1;
      this.refusedBytes += total;
      this.extraFallbacks += 1;
      try {
        const first = normalized[0]?.req;
        this.refusalHandler?.({
          requestedBytes: total,
          reservedBytes: this.reserved,
          capBytes: this.limitBytes,
          refusals: this.refusals,
          ...(first?.label !== undefined ? { label: first.label } : {}),
          ...(first?.scopeId !== undefined ? { scopeId: first.scopeId } : {}),
        });
      } catch {
        /* refusal telemetry hook must never break accounting */
      }
      return undefined;
    }
    const entries: LedgerEntry[] = [];
    const tokens: VectorSlabReservationToken[] = [];
    for (const { req, bytes } of normalized) {
      const entry = {} as LedgerEntry;
      const token = this.makeToken(entry, req, bytes);
      entry.token = token;
      entries.push(entry);
      tokens.push(token);
    }
    for (const entry of entries) {
      this.entries.set(entry.token.id, entry);
    }
    this.reserved += total;
    if (this.reserved > this.peak) this.peak = this.reserved;
    this.allocations += tokens.length;
    return tokens;
  }

  release(token: VectorSlabReservationToken | undefined | null): void {
    if (!token || token.released) return;
    token.released = true;
    const entry = this.entries.get(token.id);
    if (!entry) return;
    entry.token.released = true;
    this.entries.delete(token.id);
    if (entry.buffer && this.buffers.get(entry.buffer) === token.id) {
      this.buffers.delete(entry.buffer);
    }
    this.reserved = Math.max(0, this.reserved - token.bytes);
    this.releases += 1;
  }

  releaseMany(tokens: readonly (VectorSlabReservationToken | undefined | null)[] | undefined): void {
    if (!tokens) return;
    for (const token of tokens) this.release(token);
  }

  bindBuffer(token: VectorSlabReservationToken | undefined, buffer: ArrayBufferLike): void {
    if (!token) return;
    const entry = this.entries.get(token.id);
    if (!entry) return;
    if (this.buffers.has(buffer) && this.buffers.get(buffer) !== token.id) {
      const existing = this.buffers.get(buffer);
      if (existing !== undefined) {
        const other = this.entries.get(existing);
        if (other) other.buffer = undefined;
      }
    }
    this.buffers.set(buffer, token.id);
    entry.buffer = buffer;
  }

  reclassify(
    tokens: readonly (VectorSlabReservationToken | undefined | null)[] | undefined,
    nextCategory: VectorSlabCategory,
  ): void {
    if (!tokens) return;
    for (const token of tokens) {
      if (!token || token.released) continue;
      if (!this.entries.has(token.id)) continue;
      const entry = this.entries.get(token.id)!;
      (token as { category: VectorSlabCategory }).category = nextCategory;
      entry.token = token;
    }
  }

  reclassifyEach(
    tokens: readonly (VectorSlabReservationToken | undefined | null)[] | undefined,
    nextCategories: readonly VectorSlabCategory[],
  ): void {
    if (!tokens) return;
    tokens.forEach((token, index) => {
      if (!token || token.released) return;
      const entry = this.entries.get(token.id);
      const category = nextCategories[index] ?? "auxiliaryTypedArrays";
      if (!entry) return;
      (token as { category: VectorSlabCategory }).category = category;
      entry.token = token;
    });
  }

  touchScope(scopeId: string | undefined): void {
    if (!scopeId) return;
    let any = false;
    for (const entry of this.entries.values()) {
      if (entry.token.scopeId === scopeId) {
        this.tick += 1;
        entry.recency = this.tick;
        any = true;
      }
    }
    if (any && this.reserved > this.peak) this.peak = this.reserved;
  }

  pinScope(scopeId: string): void {
    this.pins.set(scopeId, (this.pins.get(scopeId) ?? 0) + 1);
  }

  unpinScope(scopeId: string): void {
    const next = (this.pins.get(scopeId) ?? 0) - 1;
    if (next <= 0) this.pins.delete(scopeId);
    else this.pins.set(scopeId, next);
  }

  withPinnedScope<T>(scopeId: string, fn: () => T): T {
    this.pinScope(scopeId);
    try {
      return fn();
    } finally {
      this.unpinScope(scopeId);
    }
  }

  noteStreamingFallback(): void {
    this.streamingFallbacks += 1;
    this.extraFallbacks += 1;
  }

  noteFallback(): void {
    this.extraFallbacks += 1;
  }

  assertAtOrUnderLimit(): void {
    if (this.limitBytes !== null && this.reserved > this.limitBytes) {
      throw new Error(
        `vector slab reservation ${this.reserved} exceeded cap ${this.limitBytes}`,
      );
    }
  }

  snapshot(): VectorSlabStats {
    const byCategory = emptyCategoryMap();
    for (const entry of this.entries.values()) {
      byCategory[entry.token.category] += entry.token.bytes;
    }
    return {
      capBytes: this.limitBytes,
      limitBytes: this.limitBytes,
      reservedBytes: this.reserved,
      peakReservedBytes: this.peak,
      binaryBytes: byCategory.binaryPartitions,
      floatSnapshotBytes: byCategory.floatSnapshots,
      auxBytes: byCategory.auxiliaryTypedArrays,
      stagingBytes: byCategory.stagingBuffers,
      compactionBytes: byCategory.compactionCopies,
      byCategory,
      allocations: this.allocations,
      releases: this.releases,
      activeReservations: this.entries.size,
      evictions: this.evictions,
      evictedBytes: this.evictedBytes,
      refusals: this.refusals,
      refusedBytes: this.refusedBytes,
      fallbacks: this.extraFallbacks + this.streamingFallbacks,
      streamingFallbacks: this.streamingFallbacks,
    };
  }
}
