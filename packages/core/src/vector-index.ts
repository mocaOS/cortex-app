/**
 * In-memory, scope-partitioned binary bit-vector cache.
 *
 * Every vector is stored as a flat `Uint32Array` of binary-quantized bits
 * (`wordsPerVec = ceil(dim / 32)`), partitioned by `scopeId` + `embedderId`.
 * Stage 1 scans the bit-vectors with a tight popcount Hamming loop (10k x
 * 256-dim = 320 KB, well under a millisecond) and keeps a bounded shortlist.
 * Stage 2 re-scores only that shortlist with an exact Float32 cosine (from
 * SQLite) or, when no exact copy is available, a cached Int8 cosine.
 *
 * The index is a pure cache: SQLite stays authoritative. Callers keep it in
 * sync on every write/eviction through `upsert`, `remove` and `clear`.
 */

import {
  bytesToInt8,
  cosineFloat32,
  cosineInt8,
  popcount32,
  quantizeBinary,
  quantizeInt8,
} from "./embedder.ts";
import {
  VectorSlabAccountant,
  type VectorSlabCategory,
  type VectorSlabReservationToken,
  type VectorSlabStats,
} from "./vector-slab-accountant.ts";

export type { VectorSlabCategory, VectorSlabStats } from "./vector-slab-accountant.ts";

export interface VectorSlabOptions {
  accountant?: VectorSlabAccountant;
  defaultCategory?: VectorSlabCategory;
}

export type VectorIndexItemType = "evidence" | "belief";

export interface VectorIndexRow {
  ownerId: string;
  ownerType: VectorIndexItemType;
  scopeId: string;
  embedderId: string;
  dim: number;
  /** Binary-quantized bit-vector words (`ceil(dim/32)` words). */
  binary: Uint32Array;
  /** Optional Int8 payload; decoded lazily on first stage-2 rescore. */
  int8?: Uint8Array | Int8Array;
}

export interface VectorIndexQuery {
  scopeId: string;
  embedderId: string;
  dim?: number;
  /** Optional filter restricting scan to only evidence or only belief vectors. */
  itemType?: VectorIndexItemType;
  vector: Float32Array;
  /** Maximum number of rescored hits returned. Defaults to `shortlistK`. */
  topK?: number;
  /** Stage-1 shortlist size. Defaults to `max(64, topK * 12)`. */
  shortlistK?: number;
  /** Minimum exact cosine to be returned. Defaults to 0. */
  minCosine?: number;
  /** Eligible count <= this gets all exact-scored; defaults to 0 (shortlist-only). */
  exactThreshold?: number;
  /** Optional per-item filter applied before shortlisting; defaults to all items. */
  isEligible?: (itemId: string) => boolean;
  /**
   * Batch resolver for exact Float32 vectors (typically one indexed SQLite
   * read for the whole shortlist). Missing entries fall back to Int8 cosine.
   */
  exactVectors?: (candidates: Array<{ itemType: VectorIndexItemType; itemId: string }>) => Map<
    string,
    Float32Array
  >;
}

export interface VectorIndexHit {
  itemType: VectorIndexItemType;
  itemId: string;
  /** Stage-1 Hamming distance. */
  distance: number;
  /** Stage-2 cosine (exact when available, Int8 otherwise). */
  score: number;
}

export interface VectorIndexSearchResult {
  hits: VectorIndexHit[];
  scanned: number;
  shortlisted: number;
  stage1Ms: number;
  stage2Ms: number;
  refused?: boolean;
}

export interface VectorIndexStats {
  partitions: number;
  vectors: number;
  /** Approximate resident bytes for binary codes only. */
  binaryBytes: number;
  slab?: VectorSlabStats;
}

export function vectorIndexKey(itemType: VectorIndexItemType, itemId: string): string {
  return `${itemType}:${itemId}`;
}

function compareItemIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

interface Slot {
  itemType: VectorIndexItemType;
  itemId: string;
}

