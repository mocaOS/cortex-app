/**
 * Wave 61 (Spec 24 §8) — bounded two-stage candidate shortlisting and batched,
 * deduplicated rerank execution.
 *
 * Three pure, deterministic seams:
 *
 *  - {@link twoStageScopedVectorSearch}: resolve and filter the caller's
 *    authorized scopes *before* top-k (OB-12 / OB-17), run a bounded popcount
 *    Hamming shortlist over binary-quantized vectors, then exact-score only the
 *    shortlist with Float32 cosine. Below `exactThreshold` (or when the
 *    shortlist already covers every authorized candidate) it falls back to a
 *    brute-force exact scan, so small scopes lose zero recall. Ties always break
 *    `(score DESC, id ASC)` with `scopeId ASC` as a final total-order stabilizer.
 *  - {@link batchRerankCandidates}: deduplicates identical
 *    `(queryHash, passageHash)` pairs, packs unique passages into minimal
 *    batches bounded by `maxBatchSize`, honors an `AbortSignal`, restores exact
 *    input-candidate alignment and reports batch count + wall milliseconds.
 *  - {@link measureShortlistRecallVsExact}: exactness audit comparing the
 *    two-stage top-k against a brute-force exact scan (recall@k, missed support
 *    and max rank drift).
 *
 * Pure in-memory helpers: no database, network, ambient randomness or mutable
 * module state. The vector index is a snapshot built once by the caller.
 */

import { sha256Hex } from "./crypto.ts";
import { popcount32, quantizeBinary } from "./embedder.ts";
import type { Reranker, RerankResult } from "./reranker.ts";
import { ALL_SCOPES_WILDCARD, CortexError } from "./types.ts";

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_SHORTLIST_TOP_K = 10;
export const DEFAULT_SHORTLIST_CAP_FLOOR = 64;
export const DEFAULT_SHORTLIST_CAP_MULTIPLIER = 12;
/** Authorized candidate counts at or below this exact-scan without a shortlist. */
export const DEFAULT_EXACT_SCAN_THRESHOLD = 256;
export const DEFAULT_MAX_RERANK_BATCH_SIZE = 32;

// ---------------------------------------------------------------------------
// Scoped vector index
// ---------------------------------------------------------------------------

export type ShortlistItemType = "evidence" | "belief";

export interface ScopedVectorRecord {
  /** Stable candidate id; id ASC is the tie-break for equal exact scores. */
  id: string;
  scopeId: string;
  itemType?: ShortlistItemType;
  /** Exact Float32 embedding; authoritative for exact scoring. */
  vector: Float32Array;
  /** Optional precomputed binary bits; derived from `vector` when absent. */
  binary?: Uint32Array;
}

interface IndexedVectorRecord {
  readonly id: string;
  readonly scopeId: string;
  readonly itemType: ShortlistItemType | undefined;
  readonly vector: Float32Array;
  readonly binary: Uint32Array;
  readonly normSq: number;
  readonly dim: number;
}

function squaredNorm(vector: Float32Array): number {
  let norm = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const value = vector[i] as number;
    norm += value * value;
  }
  return norm;
}

/**
 * Snapshot index partitioned by `scopeId`.
 *
 * Scope filtering happens inside {@link eligibleCandidates} before any scan,
 * so unauthorized scopes never consume shortlist or top-k slots. Storage keeps
 * a copied Float32 vector, its sign-bit binary code and its squared norm
 * (computed in the same loop order as `cosineFloat32`, so exact scores are
 * bit-identical to the brute-force control).
 */
export class ScopedVectorIndex {
  private readonly buckets = new Map<string, IndexedVectorRecord[]>();
  private total = 0;

