/**
 * Strictly internal retrieval candidate leg seam.
 *
 * Owns one smallest self-contained synchronous lexical candidate leg over the
 * existing in-memory character n-gram buffers. No SQL, async work, I/O,
 * buffer copies or extra per-hit wrappers: scoring, filtering, tie-breaking and
 * limit slicing are identical to the previous inline method.
 */

export interface LexicalCharPostingLike {
  docs: Int32Array;
  weights: Float64Array;
}

export interface LexicalCharOverlayDocLike {
  id: string;
  weights: Map<string, number>;
  norm: number;
}

export interface LexicalCharCorpusLike {
  charDocs: readonly string[];
  charPostings: ReadonlyMap<string, LexicalCharPostingLike>;
  charNorms: Float64Array;
  charOverlayDocs?: readonly LexicalCharOverlayDocLike[];
}

export interface LexicalCharVectorLike {
  weights: Map<string, number>;
  norm: number;
}

export interface LexicalCharHit {
  id: string;
  score: number;
}

export function scoreLexicalCharCandidateLeg(
  corpus: LexicalCharCorpusLike,
  queryVector: LexicalCharVectorLike,
  limit: number,
  allowedIds?: ReadonlySet<string>,
): LexicalCharHit[] {
  if (queryVector.norm <= 0 || queryVector.weights.size === 0) return [];
  const docCount = corpus.charDocs.length;
  if (docCount === 0) return [];
  const accumulators = new Float64Array(docCount);
  for (const [gram, queryWeight] of queryVector.weights) {
    const posting = corpus.charPostings.get(gram);
    if (posting === undefined) continue;
    const docs = posting.docs;
    const weights = posting.weights;
    for (let index = 0; index < docs.length; index += 1) {
      const docIdx = docs[index]!;
      accumulators[docIdx] = accumulators[docIdx]! + queryWeight * weights[index]!;
    }
  }
  const hits: Array<{ id: string; score: number }> = [];
  const queryNorm = queryVector.norm;
  for (let docIdx = 0; docIdx < docCount; docIdx += 1) {
    const dot = accumulators[docIdx]!;
    if (!(dot > 0)) continue;
    const docNorm = corpus.charNorms[docIdx]!;
    if (!(docNorm > 0)) continue;
    const rawScore = dot / (queryNorm * docNorm);
    if (!(rawScore > 0)) continue;
    const docId = corpus.charDocs[docIdx]!;
    if (allowedIds !== undefined && !allowedIds.has(docId)) continue;
    const score = Math.max(0, Math.min(1, rawScore));
    hits.push({ id: docId, score });
  }
  const overlay = corpus.charOverlayDocs;
  if (overlay !== undefined && overlay.length > 0) {
    for (const extra of overlay) {
      if (allowedIds !== undefined && !allowedIds.has(extra.id)) continue;
      if (!(extra.norm > 0)) continue;
      let dot = 0;
      for (const [gram, queryWeight] of queryVector.weights) {
        const w = extra.weights.get(gram);
        if (w !== undefined) dot += queryWeight * w;
      }
      if (!(dot > 0)) continue;
      const rawScore = dot / (queryNorm * extra.norm);
      if (!(rawScore > 0)) continue;
      hits.push({ id: extra.id, score: Math.max(0, Math.min(1, rawScore)) });
    }
  }
  hits.sort((left, right) => right.score - left.score || (left.id < right.id ? -1 : 1));
  return hits.slice(0, limit);
}