class ScopePartition {
  readonly scopeId: string;
  readonly embedderId: string;
  readonly dim: number;
  readonly wordsPerVec: number;
  private bits: Uint32Array;
  private int8: Int8Array | null = null;
  private slots: Slot[] = [];
  private readonly slotOf = new Map<string, number>();
  private accountant?: VectorSlabAccountant;
  private defaultCategory: VectorSlabCategory = "binaryPartitions";
  private bitsToken?: VectorSlabReservationToken;
  private int8Token?: VectorSlabReservationToken;
  admitted = true;

  constructor(
    scopeId: string,
    embedderId: string,
    dim: number,
    accountant?: VectorSlabAccountant,
    category: VectorSlabCategory = "binaryPartitions",
  ) {
    this.scopeId = scopeId;
    this.embedderId = embedderId;
    this.dim = dim;
    this.wordsPerVec = Math.max(1, Math.ceil(dim / 32));
    this.accountant = accountant;
    this.defaultCategory = category;
    const initialBytes = 8 * this.wordsPerVec * 4;
    const token = accountant?.reserve({
      category,
      bytes: initialBytes,
      scopeId,
      label: "binary-partition-initial",
    });
    if (accountant && token === undefined) {
      this.admitted = false;
      this.bits = new Uint32Array(0);
      return;
    }
    this.bitsToken = token;
    this.bits = new Uint32Array(8 * this.wordsPerVec);
    if (token && accountant) accountant.bindBuffer(token, this.bits.buffer);
  }

  get size(): number {
    return this.slots.length;
  }

  get binaryBytes(): number {
    return this.slots.length * this.wordsPerVec * 4;
  }

  reservationTokens(): VectorSlabReservationToken[] {
    const out: VectorSlabReservationToken[] = [];
    if (this.bitsToken) out.push(this.bitsToken);
    if (this.int8Token) out.push(this.int8Token);
    return out;
  }

  reclassifyLive(accountant: VectorSlabAccountant): void {
    if (this.bitsToken) accountant.reclassify([this.bitsToken], "binaryPartitions");
    if (this.int8Token) accountant.reclassify([this.int8Token], "auxiliaryTypedArrays");
  }

  releaseReservations(): void {
    if (!this.accountant) return;
    if (this.bitsToken) this.accountant.release(this.bitsToken);
    if (this.int8Token) this.accountant.release(this.int8Token);
    this.bitsToken = undefined;
    this.int8Token = undefined;
  }

  adopt(accountant: VectorSlabAccountant, category: VectorSlabCategory): boolean {
    this.accountant = accountant;
    this.defaultCategory = category;
    if (this.bitsToken || !this.admitted) return this.admitted;
    const bitsBytes = this.bits.byteLength;
    const int8Bytes = this.int8 ? this.int8.byteLength : 0;
    const tokens = accountant.reserveMany([
      { category, bytes: bitsBytes, scopeId: this.scopeId, label: "binary-partition-adopt" },
      {
        category: int8Bytes > 0 ? "auxiliaryTypedArrays" : category,
        bytes: int8Bytes,
        scopeId: this.scopeId,
        label: "binary-partition-int8-adopt",
      },
    ]);
    if (tokens === undefined) {
      this.admitted = false;
      return false;
    }
    this.bitsToken = tokens[0];
    if (this.int8) this.int8Token = tokens[1];
    else accountant.release(tokens[1]);
    if (this.bitsToken) accountant.bindBuffer(this.bitsToken, this.bits.buffer);
    if (this.int8 && this.int8Token) accountant.bindBuffer(this.int8Token, this.int8.buffer);
    return true;
  }

  locate(itemId: string): number | undefined {
    return (
      this.slotOf.get(vectorIndexKey("evidence", itemId)) ??
      this.slotOf.get(vectorIndexKey("belief", itemId))
    );
  }

