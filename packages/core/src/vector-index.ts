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
}

export interface VectorIndexStats {
  partitions: number;
  vectors: number;
  /** Approximate resident bytes for binary codes only. */
  binaryBytes: number;
}

export function vectorIndexKey(itemType: VectorIndexItemType, itemId: string): string {
  return `${itemType}:${itemId}`;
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

  constructor(scopeId: string, embedderId: string, dim: number) {
    this.scopeId = scopeId;
    this.embedderId = embedderId;
    this.dim = dim;
    this.wordsPerVec = Math.max(1, Math.ceil(dim / 32));
    this.bits = new Uint32Array(8 * this.wordsPerVec);
  }

  get size(): number {
    return this.slots.length;
  }

  get binaryBytes(): number {
    return this.slots.length * this.wordsPerVec * 4;
  }

  locate(itemId: string): number | undefined {
    return (
      this.slotOf.get(vectorIndexKey("evidence", itemId)) ??
      this.slotOf.get(vectorIndexKey("belief", itemId))
    );
  }

  private grow(minSlots: number): void {
    const current = this.bits.length / this.wordsPerVec;
    if (minSlots <= current) return;
    let capacity = Math.max(8, current);
    while (capacity < minSlots) capacity *= 2;
    const nextBits = new Uint32Array(capacity * this.wordsPerVec);
    nextBits.set(this.bits);
    this.bits = nextBits;
    if (this.int8) {
      const nextInt8 = new Int8Array(capacity * this.dim);
      nextInt8.set(this.int8);
      this.int8 = nextInt8;
    }
  }

  upsert(row: VectorIndexRow): void {
    const key = vectorIndexKey(row.ownerType, row.ownerId);
    const existing = this.slotOf.get(key);
    let slot: number;
    if (existing !== undefined) {
      slot = existing;
      this.slots[slot] = { itemType: row.ownerType, itemId: row.ownerId };
    } else {
      this.grow(this.slots.length + 1);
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
      this.writeInt8(slot, row.int8);
    } else if (this.int8) {
      // A replaced slot without Int8 must not keep stale bytes.
      this.int8.fill(0, slot * this.dim, (slot + 1) * this.dim);
    }
  }

  private ensureInt8(): Int8Array {
    if (!this.int8) {
      this.int8 = new Int8Array(this.bits.length / this.wordsPerVec * this.dim);
    }
    return this.int8;
  }

  private writeInt8(slot: number, source: Uint8Array | Int8Array): void {
    const target = this.ensureInt8();
    const offset = slot * this.dim;
    if (source instanceof Int8Array) {
      target.set(source.subarray(0, this.dim), offset);
      return;
    }
    const decoded = bytesToInt8(source);
    target.set(decoded.subarray(0, this.dim), offset);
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
    this.bits = new Uint32Array(8 * this.wordsPerVec);
    this.int8 = null;
  }

  search(query: VectorIndexQuery): VectorIndexSearchResult {
    const startedAt = performance.now();
    const count = this.slots.length;
    if (count === 0) {
      return { hits: [], scanned: 0, shortlisted: 0, stage1Ms: 0, stage2Ms: 0 };
    }
    const words = this.wordsPerVec;
    const queryBits = quantizeBinary(query.vector);
    const shortlistK = Math.max(1, Math.min(count, query.shortlistK ?? Math.max(64, (query.topK ?? 8) * 12)));
    const bits = this.bits;

    // Bounded max-heap over Hamming distance: O(n log shortlistK).
    const heapDistance = new Int32Array(shortlistK);
    const heapSlot = new Int32Array(shortlistK);
    let heapSize = 0;
    const push = (slot: number, distance: number): void => {
      if (heapSize < shortlistK) {
        let i = heapSize;
        heapDistance[i] = distance;
        heapSlot[i] = slot;
        heapSize += 1;
        while (i > 0) {
          const parent = (i - 1) >> 1;
          if ((heapDistance[parent] as number) >= (heapDistance[i] as number)) break;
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
      if (distance >= (heapDistance[0] as number)) return;
      heapDistance[0] = distance;
      heapSlot[0] = slot;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1;
        if (left >= heapSize) break;
        const right = left + 1;
        let largest = left;
        if (right < heapSize && (heapDistance[right] as number) > (heapDistance[left] as number)) {
          largest = right;
        }
        if ((heapDistance[largest] as number) <= (heapDistance[i] as number)) break;
        const d = heapDistance[largest] as number;
        const s = heapSlot[largest] as number;
        heapDistance[largest] = heapDistance[i] as number;
        heapSlot[largest] = heapSlot[i] as number;
        heapDistance[i] = d;
        heapSlot[i] = s;
        i = largest;
      }
    };

    const filterType = query.itemType;
    for (let slot = 0; slot < count; slot += 1) {
      if (filterType && this.slots[slot]?.itemType !== filterType) continue;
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
    shortlisted.sort((a, b) => a.distance - b.distance || a.slot - b.slot);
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
    hits.sort((a, b) => b.score - a.score || (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
    const topK = Math.max(1, query.topK ?? shortlistK);
    return {
      hits: hits.slice(0, topK),
      scanned: count,
      shortlisted: shortlisted.length,
      stage1Ms,
      stage2Ms: performance.now() - stage2Start,
    };
  }
}

/** Dense bit-vector cache partitioned by `(scopeId, embedderId, dim)`. */
export class InMemoryVectorIndex {
  private readonly partitions = new Map<string, ScopePartition>();
  private readonly ownerPartition = new Map<string, ScopePartition>();

  private partitionKey(scopeId: string, embedderId: string, dim: number): string {
    return `${scopeId}\u0000${embedderId}\u0000${dim}`;
  }

  private ownerKey(ownerId: string): string {
    return ownerId;
  }

  upsert(row: VectorIndexRow): void {
    if (!row.ownerId) return;
    const key = this.partitionKey(row.scopeId, row.embedderId, row.dim);
    let partition = this.partitions.get(key);
    if (!partition) {
      partition = new ScopePartition(row.scopeId, row.embedderId, row.dim);
      this.partitions.set(key, partition);
    }
    const previous = this.ownerPartition.get(this.ownerKey(row.ownerId));
    if (previous && previous !== partition) previous.remove(row.ownerId);
    partition.upsert(row);
    this.ownerPartition.set(this.ownerKey(row.ownerId), partition);
  }

  /** Evicts an evidence/belief vector immediately (no tombstones, no delay). */
  remove(ownerId: string): boolean {
    const partition = this.ownerPartition.get(this.ownerKey(ownerId));
    if (!partition) return false;
    const removed = partition.remove(ownerId);
    if (removed) this.ownerPartition.delete(this.ownerKey(ownerId));
    return removed;
  }

  clear(scopeId?: string): void {
    if (!scopeId) {
      this.partitions.clear();
      this.ownerPartition.clear();
      return;
    }
    for (const [key, partition] of [...this.partitions]) {
      if (partition.scopeId !== scopeId) continue;
      this.partitions.delete(key);
    }
    for (const [ownerId, partition] of [...this.ownerPartition]) {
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
    return { partitions: this.partitions.size, vectors, binaryBytes };
  }

  search(query: VectorIndexQuery): VectorIndexSearchResult {
    const dim = query.dim ?? query.vector.length;
    const partition = this.partitions.get(this.partitionKey(query.scopeId, query.embedderId, dim));
    if (!partition) {
      return { hits: [], scanned: 0, shortlisted: 0, stage1Ms: 0, stage2Ms: 0 };
    }
    return partition.search(query);
  }
}