  constructor(records: Iterable<ScopedVectorRecord> = []) {
    const list = Array.isArray(records) ? records : [...records];
    if (list.length === 0) return;
    // Fast contiguous slab allocation when all records share one dimension:
    // eliminates tens of thousands of individual ArrayBuffer headers (~8x less native RSS).
    const firstDim = list[0]!.vector.length;
    let uniformDim = firstDim > 0;
    for (let i = 1; i < list.length && uniformDim; i += 1) {
      if (list[i]!.vector.length !== firstDim) uniformDim = false;
    }
    if (uniformDim) {
      const words = Math.ceil(firstDim / 32);
      const vectorSlab = new Float32Array(list.length * firstDim);
      const binarySlab = new Uint32Array(list.length * words);
      for (let i = 0; i < list.length; i += 1) {
        const record = list[i]!;
        if (typeof record.id !== "string" || record.id.length === 0) {
          throw new Error("ScopedVectorIndex: record id must be a non-empty string");
        }
        if (typeof record.scopeId !== "string" || record.scopeId.length === 0) {
          throw new Error("ScopedVectorIndex: record scopeId must be a non-empty string");
        }
        const vOff = i * firstDim;
        const bOff = i * words;
        const vector = vectorSlab.subarray(vOff, vOff + firstDim);
        vector.set(record.vector);
        const binary = binarySlab.subarray(bOff, bOff + words);
        if (record.binary !== undefined && record.binary.length === words) {
          binary.set(record.binary);
        } else {
          binary.set(quantizeBinary(vector));
        }
        let bucket = this.buckets.get(record.scopeId);
        if (!bucket) {
          bucket = [];
          this.buckets.set(record.scopeId, bucket);
        }
        bucket.push({
          id: record.id,
          scopeId: record.scopeId,
          itemType: record.itemType,
          vector,
          binary,
          normSq: squaredNorm(vector),
          dim: firstDim,
        });
        this.total += 1;
      }
      return;
    }
    for (const record of list) this.add(record);
  }

  get size(): number {
    return this.total;
  }

  get scopeCount(): number {
    return this.buckets.size;
  }

  scopeSize(scopeId: string): number {
    return this.buckets.get(scopeId)?.length ?? 0;
  }

  add(record: ScopedVectorRecord): void {
    if (typeof record.id !== "string" || record.id.length === 0) {
      throw new Error("ScopedVectorIndex: record id must be a non-empty string");
    }
    if (typeof record.scopeId !== "string" || record.scopeId.length === 0) {
      throw new Error("ScopedVectorIndex: record scopeId must be a non-empty string");
    }
    const vector = new Float32Array(record.vector);
    const dim = vector.length;
    const words = Math.ceil(dim / 32);
    const binary =
      record.binary !== undefined && record.binary.length === words
        ? new Uint32Array(record.binary)
        : quantizeBinary(vector);
    const entry: IndexedVectorRecord = {
      id: record.id,
      scopeId: record.scopeId,
      itemType: record.itemType,
      vector,
      binary,
      normSq: squaredNorm(vector),
      dim,
    };
    let bucket = this.buckets.get(record.scopeId);
    if (!bucket) {
      bucket = [];
      this.buckets.set(record.scopeId, bucket);
    }
    bucket.push(entry);
    this.total += 1;
  }

  /** Authorized, dimension-matching, optionally item-type-filtered candidates. */
  eligibleCandidates(
    targetScopes: readonly string[],
    dim: number,
    itemType: ShortlistItemType | undefined,
  ): IndexedVectorRecord[] {
    const candidates: IndexedVectorRecord[] = [];
    for (const scopeId of targetScopes) {
      const bucket = this.buckets.get(scopeId);
      if (!bucket) continue;
      for (const record of bucket) {
        if (record.dim !== dim) continue;
        if (itemType !== undefined && record.itemType !== itemType) continue;
        candidates.push(record);
      }
    }
    return candidates;
  }
}

/** Build a scoped snapshot index from records. */
export function buildScopedVectorIndex(
  records: Iterable<ScopedVectorRecord>,
): ScopedVectorIndex {
  return new ScopedVectorIndex(records);
}

