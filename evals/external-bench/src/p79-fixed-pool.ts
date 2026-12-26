/**
 * Fixed top-K candidate pool identity and exact-permutation verification.
 *
 * A reranker arm must score exactly the frozen pre-rerank pool and return an
 * exact permutation of its document IDs. Freezing deduplicates candidates by
 * `docId` (keeping the highest base score), orders deterministically by
 * `baseScore DESC, docId ASC`, slices the first `topK` entries, and records a
 * SHA-256 pool digest over the sorted unique ordered document IDs.
 *
 * Verification reports added, dropped and duplicate IDs, recomputes the
 * observed pool digest over the sorted unique reranked IDs, and is valid only
 * when the reranked list is an exact permutation of the frozen pool.
 *
 * Pure, deterministic, zero I/O.
 */

import { createHash } from "node:crypto";

export const P79_FIXED_POOL_SCHEMA = "cortex/p79-fixed-pool@1" as const;

export interface FrozenCandidateItem {
  docId: string;
  baseScore: number;
  features?: Record<string, number>;
}

export interface FrozenCandidatePool {
  schema: typeof P79_FIXED_POOL_SCHEMA;
  queryId: string;
  topK: number;
  items: FrozenCandidateItem[];
  orderedDocIds: string[];
  poolDigest: string;
}

export interface PoolPermutationCheck {
  schema: typeof P79_FIXED_POOL_SCHEMA;
  valid: boolean;
  expectedPoolDigest: string;
  observedPoolDigest: string;
  addedIds: string[];
  droppedIds: string[];
  duplicateIds: string[];
  reasons: string[];
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function digestFromIds(docIds: readonly string[]): string {
  const uniqueSorted = [...new Set(docIds)].sort(compareCodeUnits);
  return sha256Hex(JSON.stringify(uniqueSorted));
}

function cloneItem(item: FrozenCandidateItem): FrozenCandidateItem {
  const cloned: FrozenCandidateItem = {
    docId: item.docId,
    baseScore: item.baseScore,
  };
  if (item.features !== undefined) {
    cloned.features = { ...item.features };
  }
  return cloned;
}

function normalizeTopK(topK: number | undefined): number {
  if (topK === undefined) return 100;
  if (!Number.isFinite(topK)) return 100;
  return Math.max(0, Math.floor(topK));
}

function orderScore(item: FrozenCandidateItem): number {
  return Number.isFinite(item.baseScore)
    ? item.baseScore
    : Number.NEGATIVE_INFINITY;
}

export function freezeTopKCandidatePool(input: {
  queryId: string;
  candidates: readonly FrozenCandidateItem[];
  topK?: number;
}): FrozenCandidatePool {
  const topK = normalizeTopK(input.topK);

  // Deduplicate by docId, keeping the highest baseScore. Ties keep the first
  // occurrence so the result is deterministic for a fixed input order.
  const bestByDocId = new Map<string, FrozenCandidateItem>();
  for (const candidate of input.candidates) {
    const existing = bestByDocId.get(candidate.docId);
    if (
      existing === undefined ||
      orderScore(candidate) > orderScore(existing)
    ) {
      bestByDocId.set(candidate.docId, cloneItem(candidate));
    }
  }

  const deduped = [...bestByDocId.values()];
  deduped.sort((a, b) => {
    const aScore = orderScore(a);
    const bScore = orderScore(b);
    if (aScore !== bScore) return bScore - aScore;
    return compareCodeUnits(a.docId, b.docId);
  });

  const items = deduped.slice(0, topK);
  const orderedDocIds = items.map((item) => item.docId);
  const poolDigest = digestFromIds(orderedDocIds);

  return {
    schema: P79_FIXED_POOL_SCHEMA,
    queryId: input.queryId,
    topK,
    items,
    orderedDocIds,
    poolDigest,
  };
}

export function verifyExactPoolPermutation(
  pool: FrozenCandidatePool,
  rerankedDocIds: readonly string[],
): PoolPermutationCheck {
  const expectedIds = [...new Set(pool.orderedDocIds)];
  const expectedSet = new Set(expectedIds);
  const observedSet = new Set(rerankedDocIds);

  const addedIds = [
    ...new Set(
      rerankedDocIds.filter((docId) => !expectedSet.has(docId)),
    ),
  ].sort(compareCodeUnits);

  const droppedIds = expectedIds.filter((docId) => !observedSet.has(docId));

  const counts = new Map<string, number>();
  for (const docId of rerankedDocIds) {
    counts.set(docId, (counts.get(docId) ?? 0) + 1);
  }
  const duplicateIds = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([docId]) => docId)
    .sort(compareCodeUnits);

  const observedPoolDigest = digestFromIds(rerankedDocIds);
  const lengthMatches = rerankedDocIds.length === pool.orderedDocIds.length;
  const valid =
    addedIds.length === 0 &&
    droppedIds.length === 0 &&
    duplicateIds.length === 0 &&
    lengthMatches;

  const reasons: string[] = [];
  if (addedIds.length > 0) reasons.push("added_ids");
  if (droppedIds.length > 0) reasons.push("dropped_ids");
  if (duplicateIds.length > 0) reasons.push("duplicate_ids");
  if (!lengthMatches) reasons.push("pool_size_mismatch");

  return {
    schema: P79_FIXED_POOL_SCHEMA,
    valid,
    expectedPoolDigest: pool.poolDigest,
    observedPoolDigest,
    addedIds,
    droppedIds,
    duplicateIds,
    reasons,
  };
}