  private grow(minSlots: number): boolean {
    const current = this.bits.length / this.wordsPerVec;
    if (minSlots <= current) return true;
    let capacity = Math.max(8, current);
    while (capacity < minSlots) capacity *= 2;
    const nextBitsBytes = capacity * this.wordsPerVec * 4;
    const nextInt8Bytes = this.int8 ? capacity * this.dim : 0;
    const tokens = this.accountant?.reserveMany([
      {
        category: "compactionCopies",
        bytes: nextBitsBytes,
        scopeId: this.scopeId,
        label: "binary-partition-grow",
      },
      {
        category: "compactionCopies",
        bytes: nextInt8Bytes,
        scopeId: this.scopeId,
        label: "binary-partition-int8-grow",
      },
    ]);
    if (this.accountant && tokens === undefined) return false;
    let nextBits: Uint32Array;
    let nextInt8: Int8Array | null = null;
    try {
      nextBits = new Uint32Array(capacity * this.wordsPerVec);
      nextBits.set(this.bits);
      if (this.int8) {
        nextInt8 = new Int8Array(capacity * this.dim);
        nextInt8.set(this.int8);
      }
    } catch (error) {
      if (this.accountant && tokens) {
        for (const token of tokens) this.accountant.release(token);
      }
      throw error;
    }
    if (this.accountant) {
      this.accountant.release(this.bitsToken);
      this.accountant.release(this.int8Token);
    }
    this.bits = nextBits;
    this.int8 = nextInt8;
    this.bitsToken = tokens?.[0];
    this.int8Token = tokens?.[1] ?? undefined;
    if (this.accountant && this.bitsToken) {
      this.accountant.reclassify([this.bitsToken], this.defaultCategory);
      this.accountant.bindBuffer(this.bitsToken, this.bits.buffer);
    }
    if (this.accountant && this.int8Token) {
      if (nextInt8) {
        this.accountant.reclassify(
          [this.int8Token],
          this.defaultCategory === "stagingBuffers" ? "stagingBuffers" : "auxiliaryTypedArrays",
        );
        this.accountant.bindBuffer(this.int8Token, nextInt8.buffer);
      } else {
        this.accountant.release(this.int8Token);
        this.int8Token = undefined;
      }
    } else if (this.accountant && tokens?.[1] !== undefined) {
      this.accountant.release(tokens[1]);
    }
    return true;
  }

  upsert(row: VectorIndexRow): boolean {
    if (!this.admitted) return false;
    const key = vectorIndexKey(row.ownerType, row.ownerId);
    const existing = this.slotOf.get(key);
    let slot: number;
    if (existing !== undefined) {
      slot = existing;
      this.slots[slot] = { itemType: row.ownerType, itemId: row.ownerId };
    } else {
      if (!this.grow(this.slots.length + 1)) return false;
      slot = this.slots.length;
      this.slots.push({ itemType: row.ownerType, itemId: row.ownerId });
      this.slotOf.set(key, slot);
    }
    const words = this.wordsPerVec;
    const base = slot * words;
    for (let w = 0; w < words; w += 1) {
      this.bits[base + w] = row.binary[w] ?? 0;
    }
    if (row.int8) {
      if (!this.writeInt8(slot, row.int8)) {
        // Int8 is optional; binary row still exists.
      }
    } else if (this.int8) {
      // A replaced slot without Int8 must not keep stale bytes.
      this.int8.fill(0, slot * this.dim, (slot + 1) * this.dim);
    }
    return true;
  }

  private ensureInt8(): Int8Array | null {
    if (!this.int8) {
      const capacity = this.bits.length / this.wordsPerVec;
      const bytes = capacity * this.dim;
      const token = this.accountant?.reserve({
        category:
          this.defaultCategory === "stagingBuffers"
            ? "stagingBuffers"
            : "auxiliaryTypedArrays",
        bytes,
        scopeId: this.scopeId,
        label: "binary-partition-int8",
      });
      if (this.accountant && token === undefined) return null;
      this.int8 = new Int8Array(bytes);
      this.int8Token = token;
      if (token && this.accountant) this.accountant.bindBuffer(token, this.int8.buffer);
    }
    return this.int8;
  }