export interface TwoStageScopedVectorSearchQuery {
  /**
   * Caller's authorized scope allowlist (concrete scope ids). Empty means the
   * caller is authorized for no scope and therefore sees zero hits.
   */
  authorizedScopes: readonly string[];
  /**
   * Requested scope subset. Omitted or `"*"` targets every authorized scope, an
   * explicit list must be non-empty and a subset of `authorizedScopes`; any
   * unauthorized explicit scope fails closed with `scope_forbidden` (OB-17).
   */
  scopeIds?: readonly string[] | typeof ALL_SCOPES_WILDCARD;
  vector: Float32Array;
  /** Number of hits returned. Defaults to 10, minimum 1. */
  topK?: number;
  /** Binary Hamming shortlist cap. Defaults to `max(64, topK * 12)`. */
  shortlistCap?: number;
  /**
   * When the number of authorized eligible candidates is at or below this
   * threshold, skip the binary shortlist and exact-scan every candidate so
   * small scopes have zero approximation loss. Defaults to 256.
   */
  exactThreshold?: number;
  /** Minimum exact cosine required to return a hit. Defaults to 0. */
  minScore?: number;
  /** Optional filter restricting the scan to evidence or only belief rows. */
  itemType?: ShortlistItemType;
}

export interface ScopedVectorHit {
  id: string;
  scopeId: string;
  itemType?: ShortlistItemType;
  /** Exact Float32 cosine in `[-1, 1]` (finite; 0 for zero vectors). */
  score: number;
  /** Stage-1 Hamming distance; `null` when produced by an exact scan. */
  hammingDistance: number | null;
  /** Which stage produced the exact score. */
  rescoreSource: "binary_shortlist" | "exact_scan";
}

export interface TwoStageScopedSearchResult {
  hits: ScopedVectorHit[];
  /** Eligible authorized candidates scanned by stage 1. */
  scanned: number;
  /** Candidates passed to exact stage-2 rescoring (equals `exactScored`). */
  shortlisted: number;
  /** Candidates whose exact Float32 cosine was computed. */
  exactScored: number;
  /** True when every authorized candidate was exact-scored (no approximation). */
  usedExactFallback: boolean;
  /** Resolved target scopes after allowlist clipping. */
  targetScopes: string[];
  shortlistCap: number;
  exactThreshold: number;
  stage1Ms: number;
  stage2Ms: number;
  totalMs: number;
}

function normaliseTopK(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_SHORTLIST_TOP_K;
  return Math.max(1, Math.floor(value));
}

function normaliseShortlistCap(value: number | undefined, topK: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return Math.max(
      DEFAULT_SHORTLIST_CAP_FLOOR,
      topK * DEFAULT_SHORTLIST_CAP_MULTIPLIER,
    );
  }
  return Math.max(1, Math.floor(value));
}

function normaliseExactThreshold(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_EXACT_SCAN_THRESHOLD;
  }
  return Math.max(0, Math.floor(value));
}

function normaliseMinScore(value: number | undefined): number {
  if (value === undefined || Number.isNaN(value)) return 0;
  return value;
}

/**
 * Resolve target scopes strictly inside the authorized allowlist.
 *
 * Wildcards clip to the allowlist (never expand it); explicit unauthorized
 * scopes fail closed before any candidate is scanned (OB-17).
 */
