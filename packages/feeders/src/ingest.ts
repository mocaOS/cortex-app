/**
 * Shared chunk-delta ingestion used by both feeders.
 *
 * A feeder keeps a `chunkId -> evidenceId` map per source file. On every sync
 * it re-chunks the file and compares the new chunk set with that map:
 * unchanged chunks are retained (no writes, no re-embeds), new chunks are
 * recorded as signed Evidence, and chunks that disappeared are forgotten so
 * derived beliefs retract through the engine's cascade.
 */

import {
  CortexError,
  type CortexEngine,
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

/**
 * Re-chunk `text` and apply the chunk-level delta against `previous`.
 *
 * The returned map is the complete new state for the source and must be
 * persisted by the caller. Chunks whose content is unchanged keep their
 * evidence id; only added/changed chunks hit the signer and the embedder.
 */
export async function ingestText(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  text: string,
  previous: ChunkEvidenceMap | undefined,
  options: IngestOptions,
): Promise<IngestOutcome> {
  const outcome: IngestOutcome = {
    chunks: {},
    chunksAdded: 0,
    chunksRetained: 0,
    chunksForgotten: 0,
    chunksBlocked: 0,
    workOrdersCreated: 0,
  };
  const chunks = chunkMarkdown(options.sourceUri, text, { maxChars: options.maxChars });

  for (const chunk of chunks) {
    const prior = previous?.[chunk.id];
    if (prior && (prior.evidenceId || prior.blocked)) {
      outcome.chunks[chunk.id] = prior;
      outcome.chunksRetained += 1;
      continue;
    }
    try {
      const record = await engine.recordEvidence(
        {
          scopeId,
          content: chunk.context,
          sourceUri: options.sourceUri,
          sourceClass: options.sourceClass,
          metadata: chunkMetadata(chunk, options.metadata),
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
        engine.createWorkOrder(
          {
            scopeId,
            kind: "extract_graph",
            operation: {
              evidenceId: record.id,
              chunkId: chunk.id,
              sourceUri: options.sourceUri,
              headingPath: chunk.headingPath,
            },
          },
          signer,
        );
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

  if (previous) {
    const removedReason = options.removedReason ?? "chunk_removed";
    for (const [chunkId, state] of Object.entries(previous)) {
      if (chunkId in outcome.chunks) continue;
      if (!state.evidenceId) continue;
      engine.forget({ evidenceId: state.evidenceId, reason: removedReason }, signer);
      outcome.chunksForgotten += 1;
    }
  }
  return outcome;
}