  private writeInt8(slot: number, source: Uint8Array | Int8Array): boolean {
    const target = this.ensureInt8();
    if (!target) return false;
    const offset = slot * this.dim;
    if (source instanceof Int8Array) {
      target.set(source.subarray(0, this.dim), offset);
      return true;
    }
    const decoded = bytesToInt8(source);
    target.set(decoded.subarray(0, this.dim), offset);
    return true;
  }

  private readInt8(slot: number): Int8Array | null {
    if (!this.int8) return null;
    const offset = slot * this.dim;
    return this.int8.subarray(offset, offset + this.dim);
  }

  remove(itemId: string): boolean {
    const keyEvidence = vectorIndexKey("evidence", itemId);
    const keyBelief = vectorIndexKey("belief", itemId);
    const key = this.slotOf.has(keyEvidence) ? keyEvidence : keyBelief;
    const slot = this.slotOf.get(key);
    if (slot === undefined) return false;
    const last = this.slots.length - 1;
    const words = this.wordsPerVec;
    if (slot !== last) {
      const moved = this.slots[last] as Slot;
      this.slots[slot] = moved;
      this.slotOf.set(vectorIndexKey(moved.itemType, moved.itemId), slot);
      this.bits.copyWithin(slot * words, last * words, (last + 1) * words);
      if (this.int8) {
        this.int8.copyWithin(slot * this.dim, last * this.dim, (last + 1) * this.dim);
      }
    }
    this.slots.pop();
    this.slotOf.delete(key);
    this.bits.fill(0, (this.slots.length) * words, (this.slots.length + 1) * words);
    if (this.int8) {
      this.int8.fill(0, this.slots.length * this.dim, (this.slots.length + 1) * this.dim);
    }
    return true;
  }

  clear(): void {
    this.slots = [];
    this.slotOf.clear();
    if (this.accountant) {
      this.accountant.release(this.bitsToken);
      this.accountant.release(this.int8Token);
      this.bitsToken = undefined;
      this.int8Token = undefined;
    }
    const initialBytes = 8 * this.wordsPerVec * 4;
    const token = this.accountant?.reserve({
      category: this.defaultCategory,
      bytes: initialBytes,
      scopeId: this.scopeId,
      label: "binary-partition-clear",
    });
    if (this.accountant && token === undefined) {
      this.admitted = false;
      this.bits = new Uint32Array(0);
      this.int8 = null;
      return;
    }
    this.bitsToken = token;
    this.bits = new Uint32Array(8 * this.wordsPerVec);
    if (token && this.accountant) this.accountant.bindBuffer(token, this.bits.buffer);
    this.int8 = null;
  }

