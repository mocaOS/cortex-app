/**
 * Shared chunk-delta ingestion used by both feeders.
 *
 * A feeder keeps a `chunkId -> evidenceId` map per source file. On every sync
 * it re-chunks the file and compares the new chunk set with that map:
 * unchanged chunks are retained (no writes, no re-embeds), new chunks are
 * recorded as signed Evidence, and chunks that disappeared are forgotten so
 * derived beliefs retract through the engine's cascade.
 *
 * When a sync pass adds more than one new chunk, the new chunks are recorded
 * through `recordEvidenceBatch()` (one batched embed pass, one transaction)
 * while the per-chunk delta map, tombstone handling and work orders keep the
 * exact same semantics as the one-by-one path.
 */

import {
  CortexError,
  sha256Hex,
  type CortexEngine,
  type EvidenceBatchResult,
  type EvidenceInput,
  type IntegrityLevel,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import { chunkMarkdown, type Chunk } from "./chunker.ts";

/** Per-chunk bookkeeping persisted by a feeder state file. */
export interface ChunkEvidenceState {
  /** Evidence id returned by `recordEvidence`, or null when tombstone-blocked. */
  evidenceId: string | null;
  contentHash: string;
  headingPath: string[];
  /**
   * SHA-256 digest of the whole-file `projectedCodeGraph` owned by the primary
   * chunk. Lets a later sync detect a graph change even when the primary chunk
   * text itself stayed byte-identical.
   */
  codeGraphDigest?: string;
  /** Set when a tombstone forbids re-recording this exact content. */
  blocked?: boolean;
}

export type ChunkEvidenceMap = Record<string, ChunkEvidenceState>;

export interface IngestOptions {
  sourceUri: string;
  sourceClass: string;
  /** File-level metadata merged into every evidence record of this source. */
  metadata: Record<string, unknown>;
  /**
   * Metadata merged only into the primary chunk (chunk index 0) of this source,
   * e.g. a whole-file `projectedCodeGraph` that must not duplicate per chunk.
   */
  primaryChunkMetadata?: Record<string, unknown>;
  /** Deterministic digest of the primary chunk's projected code graph. */
  codeGraphDigest?: string;
  maxChars?: number;
  integrity?: IntegrityLevel;
  enqueueWorkOrders?: boolean;
  /** Forget reason for chunks removed by a content edit. */
  removedReason?: string;
}

export interface IngestOutcome {
  chunks: ChunkEvidenceMap;
  chunksAdded: number;
  chunksRetained: number;
  chunksForgotten: number;
  chunksBlocked: number;
  workOrdersCreated: number;
}

/** One source document in a multi-source (multi-file) ingest pass. */
export interface IngestSource {
  sourceUri: string;
  sourceClass: string;
  /** File-level metadata merged into every evidence record of this source. */
  metadata: Record<string, unknown>;
  /**
   * Metadata merged only into the primary chunk (chunk index 0) of this source.
   */
  primaryChunkMetadata?: Record<string, unknown>;
  /** Deterministic digest of the primary chunk's projected code graph. */
  codeGraphDigest?: string;
  /** Already-parsed plain text or Markdown for this source. */
  text: string;
  /** Chunk map from the previous sync, used for the delta. */
  previous?: ChunkEvidenceMap;
}

/** Options shared by every source in one `ingestTexts()` pass. */
export interface IngestPassOptions {
  maxChars?: number;
  integrity?: IntegrityLevel;
  enqueueWorkOrders?: boolean;
  /** Forget reason for chunks removed by a content edit. */
  removedReason?: string;
}

interface PendingChunk {
  sourceIndex: number;
  chunk: Chunk;
  isPrimary: boolean;
  /** 0-based chunk position within the source document. */
  chunkIndex: number;
  /** Total chunks in the current source revision. */
  chunkCount: number;
  codeGraphDigest?: string;
  /** Explicit id for a re-recorded primary whose text matches a superseded row. */
  evidenceId?: string;
}

function chunkState(
  chunk: Chunk,
  evidenceId: string | null,
  codeGraphDigest: string | undefined,
  blocked = false,
): ChunkEvidenceState {
  return {
    evidenceId,
    contentHash: chunk.contentHash,
    headingPath: chunk.headingPath,
    ...(codeGraphDigest !== undefined ? { codeGraphDigest } : {}),
    ...(blocked ? { blocked: true } : {}),
  };
}

/**
 * Pick a deterministic evidence id that no prior (active or retracted) row
 * occupies. Needed when a graph-only edit re-records byte-identical primary
 * chunk text: the engine derives a content-keyed id whose retracted row would
 * otherwise be returned verbatim with its stale metadata.
 */
function freshEvidenceId(
  engine: CortexEngine,
  scopeId: string,
  sourceUri: string,
  contentHash: string,
  codeGraphDigest: string,
): string {
  for (let generation = 0; ; generation += 1) {
    const id = `ev_${sha256Hex(
      `chunk:${scopeId}:${sourceUri}:${contentHash}:${codeGraphDigest}:${generation}`,
    ).slice(0, 24)}`;
    if (!engine.getEvidence(id)) return id;
  }
}

interface BatchCapableEngine {
  recordEvidenceBatch?: (
    inputs: readonly EvidenceInput[],
    signer: PrincipalKeypair,
  ) => Promise<EvidenceBatchResult>;
}

function chunkMetadata(
  chunk: Chunk,
  base: Record<string, unknown>,
  primary?: Record<string, unknown>,
  isPrimary = false,
  chunkIndex = 0,
  chunkCount = 1,
): Record<string, unknown> {
  const heading = chunk.headingPath.length > 0 ? chunk.headingPath[chunk.headingPath.length - 1] : "";
  return {
    ...base,
    ...(isPrimary && primary ? primary : {}),
    chunkId: chunk.id,
    chunkIndex,
    chunkCount,
    headingPath: chunk.headingPath,
    heading: heading ?? "",
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    contentHash: chunk.contentHash,
  };
}

/** Retract every recorded chunk in the map. Returns how many were forgotten. */
export function forgetChunks(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  chunks: ChunkEvidenceMap,
  reason: string,
): number {
  let forgotten = 0;
  for (const state of Object.values(chunks)) {
    if (!state.evidenceId) continue;
    engine.forget({ evidenceId: state.evidenceId, reason }, signer);
    forgotten += 1;
  }
  return forgotten;
}

function emptyOutcome(): IngestOutcome {
  return {
    chunks: {},
    chunksAdded: 0,
    chunksRetained: 0,
    chunksForgotten: 0,
    chunksBlocked: 0,
    workOrdersCreated: 0,
  };
}

function enqueueWorkOrder(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  chunk: Chunk,
  source: IngestSource,
  evidenceId: string,
): void {
  engine.createWorkOrder(
    {
      scopeId,
      kind: "extract_graph",
      operation: {
        evidenceId,
        chunkId: chunk.id,
        sourceUri: source.sourceUri,
        headingPath: chunk.headingPath,
      },
    },
    signer,
  );
}

/** Record one chunk through the single-write path (fallback + non-batch runs). */
async function recordSingleChunk(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  chunk: Chunk,
  source: IngestSource,
  options: IngestPassOptions,
  outcome: IngestOutcome,
  isPrimary: boolean,
  chunkIndex: number,
  chunkCount: number,
  codeGraphDigest?: string,
  evidenceId?: string,
): Promise<void> {
  try {
    const record = await engine.recordEvidence(
      {
        scopeId,
        content: chunk.context,
        sourceUri: source.sourceUri,
        sourceClass: source.sourceClass,
        metadata: chunkMetadata(
          chunk,
          source.metadata,
          source.primaryChunkMetadata,
          isPrimary,
          chunkIndex,
          chunkCount,
        ),
        ...(evidenceId !== undefined ? { evidenceId } : {}),
        ...(options.integrity ? { integrity: options.integrity } : {}),
      },
      signer,
    );
    outcome.chunks[chunk.id] = chunkState(chunk, record.id, codeGraphDigest);
    outcome.chunksAdded += 1;
    if (options.enqueueWorkOrders) {
      enqueueWorkOrder(engine, signer, scopeId, chunk, source, record.id);
      outcome.workOrdersCreated += 1;
    }
  } catch (error) {
    if (!(error instanceof CortexError) || error.code !== "tombstone_blocked") throw error;
    outcome.chunks[chunk.id] = chunkState(chunk, null, codeGraphDigest, true);
    outcome.chunksBlocked += 1;
  }
}

/**
 * Re-chunk every source and apply the chunk-level delta against its `previous`
 * map. New chunks from *all* sources are recorded in a single
 * `recordEvidenceBatch()` call when the engine supports it (≥2 new chunks),
 * so a folder sync pays one embed pass and one transaction instead of N.
 *
 * The returned maps are the complete new state per source and must be
 * persisted by the caller. Chunks whose content is unchanged keep their
 * evidence id; only added/changed chunks hit the signer and the embedder.
 */
export async function ingestTexts(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  sources: readonly IngestSource[],
  options: IngestPassOptions = {},
): Promise<IngestOutcome[]> {
  const outcomes: IngestOutcome[] = sources.map(() => emptyOutcome());
  const pending: PendingChunk[] = [];

  const supersededReason = options.removedReason ?? "chunk_superseded";
  sources.forEach((source, sourceIndex) => {
    const outcome = outcomes[sourceIndex] as IngestOutcome;
    const chunks = chunkMarkdown(source.sourceUri, source.text, { maxChars: options.maxChars });
    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      const chunk = chunks[chunkIndex] as Chunk;
      const isPrimary = chunkIndex === 0;
      const prior = source.previous?.[chunk.id];
      if (prior && (prior.evidenceId || prior.blocked)) {
        const digestChanged =
          isPrimary &&
          (prior.codeGraphDigest !== undefined || source.codeGraphDigest !== undefined) &&
          prior.codeGraphDigest !== source.codeGraphDigest;
        if (!digestChanged) {
          outcome.chunks[chunk.id] = prior;
          outcome.chunksRetained += 1;
          continue;
        }
        // The whole-file projected code graph changed even though this
        // primary chunk's text stayed byte-identical. Supersede the old row
        // (no tombstone, so the same text can be re-recorded) so the trigger
        // scrubs its stale projected entities/edges, then record a fresh row.
        if (prior.evidenceId) {
          engine.supersedeEvidence(
            { scopeId, evidenceId: prior.evidenceId, reason: supersededReason },
            signer,
          );
          outcome.chunksForgotten += 1;
        }
        const digest = source.codeGraphDigest ?? "none";
        pending.push({
          sourceIndex,
          chunk,
          isPrimary,
          chunkIndex,
          chunkCount: chunks.length,
          ...(isPrimary && source.codeGraphDigest !== undefined
            ? { codeGraphDigest: source.codeGraphDigest }
            : {}),
          evidenceId: freshEvidenceId(engine, scopeId, source.sourceUri, chunk.contentHash, digest),
        });
        continue;
      }
      pending.push({
        sourceIndex,
        chunk,
        isPrimary,
        chunkIndex,
        chunkCount: chunks.length,
        ...(isPrimary && source.codeGraphDigest !== undefined
          ? { codeGraphDigest: source.codeGraphDigest }
          : {}),
      });
    }
  });

  const batch = (engine as BatchCapableEngine).recordEvidenceBatch;
  if (typeof batch === "function" && pending.length > 1) {
    const inputs: EvidenceInput[] = pending.map(
      ({ sourceIndex, chunk, isPrimary, chunkIndex, chunkCount, evidenceId }) => {
        const source = sources[sourceIndex] as IngestSource;
        return {
          scopeId,
          content: chunk.context,
          sourceUri: source.sourceUri,
          sourceClass: source.sourceClass,
          metadata: chunkMetadata(
            chunk,
            source.metadata,
            source.primaryChunkMetadata,
            isPrimary,
            chunkIndex,
            chunkCount,
          ),
          ...(evidenceId !== undefined ? { evidenceId } : {}),
          ...(options.integrity ? { integrity: options.integrity } : {}),
        };
      },
    );
    const result = await batch.call(engine, inputs, signer);
    const recorded = new Map<string, { evidenceId: string; added: boolean }>();
    for (const record of result.records) {
      const chunkId = String(
        ((record.metadata ?? {}) as Record<string, unknown>).chunkId ?? "",
      );
      if (chunkId.length > 0) recorded.set(chunkId, { evidenceId: record.id, added: true });
    }
    for (const record of result.duplicates) {
      const chunkId = String(
        ((record.metadata ?? {}) as Record<string, unknown>).chunkId ?? "",
      );
      if (chunkId.length > 0 && !recorded.has(chunkId)) {
        recorded.set(chunkId, { evidenceId: record.id, added: false });
      }
    }
    const blockedContent = new Set(result.blocked.map((item) => item.content));

    for (const { sourceIndex, chunk, isPrimary, chunkIndex, chunkCount, codeGraphDigest, evidenceId } of pending) {
      const source = sources[sourceIndex] as IngestSource;
      const outcome = outcomes[sourceIndex] as IngestOutcome;
      const hit = recorded.get(chunk.id);
      if (hit) {
        outcome.chunks[chunk.id] = chunkState(chunk, hit.evidenceId, codeGraphDigest);
        if (hit.added) {
          outcome.chunksAdded += 1;
          if (options.enqueueWorkOrders) {
            enqueueWorkOrder(engine, signer, scopeId, chunk, source, hit.evidenceId);
            outcome.workOrdersCreated += 1;
          }
        } else {
          outcome.chunksRetained += 1;
        }
        continue;
      }
      if (blockedContent.has(chunk.context)) {
        outcome.chunks[chunk.id] = chunkState(chunk, null, codeGraphDigest, true);
        outcome.chunksBlocked += 1;
        continue;
      }
      // The batch dropped this item (e.g. an id collision inside the batch):
      // record it individually so the delta map never loses a live chunk.
      await recordSingleChunk(
        engine,
        signer,
        scopeId,
        chunk,
        source,
        options,
        outcome,
        isPrimary,
        chunkIndex,
        chunkCount,
        codeGraphDigest,
        evidenceId,
      );
    }
  } else {
    for (const { sourceIndex, chunk, isPrimary, chunkIndex, chunkCount, codeGraphDigest, evidenceId } of pending) {
      const source = sources[sourceIndex] as IngestSource;
      const outcome = outcomes[sourceIndex] as IngestOutcome;
      await recordSingleChunk(
        engine,
        signer,
        scopeId,
        chunk,
        source,
        options,
        outcome,
        isPrimary,
        chunkIndex,
        chunkCount,
        codeGraphDigest,
        evidenceId,
      );
    }
  }

  const removedReason = options.removedReason ?? "chunk_removed";
  sources.forEach((source, sourceIndex) => {
    if (!source.previous) return;
    const outcome = outcomes[sourceIndex] as IngestOutcome;
    for (const [chunkId, state] of Object.entries(source.previous)) {
      if (chunkId in outcome.chunks) continue;
      if (!state.evidenceId) continue;
      engine.forget({ evidenceId: state.evidenceId, reason: removedReason }, signer);
      outcome.chunksForgotten += 1;
    }
  });

  return outcomes;
}

/**
 * Re-chunk one source and apply the chunk-level delta against `previous`.
 *
 * Thin wrapper over {@link ingestTexts}: callers that sync many files at once
 * should call `ingestTexts` directly to share one batched embed pass.
 */
export async function ingestText(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  text: string,
  previous: ChunkEvidenceMap | undefined,
  options: IngestOptions,
): Promise<IngestOutcome> {
  const outcomes = await ingestTexts(
    engine,
    signer,
    scopeId,
    [
      {
        sourceUri: options.sourceUri,
        sourceClass: options.sourceClass,
        metadata: options.metadata,
        ...(options.primaryChunkMetadata
          ? { primaryChunkMetadata: options.primaryChunkMetadata }
          : {}),
        ...(options.codeGraphDigest !== undefined
          ? { codeGraphDigest: options.codeGraphDigest }
          : {}),
        text,
        ...(previous ? { previous } : {}),
      },
    ],
    {
      maxChars: options.maxChars,
      ...(options.integrity ? { integrity: options.integrity } : {}),
      enqueueWorkOrders: options.enqueueWorkOrders,
      removedReason: options.removedReason,
    },
  );
  return outcomes[0] as IngestOutcome;
}
