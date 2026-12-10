/**
 * Shared source-document assembly for the demo and remote Cortex Chat servers.
 *
 * Both `/api/evidence/:id` implementations return one evidence row plus the
 * whole document it belongs to. The demo server holds `EvidenceRecord`s; the
 * remote server holds plain `/v1/evidence` JSON. A structural record type keeps
 * one implementation for both — reading order must never depend on recall order.
 */

/** The subset of an evidence record the assembler needs. */
export interface SourceDocRecord {
  id: string;
  content?: string | null;
  status?: string;
  seq?: number;
  recordedAt?: number;
  metadata?: Record<string, unknown> | null;
}

/** One chunk of a reassembled source document, in reading order. */
export interface SourceDocChunk {
  id: string;
  chunkIndex: number;
  content: string;
  isMatch: boolean;
}

/** The full source document behind one evidence chunk + the cited passage. */
export interface SourceDocAssembly {
  chunks: SourceDocChunk[];
  fullContent: string;
  matchedChunkId: string;
  matchedChunkIndex: number;
  chunkCount: number;
  matchedContent: string;
}

/** Chunk ordinal from metadata, when the ingester recorded one. */
export function chunkOrdinal(record: Pick<SourceDocRecord, "metadata">): number | undefined {
  const meta = record.metadata ?? {};
  const raw = meta.chunkIndex ?? meta.chunk_index;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) {
    return Number(raw);
  }
  return undefined;
}

function finiteNumber(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.NaN;
}

/**
 * Reassemble a whole source document from its evidence chunks.
 *
 * Sorted by `metadata.chunkIndex` when present, falling back to `seq`, then
 * `recordedAt` — so the inspector reads the source the way it was written,
 * never in recall order.
 */
export function assembleSourceDoc(
  records: readonly SourceDocRecord[],
  target: SourceDocRecord,
): SourceDocAssembly {
  const matchedContent = target.content ?? "";
  const seen = new Set<string>();
  const ordered: SourceDocRecord[] = [];
  const sorted = [...records].sort((a, b) => {
    const aIndex = chunkOrdinal(a);
    const bIndex = chunkOrdinal(b);
    if (aIndex !== undefined && bIndex !== undefined && aIndex !== bIndex) return aIndex - bIndex;
    if (aIndex !== undefined && bIndex === undefined) return -1;
    if (aIndex === undefined && bIndex !== undefined) return 1;
    const aSeq = finiteNumber(a.seq);
    const bSeq = finiteNumber(b.seq);
    if (Number.isFinite(aSeq) && Number.isFinite(bSeq) && aSeq !== bSeq) return aSeq - bSeq;
    const aRecordedAt = finiteNumber(a.recordedAt);
    const bRecordedAt = finiteNumber(b.recordedAt);
    if (Number.isFinite(aRecordedAt) && Number.isFinite(bRecordedAt)) {
      return aRecordedAt - bRecordedAt;
    }
    return 0;
  });
  for (const record of sorted) {
    if (seen.has(record.id)) continue;
    if (record.status !== "active" && record.id !== target.id) continue;
    if ((record.content ?? "").trim().length === 0 && record.id !== target.id) continue;
    seen.add(record.id);
    ordered.push(record);
  }
  if (!seen.has(target.id)) {
    // The referenced chunk must always be present, even if it was retracted
    // between recall and the click on the citation.
    ordered.push({
      ...target,
      content: matchedContent,
      status: "active",
    });
  }
  const chunks: SourceDocChunk[] = ordered.map((record, position) => ({
    id: record.id,
    chunkIndex: chunkOrdinal(record) ?? position,
    content: record.content ?? "",
    isMatch: record.id === target.id,
  }));
  const matchedChunkIndex = chunks.findIndex((chunk) => chunk.id === target.id);
  return {
    chunks,
    fullContent: chunks.map((chunk) => chunk.content).join("\n\n"),
    matchedChunkId: target.id,
    matchedChunkIndex: matchedChunkIndex >= 0 ? matchedChunkIndex : 0,
    chunkCount: chunks.length,
    matchedContent,
  };
}

/**
 * The exact slice of `content` the caller pointed at.
 *
 * A verbatim (case-insensitive) match wins so the inspector highlights exactly
 * what was cited; otherwise the quote search falls back to sentence relevance.
 */
export function verbatimSlice(content: string, query: string): string | undefined {
  const needle = query.trim();
  if (!needle || !content) return undefined;
  const index = content.toLowerCase().indexOf(needle.toLowerCase());
  if (index < 0) return undefined;
  return content.slice(index, index + needle.length);
}