  search(query: VectorIndexQuery): VectorIndexSearchResult {
    const startedAt = performance.now();
    const count = this.slots.length;
    if (count === 0) {
      return { hits: [], scanned: 0, shortlisted: 0, stage1Ms: 0, stage2Ms: 0 };
    }
    const words = this.wordsPerVec;
    const requestedShortlistK = Math.max(
      1,
      Math.min(count, Math.floor(query.shortlistK ?? Math.max(64, (query.topK ?? 8) * 12))),
    );
    const requestedExactThreshold =
      query.exactThreshold !== undefined && Number.isFinite(query.exactThreshold)
        ? Math.max(0, Math.floor(query.exactThreshold))
        : 0;
    const requestedHeapCap = Math.max(
      1,
      Math.min(count, Math.max(requestedShortlistK, requestedExactThreshold)),
    );
    const transientTokens = this.accountant?.reserveMany([
      {
        category: "auxiliaryTypedArrays",
        bytes: requestedHeapCap * 4 * 2,
        scopeId: this.scopeId,
        label: "vector-search-heap",
      },
      {
        category: "auxiliaryTypedArrays",
        bytes: words * 4,
        scopeId: this.scopeId,
        label: "vector-search-query-bits",
      },
      {
        category: "auxiliaryTypedArrays",
        bytes: this.int8 ? this.dim : 0,
        scopeId: this.scopeId,
        label: "vector-search-query-int8",
      },
    ]);
    if (this.accountant && transientTokens === undefined) {
      return {
        hits: [],
        scanned: 0,
        shortlisted: 0,
        stage1Ms: 0,
        stage2Ms: 0,
        refused: true,
      };
    }
    try {
    const queryBits = quantizeBinary(query.vector);
    const shortlistK = Math.max(1, Math.min(count, Math.floor(query.shortlistK ?? Math.max(64, (query.topK ?? 8) * 12))));
    const exactThreshold =
      query.exactThreshold !== undefined && Number.isFinite(query.exactThreshold)
        ? Math.max(0, Math.floor(query.exactThreshold))
        : 0;
    const heapCap = Math.max(1, Math.min(count, Math.max(shortlistK, exactThreshold)));
    const bits = this.bits;

    // Bounded max-heap over (Hamming distance, itemId): O(n log heapCap).
    // Smaller distance wins; equal distances keep smaller itemId first so a
    // boundary tie behaves like p61's deterministic shortlist regardless of
    // insertion/slot order. The heap root is always the worst kept candidate.
    const heapDistance = new Int32Array(heapCap);
    const heapSlot = new Int32Array(heapCap);
    let heapSize = 0;
    const compareSlots = (slotA: number, distanceA: number, slotB: number, distanceB: number): number =>
      distanceA - distanceB ||
      compareItemIds((this.slots[slotA] as Slot).itemId, (this.slots[slotB] as Slot).itemId);
    const compareHeap = (i: number, j: number): number =>
      compareSlots(
        heapSlot[i] as number,
        heapDistance[i] as number,
        heapSlot[j] as number,
        heapDistance[j] as number,
      );
    const push = (slot: number, distance: number): void => {
      if (heapSize < heapCap) {
        let i = heapSize;
        heapDistance[i] = distance;
        heapSlot[i] = slot;
        heapSize += 1;
        while (i > 0) {
          const parent = (i - 1) >> 1;
          if (compareHeap(i, parent) <= 0) break;
          const d = heapDistance[parent] as number;
          const s = heapSlot[parent] as number;
          heapDistance[parent] = heapDistance[i] as number;
          heapSlot[parent] = heapSlot[i] as number;
          heapDistance[i] = d;
          heapSlot[i] = s;
          i = parent;
        }
        return;
      }
      if (compareSlots(slot, distance, heapSlot[0] as number, heapDistance[0] as number) >= 0) return;
      heapDistance[0] = distance;
      heapSlot[0] = slot;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        if (left >= heapSize) break;
        const right = left + 1;
        let worst = left;
        if (right < heapSize && compareHeap(right, left) > 0) worst = right;
        if (compareHeap(worst, i) <= 0) break;
        const d = heapDistance[worst] as number;
        const s = heapSlot[worst] as number;
        heapDistance[worst] = heapDistance[i] as number;
        heapSlot[worst] = heapSlot[i] as number;
        heapDistance[i] = d;
        heapSlot[i] = s;
        i = worst;
      }
    };

    const filterType = query.itemType;
    const isEligible = query.isEligible;
    let eligibleCount = 0;
    for (let slot = 0; slot < count; slot += 1) {
      const meta = this.slots[slot] as Slot;
      if (filterType && meta.itemType !== filterType) continue;
      if (isEligible && !isEligible(meta.itemId)) continue;
      eligibleCount += 1;
      const base = slot * words;
      let distance = 0;
      for (let w = 0; w < words; w += 1) {
        distance += popcount32((bits[base + w] as number) ^ (queryBits[w] as number));
      }
      push(slot, distance);
    }

    const shortlisted: Array<{ slot: number; distance: number }> = [];
    for (let i = 0; i < heapSize; i += 1) {
      shortlisted.push({ slot: heapSlot[i] as number, distance: heapDistance[i] as number });
    }
    shortlisted.sort((a, b) => compareSlots(a.slot, a.distance, b.slot, b.distance));
    // <= threshold: exact-score all eligible; above: only shortlistK best.
    if (eligibleCount > exactThreshold && shortlisted.length > shortlistK) {
      shortlisted.length = shortlistK;
    }
    const stage1Ms = performance.now() - startedAt;

    const stage2Start = performance.now();
    const candidates = shortlisted.map((entry) => {
      const meta = this.slots[entry.slot] as Slot;
      return { itemType: meta.itemType, itemId: meta.itemId };
    });
    const exact = query.exactVectors ? query.exactVectors(candidates) : undefined;
    const queryInt8 = this.int8 ? quantizeInt8(query.vector) : null;
    const minCosine = query.minCosine ?? 0;
    const hits: VectorIndexHit[] = [];
    for (let i = 0; i < shortlisted.length; i += 1) {
      const entry = shortlisted[i] as { slot: number; distance: number };
      const meta = candidates[i] as { itemType: VectorIndexItemType; itemId: string };
      const exactVector = exact?.get(vectorIndexKey(meta.itemType, meta.itemId));
      let score = 0;
      if (exactVector && exactVector.length === query.vector.length) {
        score = cosineFloat32(query.vector, exactVector);
      } else {
        const cached = this.readInt8(entry.slot);
        if (cached && queryInt8) score = cosineInt8(queryInt8, cached);
      }
      if (score < minCosine) continue;
      hits.push({ ...meta, distance: entry.distance, score });
    }
    hits.sort((a, b) => b.score - a.score || compareItemIds(a.itemId, b.itemId));
    const topK = Math.max(1, query.topK ?? shortlistK);
    return {
      hits: hits.slice(0, topK),
      scanned: count,
      shortlisted: shortlisted.length,
      stage1Ms,
      stage2Ms: performance.now() - stage2Start,
    };
    } finally {
      this.accountant?.releaseMany(transientTokens);
    }
  }
}