function resolveTargetScopes(
  authorizedScopes: readonly string[],
  requestedScopes: readonly string[] | typeof ALL_SCOPES_WILDCARD | undefined,
): string[] {
  const authorized = new Set<string>();
  for (const scopeId of authorizedScopes) {
    if (typeof scopeId !== "string" || scopeId.length === 0) {
      throw new CortexError(
        "invalid_request",
        "authorizedScopes entries must be non-empty strings",
      );
    }
    authorized.add(scopeId);
  }
  if (requestedScopes === undefined || requestedScopes === ALL_SCOPES_WILDCARD) {
    return [...authorized];
  }
  if (requestedScopes.length === 0) {
    throw new CortexError("invalid_request", "scopeIds must not be an empty array");
  }
  let wildcardCount = 0;
  for (const scopeId of requestedScopes) {
    if (scopeId === ALL_SCOPES_WILDCARD) wildcardCount += 1;
  }
  if (wildcardCount > 0) {
    if (requestedScopes.length !== 1) {
      throw new CortexError(
        "invalid_request",
        'a wildcard scopeIds array must be exactly ["*"]',
      );
    }
    return [...authorized];
  }
  const targets: string[] = [];
  const seen = new Set<string>();
  for (const scopeId of requestedScopes) {
    if (typeof scopeId !== "string" || scopeId.length === 0) {
      throw new CortexError(
        "invalid_request",
        "scopeIds entries must be non-empty strings",
      );
    }
    if (seen.has(scopeId)) continue;
    seen.add(scopeId);
    if (!authorized.has(scopeId)) {
      throw new CortexError(
        "scope_forbidden",
        `scope ${scopeId} is not authorized`,
        { scopeId },
      );
    }
    targets.push(scopeId);
  }
  return targets;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Exact Float32 cosine using the record's precomputed squared norm. */
function exactCosineScore(
  query: Float32Array,
  queryNormSq: number,
  record: IndexedVectorRecord,
): number {
  const vector = record.vector;
  let dot = 0;
  for (let i = 0; i < query.length; i += 1) {
    dot += (query[i] as number) * (vector[i] as number);
  }
  if (queryNormSq === 0 || record.normSq === 0) return 0;
  const score = dot / Math.sqrt(queryNormSq * record.normSq);
  return Number.isFinite(score) ? score : 0;
}

function compareHits(a: ScopedVectorHit, b: ScopedVectorHit): number {
  return (
    b.score - a.score ||
    compareStrings(a.id, b.id) ||
    compareStrings(a.scopeId, b.scopeId)
  );
}

function makeHit(
  record: IndexedVectorRecord,
  score: number,
  hammingDistance: number | null,
  rescoreSource: "binary_shortlist" | "exact_scan",
): ScopedVectorHit {
  const hit: ScopedVectorHit = {
    id: record.id,
    scopeId: record.scopeId,
    score,
    hammingDistance,
    rescoreSource,
  };
  if (record.itemType !== undefined) hit.itemType = record.itemType;
  return hit;
}

// ---------------------------------------------------------------------------
// Stage 1: bounded deterministic Hamming shortlist heap
// ---------------------------------------------------------------------------

interface ShortlistEntry {
  readonly record: IndexedVectorRecord;
  readonly distance: number;
}

/**
 * Ordering for the bounded shortlist: smaller Hamming distance is better; ties
 * break by id ASC then scopeId ASC. A positive result means `a` is worse.
 */
function compareShortlistEntries(a: ShortlistEntry, b: ShortlistEntry): number {
  return (
    a.distance - b.distance ||
    compareStrings(a.record.id, b.record.id) ||
    compareStrings(a.record.scopeId, b.record.scopeId)
  );
}

/** Max-heap whose root is the worst kept candidate. */
function shortlistConsider(
  heap: ShortlistEntry[],
  entry: ShortlistEntry,
  cap: number,
): void {
  if (heap.length < cap) {
    heap.push(entry);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      const parentEntry = heap[parent] as ShortlistEntry;
      const current = heap[index] as ShortlistEntry;
      if (compareShortlistEntries(parentEntry, current) >= 0) break;
      heap[parent] = current;
      heap[index] = parentEntry;
      index = parent;
    }
    return;
  }
  const root = heap[0] as ShortlistEntry;
  if (compareShortlistEntries(entry, root) >= 0) return;
  heap[0] = entry;
  let index = 0;
  for (;;) {
    const left = index * 2 + 1;
    if (left >= heap.length) break;
    const right = left + 1;
    let worstIndex = left;
    if (
      right < heap.length &&
      compareShortlistEntries(
        heap[right] as ShortlistEntry,
        heap[left] as ShortlistEntry,
      ) > 0
    ) {
      worstIndex = right;
    }
    const worst = heap[worstIndex] as ShortlistEntry;
    const current = heap[index] as ShortlistEntry;
    if (compareShortlistEntries(worst, current) <= 0) break;
    heap[worstIndex] = current;
    heap[index] = worst;
    index = worstIndex;
  }
}

// ---------------------------------------------------------------------------
// Two-stage scoped search + brute-force exact control
// ---------------------------------------------------------------------------

