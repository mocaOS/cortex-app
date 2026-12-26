/**
 * Symmetric int8 vector compression and top-k drift auditing.
 *
 * Each vector is stored as one int8 payload plus a single float32 scale
 * (`bytes = dims + 4`). The audit compares an exact float32 cosine ranking
 * against a quantized-then-dequantized cosine ranking produced from the same
 * vectors, and rejects the representation when numerical drift, top-10 overlap
 * loss or per-dimension byte growth exceeds the configured budgets.
 */

export const P79_VECTOR_COMPRESSION_SCHEMA = "cortex/p79-vector-compression@1" as const;

export interface QuantizedVectorBlock {
  dims: number;
  scale: number;
  q: Int8Array;
  bytes: number;
}

export interface CompressionAuditReport {
  schema: typeof P79_VECTOR_COMPRESSION_SCHEMA;
  acceptable: boolean;
  top10ExactOrderMatch: boolean;
  top10OverlapRatio: number;
  maxAbsError: number;
  bytesPerVector: number;
  float32BytesPerVector: number;
  compressionRatio: number;
  reasons: string[];
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const len = Math.min(a.length, b.length);
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < len; index += 1) {
    const av = a[index]!;
    const bv = b[index]!;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

function rankIds(scores: readonly { id: string; score: number; index: number }[]): string[] {
  const ordered = [...scores].sort((a, b) => {
    const aScore = Number.isFinite(a.score) ? a.score : Number.NEGATIVE_INFINITY;
    const bScore = Number.isFinite(b.score) ? b.score : Number.NEGATIVE_INFINITY;
    if (aScore !== bScore) return bScore - aScore;
    const byId = compareCodeUnits(a.id, b.id);
    return byId !== 0 ? byId : a.index - b.index;
  });
  return ordered.map((entry) => entry.id);
}

export function quantizeInt8Symmetric(vec: readonly number[]): QuantizedVectorBlock {
  const dims = vec.length;
  let maxAbs = 0;
  for (const value of vec) {
    const abs = Math.abs(value);
    if (Number.isFinite(abs) && abs > maxAbs) maxAbs = abs;
  }
  const scale = maxAbs > 0 ? maxAbs / 127 : 1;
  const q = new Int8Array(dims);
  for (let index = 0; index < dims; index += 1) {
    const raw = vec[index]!;
    const value = Number.isFinite(raw) ? raw : 0;
    const rounded = Math.round(value / scale);
    q[index] = Math.max(-127, Math.min(127, rounded));
  }
  return {
    dims,
    scale,
    q,
    bytes: q.byteLength + 4,
  };
}

export function dequantizeInt8Symmetric(block: QuantizedVectorBlock): number[] {
  return Array.from(block.q, (x) => x * block.scale);
}

export function auditCompressionTopKDrift(input: {
  queryVec: readonly number[];
  docVecs: readonly { id: string; vec: readonly number[] }[];
  maxAbsErrorAllowed?: number;
  minTop10Overlap?: number;
  maxBytesPerDim?: number;
}): CompressionAuditReport {
  const maxAbsErrorAllowed = input.maxAbsErrorAllowed ?? 0.05;
  const minTop10Overlap = input.minTop10Overlap ?? 0.9;
  const maxBytesPerDim = input.maxBytesPerDim ?? 1.5;

  const queryVec = Array.isArray(input.queryVec) ? input.queryVec : [];
  const docVecs = Array.isArray(input.docVecs) ? input.docVecs : [];
  const dims = queryVec.length;

  const queryBlock = quantizeInt8Symmetric(queryVec);
  const queryDequantized = dequantizeInt8Symmetric(queryBlock);

  const exactScores: Array<{ id: string; score: number; index: number }> = [];
  const quantizedScores: Array<{ id: string; score: number; index: number }> = [];
  let maxAbsError = 0;

  for (let index = 0; index < docVecs.length; index += 1) {
    const doc = docVecs[index]!;
    const docVec = Array.isArray(doc.vec) ? doc.vec : [];
    const block = quantizeInt8Symmetric(docVec);
    const dequantized = dequantizeInt8Symmetric(block);

    const exactScore = cosineSimilarity(queryVec, docVec);
    const quantizedScore = cosineSimilarity(queryDequantized, dequantized);
    const error = Math.abs(exactScore - quantizedScore);
    if (Number.isFinite(error) && error > maxAbsError) maxAbsError = error;

    exactScores.push({ id: String(doc.id), score: exactScore, index });
    quantizedScores.push({ id: String(doc.id), score: quantizedScore, index });
  }

  const exactRanking = rankIds(exactScores);
  const quantizedRanking = rankIds(quantizedScores);

  const topK = Math.min(10, exactRanking.length);
  const exactTop = exactRanking.slice(0, topK);
  const quantizedTop = quantizedRanking.slice(0, topK);

  let top10ExactOrderMatch = exactTop.length === quantizedTop.length;
  for (let index = 0; top10ExactOrderMatch && index < topK; index += 1) {
    if (exactTop[index] !== quantizedTop[index]) top10ExactOrderMatch = false;
  }

  let overlapCount = 0;
  if (topK > 0) {
    const quantizedSet = new Set(quantizedTop);
    for (const id of exactTop) {
      if (quantizedSet.has(id)) overlapCount += 1;
    }
  }
  const top10OverlapRatio = topK === 0 ? 1 : overlapCount / topK;

  const bytesPerVector = queryBlock.bytes;
  const float32BytesPerVector = dims * 4;
  const compressionRatio = bytesPerVector > 0 ? float32BytesPerVector / bytesPerVector : 0;
  const bytesPerDim = dims > 0 ? bytesPerVector / dims : 0;

  const reasons: string[] = [];
  if (maxAbsError > maxAbsErrorAllowed) reasons.push("max_abs_error_exceeded");
  if (top10OverlapRatio < minTop10Overlap) reasons.push("top10_overlap_below_threshold");
  if (bytesPerDim > maxBytesPerDim) reasons.push("bytes_per_dim_exceeded");

  return {
    schema: P79_VECTOR_COMPRESSION_SCHEMA,
    acceptable: reasons.length === 0,
    top10ExactOrderMatch,
    top10OverlapRatio,
    maxAbsError,
    bytesPerVector,
    float32BytesPerVector,
    compressionRatio,
    reasons,
  };
}