/** Dense bit-vector cache partitioned by `(scopeId, embedderId, dim)`. */
export class InMemoryVectorIndex {
  private readonly partitions = new Map<string, ScopePartition>();
  private readonly ownerPartition = new Map<string, ScopePartition>();
  private accountant?: VectorSlabAccountant;
  private defaultCategory: VectorSlabCategory = "binaryPartitions";

  constructor(options: VectorSlabOptions = {}) {
    this.accountant = options.accountant;
    this.defaultCategory = options.defaultCategory ?? "binaryPartitions";
  }

  attachSlabAccountant(
    accountant: VectorSlabAccountant,
    category: VectorSlabCategory = "binaryPartitions",
  ): void {
    this.accountant = accountant;
    this.defaultCategory = category;
    for (const [key, partition] of this.partitions) {
      if (!partition.adopt(accountant, category)) {
        for (const [ownerId, ownerPart] of this.ownerPartition) {
          if (ownerPart === partition) this.ownerPartition.delete(ownerId);
        }
        this.partitions.delete(key);
      }
    }
  }

  private partitionKey(scopeId: string, embedderId: string, dim: number): string {
    return `${scopeId}\u0000${embedderId}\u0000${dim}`;
  }

  private ownerKey(ownerId: string): string {
    return ownerId;
  }

  upsert(row: VectorIndexRow): boolean {
    if (!row.ownerId) return false;
    const key = this.partitionKey(row.scopeId, row.embedderId, row.dim);
    let partition = this.partitions.get(key);
    let created = false;
    if (!partition) {
      partition = new ScopePartition(
        row.scopeId,
        row.embedderId,
        row.dim,
        this.accountant,
        this.defaultCategory,
      );
      if (!partition.admitted) return false;
      this.partitions.set(key, partition);
      created = true;
    }
    const previous = this.ownerPartition.get(this.ownerKey(row.ownerId));
    if (previous && previous !== partition) previous.remove(row.ownerId);
    const accepted = partition.upsert(row);
    if (!accepted) {
      if (created && partition.size === 0) {
        this.partitions.delete(key);
        partition.releaseReservations();
      }
      return false;
    }
    this.ownerPartition.set(this.ownerKey(row.ownerId), partition);
    if (this.accountant) this.accountant.touchScope(row.scopeId);
    return true;
  }