/**
 * Bounded two-stage scoped vector search.
 *
 * 1. Resolve requested scopes inside `authorizedScopes` and filter candidates
 *    before top-k (OB-12 / OB-17).
 * 2. If authorized eligible count <= `exactThreshold` (or the shortlist cap
 *    already covers every candidate), exact-scan all candidates — zero
 *    approximation loss on small scopes.
 * 3. Otherwise compute popcount Hamming distances over binary-quantized bits
 *    and keep at most `shortlistCap` candidates in a deterministic heap.
 * 4. Exact-score only the shortlist with Float32 cosine and return top-k sorted
 *    by `(score DESC, id ASC, scopeId ASC)`.
 */
export function twoStageScopedVectorSearch(
  index: ScopedVectorIndex,
  query: TwoStageScopedVectorSearchQuery,
): TwoStageScopedSearchResult {
  const startedAt = performance.now();
  const targetScopes = resolveTargetScopes(query.authorizedScopes, query.scopeIds);
  const topK = normaliseTopK(query.topK);
  const shortlistCap = normaliseShortlistCap(query.shortlistCap, topK);
  const exactThreshold = normaliseExactThreshold(query.exactThreshold);
  const minScore = normaliseMinScore(query.minScore);
  const queryVector = query.vector;
  const queryNormSq = squaredNorm(queryVector);
  const eligible = index.eligibleCandidates(
    targetScopes,
    queryVector.length,
    query.itemType,
  );
  const scanned = eligible.length;

  if (scanned === 0) {
    const totalMs = performance.now() - startedAt;
    return {
      hits: [],
      scanned: 0,
      shortlisted: 0,
      exactScored: 0,
      usedExactFallback: true,
      targetScopes,
      shortlistCap,
      exactThreshold,
      stage1Ms: totalMs,
      stage2Ms: 0,
      totalMs,
    };
  }

  const usedExactFallback =
    scanned <= exactThreshold || scanned <= shortlistCap;
  let stage1Ms: number;
  let shortlisted: number;
  let scored: Array<{ record: IndexedVectorRecord; hammingDistance: number | null }>;

  if (usedExactFallback) {
    stage1Ms = performance.now() - startedAt;
    shortlisted = eligible.length;
    scored = eligible.map((record) => ({ record, hammingDistance: null }));
  } else {
    const queryBits = quantizeBinary(queryVector);
    const words = queryBits.length;
    const heap: ShortlistEntry[] = [];
    for (const record of eligible) {
      let distance = 0;
      for (let w = 0; w < words; w += 1) {
        distance += popcount32(
          (record.binary[w] as number) ^ (queryBits[w] as number),
        );
      }
      shortlistConsider(heap, { record, distance }, shortlistCap);
    }
    stage1Ms = performance.now() - startedAt;
    shortlisted = heap.length;
    scored = heap.map((entry) => ({
      record: entry.record,
      hammingDistance: entry.distance,
    }));
  }

  const stage2Start = performance.now();
  const hits: ScopedVectorHit[] = [];
  for (const entry of scored) {
    const score = exactCosineScore(queryVector, queryNormSq, entry.record);
    if (score < minScore) continue;
    hits.push(
      makeHit(
        entry.record,
        score,
        entry.hammingDistance,
        usedExactFallback ? "exact_scan" : "binary_shortlist",
      ),
    );
  }
  hits.sort(compareHits);
  const topHits = hits.slice(0, topK);
  const stage2Ms = performance.now() - stage2Start;
  const totalMs = performance.now() - startedAt;
  return {
    hits: topHits,
    scanned,
    shortlisted,
    exactScored: scored.length,
    usedExactFallback,
    targetScopes,
    shortlistCap,
    exactThreshold,
    stage1Ms,
    stage2Ms,
    totalMs,
  };
}

/**
 * Brute-force exact control: filter authorized scopes, then compute exact
 * Float32 cosine for every eligible candidate (ignores `shortlistCap` and
 * `exactThreshold`). Used by {@link measureShortlistRecallVsExact} and tests.
 */
