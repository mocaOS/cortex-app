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
  /** Set when a tombstone forbids re-recording this exact content. */
  blocked?: boolean;
}

export type ChunkEvidenceMap = Record<string, ChunkEvidenceState>;

export interface IngestOptions {
  sourceUri: string;
  sourceClass: string;
  /** File-level metadata merged into every evidence record of this source. */
  metadata: Record<string, unknown>;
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
}

interface BatchCapableEngine {
  recordEvidenceBatch?: (
    inputs: readonly EvidenceInput[],
    signer: PrincipalKeypair,
  ) => Promise<EvidenceBatchResult>;
}

function chunkMetadata(chunk: Chunk, base: Record<string, unknown>): Record<string, unknown> {
  const heading = chunk.headingPath.length > 0 ? chunk.headingPath[chunk.headingPath.length - 1] : "";
  return {
    ...base,
    chunkId: chunk.id,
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
): Promise<void> {
  try {
    const record = await engine.recordEvidence(
      {
        scopeId,
        content: chunk.context,
        sourceUri: source.sourceUri,
        sourceClass: source.sourceClass,
        metadata: chunkMetadata(chunk, source.metadata),
        ...(options.integrity ? { integrity: options.integrity } : {}),
      },
      signer,
    );
    outcome.chunks[chunk.id] = {
      evidenceId: record.id,
      contentHash: chunk.contentHash,
      headingPath: chunk.headingPath,
    };
    outcome.chunksAdded += 1;
    if (options.enqueueWorkOrders) {
      enqueueWorkOrder(engine, signer, scopeId, chunk, source, record.id);
      outcome.workOrdersCreated += 1;
    }
  } catch (error) {
    if (!(error instanceof CortexError) || error.code !== "tombstone_blocked") throw error;
    outcome.chunks[chunk.id] = {
      evidenceId: null,
      contentHash: chunk.contentHash,
      headingPath: chunk.headingPath,
      blocked: true,
    };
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

  sources.forEach((source, sourceIndex) => {
    const outcome = outcomes[sourceIndex] as IngestOutcome;
    const chunks = chunkMarkdown(source.sourceUri, source.text, { maxChars: options.maxChars });
    for (const chunk of chunks) {
      const prior = source.previous?.[chunk.id];
      if (prior && (prior.evidenceId || prior.blocked)) {
        outcome.chunks[chunk.id] = prior;
        outcome.chunksRetained += 1;
        continue;
      }
      pending.push({ sourceIndex, chunk });
    }
  });

  const batch = (engine as BatchCapableEngine).recordEvidenceBatch;
  if (typeof batch === "function" && pending.length > 1) {
    const inputs: EvidenceInput[] = pending.map(({ sourceIndex, chunk }) => {
      const source = sources[sourceIndex] as IngestSource;
      return {
        scopeId,
        content: chunk.context,
        sourceUri: source.sourceUri,
        sourceClass: source.sourceClass,
        metadata: chunkMetadata(chunk, source.metadata),
        ...(options.integrity ? { integrity: options.integrity } : {}),
      };
    });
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

    for (const { sourceIndex, chunk } of pending) {
      const source = sources[sourceIndex] as IngestSource;
      const outcome = outcomes[sourceIndex] as IngestOutcome;
      const hit = recorded.get(chunk.id);
      if (hit) {
        outcome.chunks[chunk.id] = {
          evidenceId: hit.evidenceId,
          contentHash: chunk.contentHash,
          headingPath: chunk.headingPath,
        };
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
        outcome.chunks[chunk.id] = {
          evidenceId: null,
          contentHash: chunk.contentHash,
          headingPath: chunk.headingPath,
          blocked: true,
        };
        outcome.chunksBlocked += 1;
        continue;
      }
      // The batch dropped this item (e.g. an id collision inside the batch):
      // record it individually so the delta map never loses a live chunk.
      await recordSingleChunk(engine, signer, scopeId, chunk, source, options, outcome);
    }
  } else {
    for (const { sourceIndex, chunk } of pending) {
      const source = sources[sourceIndex] as IngestSource;
      const outcome = outcomes[sourceIndex] as IngestOutcome;
      await recordSingleChunk(engine, signer, scopeId, chunk, source, options, outcome);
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