  /** Evicts an evidence/belief vector immediately (no tombstones, no delay). */
  remove(ownerId: string): boolean {
    const partition = this.ownerPartition.get(this.ownerKey(ownerId));
    if (!partition) return false;
    const removed = partition.remove(ownerId);
    if (removed) {
      this.ownerPartition.delete(this.ownerKey(ownerId));
      if (this.accountant) this.accountant.touchScope(partition.scopeId);
    }
    return removed;
  }

  /**
   * Atomically replaces `scopeId` with a staged index's partitions/owner refs
   * by reference transfer (no per-vector copy). Other scopes are preserved;
   * staged entries for other scopes remain in `staged`. Same-instance is a no-op.
   */
  replaceScope(
    scopeId: string,
    staged: InMemoryVectorIndex,
    fence?: () => boolean,
  ): boolean {
    if (!scopeId || staged === this) return false;
    if (fence !== undefined && !fence()) return false;
    this.clear(scopeId);
    for (const [key, partition] of staged.partitions) {
      if (partition.scopeId !== scopeId) continue;
      staged.partitions.delete(key);
      if (this.accountant) {
        partition.reclassifyLive(this.accountant);
      }
      this.partitions.set(key, partition);
    }
    for (const [ownerId, partition] of staged.ownerPartition) {
      if (partition.scopeId !== scopeId) continue;
      staged.ownerPartition.delete(ownerId);
      const previous = this.ownerPartition.get(ownerId);
      if (previous && previous !== partition) previous.remove(ownerId);
      this.ownerPartition.set(ownerId, partition);
    }
    if (this.accountant) this.accountant.touchScope(scopeId);
    return true;
  }

  clear(scopeId?: string): void {
    if (!scopeId) {
      for (const partition of this.partitions.values()) partition.releaseReservations();
      this.partitions.clear();
      this.ownerPartition.clear();
      return;
    }
    for (const [key, partition] of this.partitions) {
      if (partition.scopeId === scopeId) {
        partition.releaseReservations();
        this.partitions.delete(key);
      }
    }
    for (const [ownerId, partition] of this.ownerPartition) {
      if (partition.scopeId === scopeId) this.ownerPartition.delete(ownerId);
    }
  }

  size(scopeId?: string, embedderId?: string): number {
    let total = 0;
    for (const partition of this.partitions.values()) {
      if (scopeId && partition.scopeId !== scopeId) continue;
      if (embedderId && partition.embedderId !== embedderId) continue;
      total += partition.size;
    }
    return total;
  }

  has(ownerId: string): boolean {
    return this.ownerPartition.has(this.ownerKey(ownerId));
  }

  stats(): VectorIndexStats {
    let vectors = 0;
    let binaryBytes = 0;
    for (const partition of this.partitions.values()) {
      vectors += partition.size;
      binaryBytes += partition.binaryBytes;
    }
    return {
      partitions: this.partitions.size,
      vectors,
      binaryBytes,
      ...(this.accountant ? { slab: this.accountant.snapshot() } : {}),
    };
  }

  search(query: VectorIndexQuery): VectorIndexSearchResult {
    const dim = query.dim ?? query.vector.length;
    const partition = this.partitions.get(this.partitionKey(query.scopeId, query.embedderId, dim));
    if (!partition) {
      return { hits: [], scanned: 0, shortlisted: 0, stage1Ms: 0, stage2Ms: 0 };
    }
    if (this.accountant) this.accountant.touchScope(query.scopeId);
    return partition.search(query);
  }
}