export function exactScopedVectorSearch(
  index: ScopedVectorIndex,
  query: TwoStageScopedVectorSearchQuery,
): TwoStageScopedSearchResult {
  const startedAt = performance.now();
  const targetScopes = resolveTargetScopes(query.authorizedScopes, query.scopeIds);
  const topK = normaliseTopK(query.topK);
  const shortlistCap = normaliseShortlistCap(query.shortlistCap, topK);
  const exactThreshold = normaliseExactThreshold(query.exactThreshold);
  const minScore = normaliseMinScore(query.minScore);
  const queryVector = query.vector;
  const queryNormSq = squaredNorm(queryVector);
  const eligible = index.eligibleCandidates(
    targetScopes,
    queryVector.length,
    query.itemType,
  );
  const stage1Ms = performance.now() - startedAt;
  const stage2Start = performance.now();
  const hits: ScopedVectorHit[] = [];
  for (const record of eligible) {
    const score = exactCosineScore(queryVector, queryNormSq, record);
    if (score < minScore) continue;
    hits.push(makeHit(record, score, null, "exact_scan"));
  }
  hits.sort(compareHits);
  const topHits = hits.slice(0, topK);
  const stage2Ms = performance.now() - stage2Start;
  const totalMs = performance.now() - startedAt;
  return {
    hits: topHits,
    scanned: eligible.length,
    shortlisted: eligible.length,
    exactScored: eligible.length,
    usedExactFallback: true,
    targetScopes,
    shortlistCap,
    exactThreshold,
    stage1Ms,
    stage2Ms,
    totalMs,
  };
}

/** Stable scoped identity for comparing hits across two searches. */
export function scopedVectorHitKey(
  hit: Pick<ScopedVectorHit, "scopeId" | "id">,
): string {
  return `${hit.scopeId}:${hit.id}`;
}

export interface ShortlistExactnessAuditOptions {
  /** Override the recall cutoff k (both runs use the same topK). */
  k?: number;
  /** Override the two-stage shortlist cap for this audit. */
  shortlistCap?: number;
  /** Override the exact fallback threshold for this audit. */
  exactThreshold?: number;
}

export interface ShortlistRecallAudit {
  /** Recall cutoff k. */
  k: number;
  exactCount: number;
  shortlistCount: number;
  overlapCount: number;
  /** Fraction of exact top-k recovered by the two-stage top-k (1 when exact is empty). */
  recallAtK: number;
  /** Fraction of exact top-k missed by the two-stage top-k. */
  missedSupport: number;
  /**
   * Largest absolute rank drift over exact top-k items. An item missing from
   * the two-stage top-k is assigned rank `k + 1`, so missing support can never
   * hide behind a zero drift.
   */
  maxRankDrift: number;
  /** Scoped keys (`scopeId:id`) of exact top-k items missing from the shortlist top-k. */
  missedKeys: string[];
  /** True when the two-stage run used the exact fallback (no approximation). */
  usedExactFallback: boolean;
  /** Candidates exact-scored by the two-stage run. */
  shortlistExactScored: number;
  /** Candidates exact-scored by the brute-force control. */
  exactScored: number;
}

/**
 * Exactness audit: compare two-stage shortlist top-k against brute-force exact
 * scan. Reports recall@k, missed support and max rank drift.
 */
export function measureShortlistRecallVsExact(
  index: ScopedVectorIndex,
  query: TwoStageScopedVectorSearchQuery,
  options: ShortlistExactnessAuditOptions = {},
): ShortlistRecallAudit {
  const k = normaliseTopK(options.k ?? query.topK);
  const auditQuery: TwoStageScopedVectorSearchQuery = {
    ...query,
    topK: k,
    ...(options.shortlistCap !== undefined
      ? { shortlistCap: options.shortlistCap }
      : {}),
    ...(options.exactThreshold !== undefined
      ? { exactThreshold: options.exactThreshold }
      : {}),
  };
  const shortlistResult = twoStageScopedVectorSearch(index, auditQuery);
  const exactResult = exactScopedVectorSearch(index, auditQuery);

  const shortlistRank = new Map<string, number>();
  for (let i = 0; i < shortlistResult.hits.length; i += 1) {
    const hit = shortlistResult.hits[i] as ScopedVectorHit;
    const key = scopedVectorHitKey(hit);
    if (!shortlistRank.has(key)) shortlistRank.set(key, i + 1);
  }

  const missingRank = k + 1;
  let overlapCount = 0;
  let maxRankDrift = 0;
  const missedKeys: string[] = [];
  for (let i = 0; i < exactResult.hits.length; i += 1) {
    const hit = exactResult.hits[i] as ScopedVectorHit;
    const key = scopedVectorHitKey(hit);
    const exactRank = i + 1;
    const shortlistPosition = shortlistRank.get(key);
    if (shortlistPosition === undefined) {
      missedKeys.push(key);
      const drift = Math.abs(missingRank - exactRank);
      if (drift > maxRankDrift) maxRankDrift = drift;
      continue;
    }
    overlapCount += 1;
    const drift = Math.abs(shortlistPosition - exactRank);
    if (drift > maxRankDrift) maxRankDrift = drift;
  }

  const exactCount = exactResult.hits.length;
  return {
    k,
    exactCount,
    shortlistCount: shortlistResult.hits.length,
    overlapCount,
    recallAtK: exactCount === 0 ? 1 : overlapCount / exactCount,
    missedSupport: exactCount === 0 ? 0 : (exactCount - overlapCount) / exactCount,
    maxRankDrift,
    missedKeys,
    usedExactFallback: shortlistResult.usedExactFallback,
    shortlistExactScored: shortlistResult.exactScored,
    exactScored: exactResult.exactScored,
  };
}

// ---------------------------------------------------------------------------
// Batched, deduplicated rerank wrapper
// ---------------------------------------------------------------------------

export interface BatchRerankCandidate {
  /** Optional caller candidate id echoed in results; defaults to index string. */
  id?: string;
  /** Passage text scored by the reranker. */
  passage: string;
  /** Optional precomputed query hash to pair with `passageHash`. */
  queryHash?: string;
  /** Optional precomputed passage hash; defaults to SHA-256 of `passage`. */
  passageHash?: string;
}

export interface BatchRerankOptions {
  /** Maximum passages sent per reranker call. Defaults to 32. */
  maxBatchSize?: number;
  /** Cancellation signal checked before/while awaiting every batch. */
  signal?: AbortSignal;
  /** Injectable clock for deterministic `wallMs`; defaults to `performance.now`. */
  now?: () => number;
}

export interface BatchRerankCandidateResult {
  /** Original index in the input `candidates` array. */
  index: number;
  /** Candidate id when supplied; otherwise the stringified original index. */
  id: string;
  /** Score of this candidate's deduplicated (queryHash, passageHash) pair. */
  score: number;
  /** True when an earlier candidate already carried the same pair. */
  deduplicated: boolean;
}

export interface BatchRerankResult {
  /** Aligned 1:1 with the input candidates (same order and length). */
  results: BatchRerankCandidateResult[];
  /** Same entries sorted `score DESC, index ASC` for deterministic ranking. */
  ranked: BatchRerankCandidateResult[];
  /** Number of reranker calls executed (0 when there were no candidates). */
  batchCount: number;
  /** Passages sent per call, in call order. */
  batchSizes: number[];
  /** Distinct `(queryHash, passageHash)` pairs scored once. */
  uniquePairs: number;
  /** Input candidates that reused an earlier pair's score. */
  deduplicatedCount: number;
  /** Unique pairs the reranker failed to score (assigned deterministic 0). */
  missingScores: number;
  /** Total wall-clock milliseconds spent in this wrapper call. */
  wallMs: number;
}

function batchAbortError(): Error {
  const error = new Error("batchRerankCandidates: aborted");
  error.name = "AbortError";
  return error;
}

/** Race a reranker call against an AbortSignal without leaking listeners. */
function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = (): void => {
      finish(() => reject(batchAbortError()));
    };
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  });
}

function normaliseMaxBatchSize(value: number | undefined): number {
  if (value === undefined) return DEFAULT_MAX_RERANK_BATCH_SIZE;
  if (!Number.isFinite(value) || value < 1) {
    throw new RangeError("batchRerankCandidates: maxBatchSize must be >= 1");
  }
  return Math.max(1, Math.floor(value));
}

/**
 * Batched and deduplicated reranker wrapper.
 *
 * Deduplicates identical `(queryHash, passageHash)` pairs within the request
 * (hash computed from `query`/`passage` unless supplied), packs unique passages
 * into minimal batches of at most `maxBatchSize`, honors `AbortSignal` before
 * and during each call (rejecting with an `AbortError`), and restores one score
 * per original candidate in exact input order. Duplicate candidates share the
 * representative passage's score. Records `batchCount`, batch sizes and
 * `wallMs`.
 */
export async function batchRerankCandidates(
  reranker: Reranker,
  query: string,
  candidates: readonly BatchRerankCandidate[],
  options: BatchRerankOptions = {},
): Promise<BatchRerankResult> {
  const signal = options.signal;
  if (signal?.aborted) throw batchAbortError();
  const maxBatchSize = normaliseMaxBatchSize(options.maxBatchSize);
  const clock = options.now ?? (() => performance.now());
  const startedAt = clock();
  const queryHash = sha256Hex(query);

  const uniquePassages: string[] = [];
  const keyToUniqueIndex = new Map<string, number>();
  const uniqueFirstCandidate: number[] = [];
  const candidateUniqueIndex: number[] = [];
  let deduplicatedCount = 0;

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i] as BatchRerankCandidate;
    const effectiveQueryHash = candidate.queryHash ?? queryHash;
    const passageHash = candidate.passageHash ?? sha256Hex(candidate.passage);
    const key = `${effectiveQueryHash}\u0000${passageHash}`;
    const existing = keyToUniqueIndex.get(key);
    if (existing === undefined) {
      const uniqueIndex = uniquePassages.length;
      keyToUniqueIndex.set(key, uniqueIndex);
      uniquePassages.push(candidate.passage);
      uniqueFirstCandidate.push(i);
      candidateUniqueIndex.push(uniqueIndex);
    } else {
      deduplicatedCount += 1;
      candidateUniqueIndex.push(existing);
    }
  }

  const uniqueScores: Array<number | undefined> = new Array<number | undefined>(
    uniquePassages.length,
  ).fill(undefined);
  const batchSizes: number[] = [];
  let batchCount = 0;

  for (
    let batchStart = 0;
    batchStart < uniquePassages.length;
    batchStart += maxBatchSize
  ) {
    if (signal?.aborted) throw batchAbortError();
    const documents = uniquePassages.slice(batchStart, batchStart + maxBatchSize);
    const rows: RerankResult[] = await raceWithAbort(
      reranker.rerank(query, documents),
      signal,
    );
    if (signal?.aborted) throw batchAbortError();
    batchCount += 1;
    batchSizes.push(documents.length);
    for (const row of rows) {
      const localIndex = row.index;
      if (
        !Number.isInteger(localIndex) ||
        localIndex < 0 ||
        localIndex >= documents.length
      ) {
        continue;
      }
      const uniqueIndex = batchStart + localIndex;
      if (uniqueScores[uniqueIndex] !== undefined) continue;
      uniqueScores[uniqueIndex] = Number.isFinite(row.score) ? row.score : 0;
    }
  }

  let missingScores = 0;
  for (let i = 0; i < uniqueScores.length; i += 1) {
    if (uniqueScores[i] === undefined) {
      uniqueScores[i] = 0;
      missingScores += 1;
    }
  }

  const results: BatchRerankCandidateResult[] = candidates.map(
    (candidate, index) => {
      const uniqueIndex = candidateUniqueIndex[index] as number;
      return {
        index,
        id: candidate.id ?? String(index),
        score: uniqueScores[uniqueIndex] as number,
        deduplicated: uniqueFirstCandidate[uniqueIndex] !== index,
      };
    },
  );
  const ranked = [...results].sort(
    (a, b) => b.score - a.score || a.index - b.index,
  );
  const wallMs = Math.max(0, clock() - startedAt);
  return {
    results,
    ranked,
    batchCount,
    batchSizes,
    uniquePairs: uniquePassages.length,
    deduplicatedCount,
    missingScores,
    wallMs,
  };
}
