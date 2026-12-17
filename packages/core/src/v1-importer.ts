/**
 * Streaming, batched, checkpointed `import-v1` (`cortex/perf-ops@1` §2.2–§2.4).
 *
 * The legacy `CortexEngine.importV1Library()` reads every section into memory,
 * records a 50 MB raw NDJSON blob per stream as evidence and asserts every
 * belief through the single-row API. At 57k chunks × 2048-float embeddings that
 * is a multi-gigabyte heap and hours of wall clock. This importer is the
 * production path:
 *
 * 1. **Fail-closed embedder safety.** The manifest's embedding model AND
 *    dimension are compared against the active embedder and against vectors
 *    already in the target scope. A zero-config hash fallback meeting a real
 *    model fails with `v1_import.embedder_mismatch` unless the caller opts in
 *    (`allowDefaultEmbedder`, `--allow-default-embedder`) or runs `--dry-run`.
 * 2. **Streaming dry-run.** Exact counts from `statV1Section()` in O(1) heap.
 * 3. **Resumable checkpoints.** Additive `import_checkpoints` rows persist the
 *    per-phase cursor/row count atomically with each batch, so a re-run resumes
 *    from the last committed batch. `import_v1_id_map` persists the
 *    `v1 id → v2 evidence id` mapping in SQLite instead of a 200k-entry JS Map.
 * 4. **Compact provenance.** One `v1 stream <name> (<n> records, <m> bytes,
 *    sha256=<hex>)` evidence row per non-empty stream — never the raw NDJSON.
 * 5. **Bounded batches.** Phases run in order
 *    (`documents → chunks → entities → relationships → communities → retired`)
 *    in `batchSize` (default 500) slices through `recordEvidenceBatch()` /
 *    `assertBeliefBatch()`.
 */

import { basename } from "node:path";

import { normalizeValueText } from "./crypto.ts";
import type { CortexEngine } from "./engine.ts";
import {
  CortexError,
  type BeliefInput,
  type BeliefRecord,
  type EvidenceInput,
  type PrincipalKeypair,
  type V1ImportOptions,
  type V1ImportSummary,
} from "./types.ts";
import {
  V1_STREAMS,
  readV1Manifest,
  statV1Section,
  streamV1Section,
  type V1SectionStat,
  type V1StreamName,
} from "./v1.ts";

/** `import-v1` phases in their required execution order. */
export const STREAMING_IMPORT_PHASES = [
  "documents",
  "chunks",
  "entities",
  "relationships",
  "communities",
  "retired",
] as const;

export type StreamingImportPhase = (typeof STREAMING_IMPORT_PHASES)[number];

export interface StreamingV1ImportOptions extends V1ImportOptions {
  /** Allow falling back to the deterministic hash embedder when the manifest/DB uses a real model. Default false (fail closed). */
  allowDefaultEmbedder?: boolean;
  /** Batch size for `recordEvidenceBatch()` / `assertBeliefBatch()` (default 500, clamped 1..1000). */
  batchSize?: number;
  /** Resume from persisted `import_checkpoints` rows (default true). */
  resume?: boolean;
  /** Optional progress callback per batch/phase. */
  onProgress?: (event: StreamingV1ImportProgressEvent) => void;
}

export interface StreamingV1ImportProgressEvent {
  phase: string;
  done: number;
  total?: number;
  skipped?: boolean;
  /**
   * Wave 46 (D-15) — wall-clock milliseconds elapsed since this import started,
   * measured with `performance.now()`. Additive and optional so every existing
   * progress consumer keeps working.
   */
  elapsedMs?: number;
}

/**
 * Wave 46 (D-15) — `V1ImportSummary` plus per-phase operational timings.
 *
 * Purely additive over {@link V1ImportSummary}: every existing consumer that
 * types a summary as `V1ImportSummary` keeps compiling and reading the exact
 * same counters, while telemetry/benchmark callers can read:
 *
 *  - `phaseTimingsMs` — wall-clock milliseconds of every import phase
 *    (`stat`, `setup`, `provenance`, and the six `STREAMING_IMPORT_PHASES`
 *    keys; a phase that did not execute on a dry run is `0`),
 *  - `totalElapsedMs` — wall-clock milliseconds from entry to return,
 *  - `recordsPerSecond` — every record counted across the v1 streams divided
 *    by `totalElapsedMs`.
 */
export interface StreamingV1ImportSummary extends V1ImportSummary {
  phaseTimingsMs: Record<string, number>;
  totalElapsedMs: number;
  recordsPerSecond: number;
}

const PHASE_TIMING_DIGITS = 3;
const RATE_DIGITS = 2;

function roundTiming(value: number): number {
  return Number(value.toFixed(PHASE_TIMING_DIGITS));
}

function roundRate(value: number): number {
  return Number(value.toFixed(RATE_DIGITS));
}

async function timePhase<T>(
  phaseTimingsMs: Record<string, number>,
  name: string,
  run: () => Promise<T> | T,
): Promise<T> {
  const startedAt = performance.now();
  try {
    return await run();
  } finally {
    phaseTimingsMs[name] = roundTiming(performance.now() - startedAt);
  }
}

const DEFAULT_BATCH_SIZE = 500;
const MIN_BATCH_SIZE = 1;
const MAX_BATCH_SIZE = 1000;
const MAX_REPORTED_ERRORS = 20;

const PHASE_SECTION: Record<StreamingImportPhase, V1StreamName> = {
  documents: "documents",
  chunks: "chunks",
  entities: "entities",
  relationships: "relationships",
  communities: "communities",
  retired: "retired_entities",
};

const CHECKPOINTS_DDL = `CREATE TABLE IF NOT EXISTS import_checkpoints (
  import_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  phase TEXT NOT NULL,
  cursor INTEGER NOT NULL,
  rows_done INTEGER NOT NULL,
  completed INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (import_id, scope_id, phase)
)`;

const ID_MAP_DDL = `CREATE TABLE IF NOT EXISTS import_v1_id_map (
  import_id TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  v1_id TEXT NOT NULL,
  v2_id TEXT NOT NULL,
  PRIMARY KEY (import_id, scope_id, kind, v1_id)
)`;

// ---------------------------------------------------------------------------
// row field helpers (identical to the legacy importer's semantics)
// ---------------------------------------------------------------------------

function stringField(row: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function stringArrayField(row: Record<string, unknown>, keys: string[]): string[] {
  const collected: string[] = [];
  for (const key of keys) {
    const value = row[key];
    if (Array.isArray(value)) {
      collected.push(...value.filter((entry): entry is string => typeof entry === "string"));
    } else if (typeof value === "string" && value.length > 0) {
      collected.push(value);
    }
  }
  return collected;
}

const PROVENANCE_KEYS = [
  "chunk_ids",
  "chunks",
  "chunk_id",
  "source_chunk_ids",
  "evidence_ids",
  "source_document_ids",
  "source_document_id",
  "document_ids",
  "document_id",
  "doc_id",
];

// ---------------------------------------------------------------------------
// embedding safety
// ---------------------------------------------------------------------------

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function manifestEmbeddingModel(manifest: Record<string, unknown>): string | undefined {
  const direct = manifest["embedding_model"] ?? manifest["embedder"];
  if (typeof direct === "string" && direct.trim().length > 0) return direct;
  const nested = asRecord(manifest["embeddings"]);
  const model = nested?.["model"];
  return typeof model === "string" && model.trim().length > 0 ? model : undefined;
}

function manifestEmbeddingDimension(manifest: Record<string, unknown>): number | undefined {
  const candidates = [
    manifest["embedding_dimension"],
    manifest["embedding_dim"],
    asRecord(manifest["embeddings"])?.["dimension"],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) return candidate;
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      const parsed = Number(candidate);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return undefined;
}

/** The zero-config fallback: `cortex-ngram-hash-v2@256` and friends. */
function isHashEmbedderId(embedderId: string): boolean {
  return embedderId.startsWith("cortex-ngram-hash") || embedderId.startsWith("hash");
}

interface EmbedderSafetyOutcome {
  compatible: boolean;
  warnings: string[];
}

interface ScopeVectorRow {
  embedder_id: string;
  dim: number;
}

function checkEmbedderSafety(args: {
  engine: CortexEngine;
  scopeId: string;
  manifest: Record<string, unknown>;
  dryRun: boolean;
  allowDefaultEmbedder: boolean;
}): EmbedderSafetyOutcome {
  const { engine, scopeId, manifest, dryRun, allowDefaultEmbedder } = args;
  const warnings: string[] = [];
  const activeEmbedderId = engine.embedder.id;
  const activeDim = engine.embedder.dim;
  const activeIsHash = isHashEmbedderId(activeEmbedderId);
  const manifestModel = manifestEmbeddingModel(manifest);
  const manifestDim = manifestEmbeddingDimension(manifest);

  const modelCompatible = manifestModel === undefined || manifestModel === activeEmbedderId;
  const dimCompatible = manifestDim === undefined || manifestDim === engine.embedder.dim;

  const existing = engine.writeGateway.all<ScopeVectorRow>(
    `SELECT DISTINCT embedder_id, dim FROM vectors WHERE scope_id = ?`,
    [scopeId],
  );
  const existingMismatch = existing.find(
    (row) =>
      !isHashEmbedderId(row.embedder_id) &&
      (row.embedder_id !== activeEmbedderId || row.dim !== activeDim),
  );

  if (!modelCompatible && manifestModel !== undefined) {
    warnings.push(
      `v1 embedding '${manifestModel}' differs from '${activeEmbedderId}'; vectors are re-embedded locally`,
    );
  }
  if (!dimCompatible && manifestDim !== undefined) {
    warnings.push(
      `v1 embedding dimension ${manifestDim} differs from '${activeEmbedderId}' (${activeDim}); vectors are re-embedded locally`,
    );
  }
  if (existingMismatch) {
    warnings.push(
      `scope already holds ${existingMismatch.embedder_id}@${existingMismatch.dim} vectors; the active embedder is ${activeEmbedderId}@${activeDim}`,
    );
  }

  const compatible = modelCompatible && dimCompatible && !existingMismatch;
  if (compatible || dryRun || allowDefaultEmbedder) {
    return { compatible, warnings };
  }

  const manifestWantsRealModel =
    (manifestModel !== undefined && !isHashEmbedderId(manifestModel)) ||
    (manifestDim !== undefined && manifestDim !== activeDim);
  const remediation =
    "Pass --env-file <path> (or set the matching CORTEX_EMBEDDING_* variables) so the real embedder is loaded, " +
    "or explicitly opt in to local re-embedding with --allow-default-embedder.";
  if (manifestWantsRealModel && activeIsHash) {
    throw new CortexError(
      "v1_import.embedder_mismatch",
      `v1 export declares ${manifestModel ?? "(unnamed model)"}${
        manifestDim !== undefined ? `@${manifestDim}` : ""
      } but the active embedder is the zero-config hash fallback ${activeEmbedderId}@${activeDim}. ${remediation}`,
      {
        manifestModel: manifestModel ?? null,
        manifestDimension: manifestDim ?? null,
        embedderId: activeEmbedderId,
        dim: activeDim,
      },
    );
  }
  if (existingMismatch) {
    throw new CortexError(
      "v1_import.embedder_mismatch",
      `scope ${scopeId} already holds ${existingMismatch.embedder_id}@${existingMismatch.dim} vectors but the active embedder is ${activeEmbedderId}@${activeDim}. ${remediation}`,
      {
        existingEmbedderId: existingMismatch.embedder_id,
        existingDim: existingMismatch.dim,
        embedderId: activeEmbedderId,
        dim: activeDim,
      },
    );
  }
  return { compatible, warnings };
}

// ---------------------------------------------------------------------------
// checkpoints + id map (additive SQLite tables owned by the importer)
// ---------------------------------------------------------------------------

interface CheckpointRow {
  phase: string;
  cursor: number;
  rows_done: number;
  completed: number;
}

function ensureImportTables(engine: CortexEngine): void {
  engine.writeGateway.run(CHECKPOINTS_DDL);
  engine.writeGateway.run(ID_MAP_DDL);
}

function readCheckpoint(
  engine: CortexEngine,
  importId: string,
  scopeId: string,
  phase: StreamingImportPhase,
): CheckpointRow | undefined {
  return engine.writeGateway.get<CheckpointRow>(
    `SELECT phase, cursor, rows_done, completed FROM import_checkpoints
     WHERE import_id = ? AND scope_id = ? AND phase = ?`,
    [importId, scopeId, phase],
  );
}

function writeCheckpoint(
  engine: CortexEngine,
  importId: string,
  scopeId: string,
  phase: StreamingImportPhase,
  cursor: number,
  rowsDone: number,
  completed: boolean,
  now: number,
): void {
  engine.writeGateway.run(
    `INSERT INTO import_checkpoints (import_id, scope_id, phase, cursor, rows_done, completed, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(import_id, scope_id, phase) DO UPDATE SET
       cursor = excluded.cursor,
       rows_done = excluded.rows_done,
       completed = excluded.completed,
       updated_at = excluded.updated_at`,
    [importId, scopeId, phase, cursor, rowsDone, completed ? 1 : 0, now],
  );
}

function persistIdMap(
  engine: CortexEngine,
  importId: string,
  scopeId: string,
  kind: string,
  mappings: ReadonlyArray<{ v1Id: string; v2Id: string }>,
): void {
  for (const mapping of mappings) {
    engine.writeGateway.run(
      `INSERT OR REPLACE INTO import_v1_id_map (import_id, scope_id, kind, v1_id, v2_id)
       VALUES (?, ?, ?, ?, ?)`,
      [importId, scopeId, kind, mapping.v1Id, mapping.v2Id],
    );
  }
}

function lookupMappedId(
  engine: CortexEngine,
  importId: string,
  scopeId: string,
  kind: string,
  v1Id: string,
): string | undefined {
  const row = engine.writeGateway.get<{ v2_id: string }>(
    `SELECT v2_id FROM import_v1_id_map
     WHERE import_id = ? AND scope_id = ? AND kind = ? AND v1_id = ?`,
    [importId, scopeId, kind, v1Id],
  );
  return row?.v2_id;
}

// ---------------------------------------------------------------------------
// runner
// ---------------------------------------------------------------------------

interface PhaseContext {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  scopeId: string;
  importId: string;
  sourcePath: string;
  sourceName: string;
  assertedBy: string;
  batchSize: number;
  resume: boolean;
  /** Keep `v1://…/<stream>.ndjson` anchors in the active recall pool. */
  keepStreamAnchors: boolean;
  now: () => number;
  summary: V1ImportSummary;
  onProgress?: StreamingV1ImportOptions["onProgress"];
  /** `stream` kind: v1 stream name → compact provenance evidence id. */
  streamEvidence: Map<V1StreamName, string>;
}

function clampBatchSize(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_BATCH_SIZE;
  return Math.min(MAX_BATCH_SIZE, Math.max(MIN_BATCH_SIZE, Math.floor(value)));
}

function reportError(summary: V1ImportSummary, message: string): void {
  if (summary.errors.length >= MAX_REPORTED_ERRORS) return;
  summary.errors.push(message);
}

function noteSkip(summary: V1ImportSummary, reason: string, count = 1): void {
  if (count <= 0) return;
  const reasons = summary.skippedReasons;
  reasons[reason] = (reasons[reason] ?? 0) + count;
}

function normalizeResetPhases(raw: readonly string[] | undefined): StreamingImportPhase[] {
  if (!raw || raw.length === 0) return [];
  const out = new Set<StreamingImportPhase>();
  for (const entry of raw) {
    const normalized = String(entry).trim().toLowerCase();
    const mapped = normalized === "retired_entities" ? "retired" : normalized;
    if (!(STREAMING_IMPORT_PHASES as readonly string[]).includes(mapped)) {
      throw new CortexError(
        "invalid_request",
        `unknown import phase '${entry}' (expected ${STREAMING_IMPORT_PHASES.join(", ")})`,
      );
    }
    out.add(mapped as StreamingImportPhase);
  }
  return [...out];
}

function resolveDerivedFrom(
  context: PhaseContext,
  row: Record<string, unknown>,
  section: V1StreamName,
): string[] {
  const refs = stringArrayField(row, PROVENANCE_KEYS);
  const mapped: string[] = [];
  for (const ref of refs) {
    const chunk = lookupMappedId(context.engine, context.importId, context.scopeId, "chunk", ref);
    if (chunk) {
      mapped.push(chunk);
      continue;
    }
    const document = lookupMappedId(
      context.engine,
      context.importId,
      context.scopeId,
      "document",
      ref,
    );
    if (document) mapped.push(document);
  }
  if (mapped.length > 0) return [...new Set(mapped)];
  const stream = context.streamEvidence.get(section);
  return stream ? [stream] : [];
}

// ---- step 4: compact stream provenance ----

async function recordStreamProvenance(
  context: PhaseContext,
  stats: Map<V1StreamName, V1SectionStat>,
): Promise<void> {
  const inputs: EvidenceInput[] = [];
  const sections: V1StreamName[] = [];
  for (const name of V1_STREAMS) {
    const stat = stats.get(name);
    if (!stat || stat.records === 0) continue;
    const content = `v1 stream ${name} (${stat.records} records, ${stat.bytes} bytes, sha256=${stat.sha256})`;
    inputs.push({
      scopeId: context.scopeId,
      content,
      sourceUri: `v1://${context.sourceName}/${name}.ndjson`,
      sourceClass: "v1_import",
      assertedBy: context.assertedBy,
      metadata: {
        v1Stream: name,
        fileName: `${name}.ndjson`,
        sha256: stat.sha256,
        bytes: stat.bytes,
        records: stat.records,
      },
    });
    sections.push(name);
  }
  if (inputs.length === 0) return;
  const result = await context.engine.recordEvidenceBatch(inputs, context.signer);
  context.summary.evidenceCreated += result.records.length;
  context.summary.skipped += result.blocked.length + result.duplicates.length;
  noteSkip(context.summary, "blocked_tombstone", result.blocked.length);
  noteSkip(context.summary, "duplicate", result.duplicates.length);
  const sectionByEvidence = new Map<string, V1StreamName>();
  for (const record of result.records) {
    context.summary.evidenceIds.push(record.id);
  }
  for (const record of [...result.records, ...result.duplicates]) {
    const name = record.metadata?.["v1Stream"];
    if (typeof name === "string") {
      sectionByEvidence.set(record.id, name as V1StreamName);
    }
  }
  for (const [evidenceId, name] of sectionByEvidence) {
    context.streamEvidence.set(name, evidenceId);
    persistIdMap(context.engine, context.importId, context.scopeId, "stream", [
      { v1Id: name, v2Id: evidenceId },
    ]);
  }
  // Stream anchors stay valid citation anchors for every imported belief, but
  // they are bookkeeping rows, not knowledge: archive them immediately so
  // recall, FTS, vectors and document listings stay free of `v1_import` noise.
  if (!context.keepStreamAnchors) {
    for (const name of sectionByEvidence.values()) {
      await context.engine.archiveEvidence(
        {
          scopeId: context.scopeId,
          sourcePrefix: `v1://${context.sourceName}/${name}.ndjson`,
        },
        context.signer,
      );
    }
  }
  // Sections whose batch entry was reported as blocked have no evidence row;
  // a fallback derived-from is then unavailable for that stream.
  const mapped = new Set(context.streamEvidence.keys());
  for (const name of sections) {
    if (!mapped.has(name)) {
      context.summary.warnings.push(
        `v1 stream ${name} provenance evidence was blocked or duplicated; beliefs fall back to document/chunk provenance`,
      );
    }
  }
}

// ---- step 5: evidence phases (documents, chunks) ----

async function runEvidencePhase(
  context: PhaseContext,
  phase: "documents" | "chunks",
  stats: Map<V1StreamName, V1SectionStat>,
  build: (row: Record<string, unknown>, index: number) => { input: EvidenceInput; v1Id: string } | undefined,
): Promise<void> {
  const section = PHASE_SECTION[phase];
  const metaKey = phase === "documents" ? "v1DocumentId" : "v1ChunkId";
  const mapKind = phase === "documents" ? "document" : "chunk";
  const total = stats.get(section)?.records ?? 0;
  const checkpoint = context.resume
    ? readCheckpoint(context.engine, context.importId, context.scopeId, phase)
    : undefined;
  if (checkpoint?.completed === 1) {
    context.onProgress?.({ phase, done: checkpoint.rows_done, skipped: true });
    return;
  }
  if (total === 0) {
    noteSkip(context.summary, "stream_absent");
    context.engine.writeGateway.transaction(() => {
      writeCheckpoint(context.engine, context.importId, context.scopeId, phase, 0, 0, true, context.now());
    });
    context.onProgress?.({ phase, done: 0, total, skipped: true });
    return;
  }
  let cursor = checkpoint?.cursor ?? 0;
  let processed = checkpoint?.rows_done ?? 0;

  let batch: EvidenceInput[] = [];
  const startIndex = cursor;
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    const inputs = batch;
    batch = [];
    const result = await context.engine.recordEvidenceBatch(inputs, context.signer);
    context.summary.evidenceCreated += result.records.length;
    context.summary.skipped += result.blocked.length + result.duplicates.length;
    noteSkip(context.summary, "blocked_tombstone", result.blocked.length);
    noteSkip(context.summary, "duplicate", result.duplicates.length);
    const mappings: Array<{ v1Id: string; v2Id: string }> = [];
    for (const record of result.records) {
      context.summary.evidenceIds.push(record.id);
    }
    // Duplicates already own an id (resume / re-run): mapping them keeps later
    // phases resolvable without re-reading documents or chunks.
    for (const record of [...result.records, ...result.duplicates]) {
      const raw = record.metadata?.[metaKey];
      if (typeof raw !== "string" || raw.length === 0) continue;
      mappings.push({ v1Id: raw, v2Id: record.id });
      if (phase === "chunks") {
        // v1 exports sometimes reference chunks compositely (`<doc>#<chunk>`,
        // the legacy importer's second `chunkEvidence` key). Persist that alias
        // so provenance refs resolve without re-reading documents or chunks.
        const documentId = record.metadata?.["documentId"];
        if (typeof documentId === "string" && documentId.length > 0) {
          mappings.push({ v1Id: `${documentId}#${raw}`, v2Id: record.id });
        }
      }
    }
    context.engine.writeGateway.transaction(() => {
      persistIdMap(context.engine, context.importId, context.scopeId, mapKind, mappings);
      writeCheckpoint(
        context.engine,
        context.importId,
        context.scopeId,
        phase,
        cursor,
        processed,
        false,
        context.now(),
      );
    });
    context.onProgress?.({ phase, done: processed, total });
  };

  for await (const { row, index } of streamV1Section(context.sourcePath, section)) {
    if (index < startIndex) continue;
    const built = build(row, index);
    if (!built) {
      context.summary.skipped += 1;
      noteSkip(context.summary, "missing_fields");
    } else {
      batch.push(built.input);
    }
    processed = index + 1;
    cursor = index + 1;
    if (batch.length >= context.batchSize) await flush();
  }
  await flush();
  context.engine.writeGateway.transaction(() => {
    writeCheckpoint(
      context.engine,
      context.importId,
      context.scopeId,
      phase,
      cursor,
      processed,
      true,
      context.now(),
    );
  });
  context.onProgress?.({ phase, done: processed, total });
}

// ---- step 5: belief phases (entities, relationships, communities) ----

async function runBeliefPhase(
  context: PhaseContext,
  phase: "entities" | "relationships" | "communities",
  stats: Map<V1StreamName, V1SectionStat>,
  build: (row: Record<string, unknown>, derivedFrom: string[]) => BeliefInput | undefined,
  onCreated?: (created: number) => void,
  onCommitted?: (entries: Array<{ input: BeliefInput; belief: BeliefRecord }>) => void,
): Promise<void> {
  const section = PHASE_SECTION[phase];
  const total = stats.get(section)?.records ?? 0;
  const checkpoint = context.resume
    ? readCheckpoint(context.engine, context.importId, context.scopeId, phase)
    : undefined;
  if (checkpoint?.completed === 1) {
    context.onProgress?.({ phase, done: checkpoint.rows_done, skipped: true });
    return;
  }
  if (total === 0) {
    noteSkip(context.summary, "stream_absent");
    context.engine.writeGateway.transaction(() => {
      writeCheckpoint(context.engine, context.importId, context.scopeId, phase, 0, 0, true, context.now());
    });
    context.onProgress?.({ phase, done: 0, total, skipped: true });
    return;
  }
  const startIndex = checkpoint?.cursor ?? 0;
  let cursor = startIndex;
  let processed = checkpoint?.rows_done ?? 0;

  let batch: BeliefInput[] = [];
  const flush = async (): Promise<void> => {
    if (batch.length === 0) return;
    const inputs = batch;
    batch = [];
    const result = await context.engine.assertBeliefBatch(inputs, context.signer);
    context.summary.beliefsCreated += result.beliefs.length;
    onCreated?.(result.beliefs.length);
    for (const belief of result.beliefs) context.summary.beliefIds.push(belief.id);
    if (onCommitted) {
      const inputByKey = new Map<string, BeliefInput>();
      for (const input of inputs) {
        inputByKey.set(`${input.claimKey}\u0000${input.content}`, input);
      }
      const committed: Array<{ input: BeliefInput; belief: BeliefRecord }> = [];
      for (const belief of result.beliefs) {
        const input = inputByKey.get(`${belief.claimKey}\u0000${belief.content}`);
        if (input) committed.push({ input, belief });
      }
      if (committed.length > 0) onCommitted(committed);
    }
    for (const failure of result.failed) {
      context.summary.skipped += 1;
      noteSkip(context.summary, "belief_failed");
      reportError(context.summary, `v1 ${phase} ${failure.claimKey}: ${failure.error}`);
    }
    context.engine.writeGateway.transaction(() => {
      writeCheckpoint(
        context.engine,
        context.importId,
        context.scopeId,
        phase,
        cursor,
        processed,
        false,
        context.now(),
      );
    });
    context.onProgress?.({ phase, done: processed, total });
  };

  for await (const { row, index } of streamV1Section(context.sourcePath, section)) {
    if (index < startIndex) continue;
    const derivedFrom = resolveDerivedFrom(context, row, section);
    if (derivedFrom.length === 0) {
      context.summary.skipped += 1;
      noteSkip(context.summary, "missing_provenance");
      processed = index + 1;
      cursor = index + 1;
      if (batch.length >= context.batchSize) await flush();
      continue;
    }
    const input = build(row, derivedFrom);
    if (!input) {
      context.summary.skipped += 1;
      noteSkip(context.summary, "missing_fields");
    } else {
      batch.push(input);
    }
    processed = index + 1;
    cursor = index + 1;
    if (batch.length >= context.batchSize) await flush();
  }
  await flush();
  context.engine.writeGateway.transaction(() => {
    writeCheckpoint(
      context.engine,
      context.importId,
      context.scopeId,
      phase,
      cursor,
      processed,
      true,
      context.now(),
    );
  });
  context.onProgress?.({ phase, done: processed, total });
}

// ---- step 5: retired entities ----

async function runRetiredPhase(
  context: PhaseContext,
  stats: Map<V1StreamName, V1SectionStat>,
): Promise<void> {
  const phase: StreamingImportPhase = "retired";
  const section = PHASE_SECTION[phase];
  const total = stats.get(section)?.records ?? 0;
  if (total === 0) {
    noteSkip(context.summary, "stream_absent");
    context.engine.writeGateway.transaction(() => {
      writeCheckpoint(context.engine, context.importId, context.scopeId, phase, 0, 0, true, context.now());
    });
    context.onProgress?.({ phase, done: 0, total, skipped: true });
    return;
  }
  const checkpoint = context.resume
    ? readCheckpoint(context.engine, context.importId, context.scopeId, phase)
    : undefined;
  if (checkpoint?.completed === 1) {
    context.onProgress?.({ phase, done: checkpoint.rows_done, skipped: true });
    return;
  }
  let cursor = checkpoint?.cursor ?? 0;
  let processed = checkpoint?.rows_done ?? 0;
  let handled = 0;

  for await (const { row, index } of streamV1Section(context.sourcePath, section)) {
    if (index < cursor) continue;
    const name = stringField(row, ["name", "label", "canonical_name"]);
    if (!name) {
      context.summary.skipped += 1;
      noteSkip(context.summary, "missing_fields");
    } else {
      context.engine.forget(
        {
          scopeId: context.scopeId,
          value: name,
          reason: "v1_import.retired_entity",
          cryptoShred: false,
        },
        context.signer,
      );
      const claimKey = `entity:${normalizeValueText(name)}`;
      const active = context.engine.writeGateway.get<{ id: string }>(
        `SELECT id FROM beliefs
         WHERE scope_id = ? AND claim_key = ? AND standing NOT IN ('retracted','superseded')
         LIMIT 1`,
        [context.scopeId, claimKey],
      );
      if (active) {
        context.engine.forget(
          {
            scopeId: context.scopeId,
            beliefId: active.id,
            reason: "v1_import.retired_entity",
            cryptoShred: false,
          },
          context.signer,
        );
      }
    }
    processed = index + 1;
    cursor = index + 1;
    handled += 1;
    if (handled >= context.batchSize) {
      handled = 0;
      context.engine.writeGateway.transaction(() => {
        writeCheckpoint(
          context.engine,
          context.importId,
          context.scopeId,
          phase,
          cursor,
          processed,
          false,
          context.now(),
        );
      });
      context.onProgress?.({ phase, done: processed, total });
    }
  }
  context.engine.writeGateway.transaction(() => {
    writeCheckpoint(
      context.engine,
      context.importId,
      context.scopeId,
      phase,
      cursor,
      processed,
      true,
      context.now(),
    );
  });
  context.onProgress?.({ phase, done: processed, total });
}

// ---------------------------------------------------------------------------
// entry point
// ---------------------------------------------------------------------------

/**
 * Stream a v1.0 archive (ZIP or extracted directory) into a v2 scope.
 *
 * Behaviour contract: `cortex/perf-ops@1` §2.2–§2.4. Identical semantics to
 * `CortexEngine.importV1Library()` for records, beliefs, relations and
 * retirements, with bounded memory and resumable phases.
 */
export async function runStreamingV1Import(
  engine: CortexEngine,
  zipOrNdjsonDir: string,
  scopeId: string,
  signer: PrincipalKeypair,
  options: StreamingV1ImportOptions = {},
): Promise<StreamingV1ImportSummary> {
  const startedAt = performance.now();
  const scope = engine.getScope(scopeId);
  if (!scope) {
    throw new CortexError("scope.not_found", `scope ${scopeId} does not exist`, { scopeId });
  }
  const principal = engine.writeGateway.getPrincipal(signer.principalId);
  if (!principal) {
    throw new CortexError(
      "principal.unknown",
      `principal ${signer.principalId} is not registered`,
    );
  }
  const { manifest, importId } = readV1Manifest(zipOrNdjsonDir);
  const dryRun = options.dryRun ?? false;
  const batchSize = clampBatchSize(options.batchSize);
  const resume = options.resume !== false;

  const summary: StreamingV1ImportSummary = {
    sourcePath: zipOrNdjsonDir,
    scopeId,
    dryRun,
    collections: 0,
    documents: 0,
    chunks: 0,
    entities: 0,
    retiredEntities: 0,
    relationships: 0,
    communities: 0,
    evidenceCreated: 0,
    beliefsCreated: 0,
    relationsCreated: 0,
    scopesCreated: 0,
    skipped: 0,
    skippedReasons: {},
    embeddingCompatible: true,
    warnings: [],
    errors: [],
    evidenceIds: [],
    beliefIds: [],
    phaseTimingsMs: {},
    totalElapsedMs: 0,
    recordsPerSecond: 0,
  };

  const userOnProgress = options.onProgress;
  const onProgress =
    userOnProgress !== undefined
      ? (event: StreamingV1ImportProgressEvent): void => {
          userOnProgress({ ...event, elapsedMs: roundTiming(performance.now() - startedAt) });
        }
      : undefined;

  const stats = new Map<V1StreamName, V1SectionStat>();
  const finalizeSummary = (): StreamingV1ImportSummary => {
    const totalElapsedMs = roundTiming(performance.now() - startedAt);
    summary.totalElapsedMs = totalElapsedMs;
    let totalRecords = 0;
    for (const name of V1_STREAMS) totalRecords += stats.get(name)?.records ?? 0;
    summary.recordsPerSecond =
      totalElapsedMs > 0 ? roundRate(totalRecords / (totalElapsedMs / 1000)) : 0;
    for (const phase of STREAMING_IMPORT_PHASES) {
      if (typeof summary.phaseTimingsMs[phase] !== "number") {
        summary.phaseTimingsMs[phase] = 0;
      }
    }
    return summary;
  };

  // ---- step 1: fail-closed embedder safety ----
  const safety = checkEmbedderSafety({
    engine,
    scopeId,
    manifest,
    dryRun,
    allowDefaultEmbedder: options.allowDefaultEmbedder === true,
  });
  summary.embeddingCompatible = safety.compatible;
  summary.warnings.push(...safety.warnings);

  // ---- step 2: streaming stat pass (dry-run counts + compact provenance) ----
  await timePhase(summary.phaseTimingsMs, "stat", async () => {
    for (const name of V1_STREAMS) {
      stats.set(name, await statV1Section(zipOrNdjsonDir, name));
    }
  });
  summary.collections = stats.get("collections")?.records ?? 0;
  summary.documents = stats.get("documents")?.records ?? 0;
  summary.chunks = stats.get("chunks")?.records ?? 0;
  summary.entities = stats.get("entities")?.records ?? 0;
  summary.retiredEntities = stats.get("retired_entities")?.records ?? 0;
  summary.relationships = stats.get("relationships")?.records ?? 0;
  summary.communities = stats.get("communities")?.records ?? 0;

  const nonEmptyStreams = V1_STREAMS.filter((name) => (stats.get(name)?.records ?? 0) > 0);
  if (dryRun) {
    summary.evidenceCreated =
      nonEmptyStreams.length + summary.documents + summary.chunks;
    summary.beliefsCreated =
      summary.entities + summary.relationships + summary.communities;
    summary.relationsCreated = summary.relationships;
    summary.skipped = summary.retiredEntities;
    for (const phase of STREAMING_IMPORT_PHASES) {
      const total = stats.get(PHASE_SECTION[phase])?.records ?? 0;
      if (total === 0) noteSkip(summary, "stream_absent");
      onProgress?.({ phase, done: total, total, skipped: total === 0 ? true : undefined });
    }
    return finalizeSummary();
  }

  // ---- step 3: additive checkpoint + id-map tables ----
  await timePhase(summary.phaseTimingsMs, "setup", () => {
    ensureImportTables(engine);
    const resetPhases = normalizeResetPhases(options.resetPhases);
    const phasesToReset =
      options.forceReimport === true ? [...STREAMING_IMPORT_PHASES] : resetPhases;
    if (phasesToReset.length > 0) {
      // Only checkpoint rows are cleared: evidence, beliefs, tombstones (OB-09)
      // and the v1→v2 id map stay exactly where they were.
      engine.writeGateway.transaction(() => {
        for (const phase of phasesToReset) {
          engine.writeGateway.run(
            `DELETE FROM import_checkpoints
             WHERE import_id = ? AND scope_id = ? AND phase = ?`,
            [importId, scopeId, phase],
          );
        }
      });
    }
  });
  const context: PhaseContext = {
    engine,
    signer,
    scopeId,
    importId,
    sourcePath: zipOrNdjsonDir,
    sourceName: basename(zipOrNdjsonDir),
    assertedBy: principal.principalId,
    batchSize,
    resume,
    keepStreamAnchors: options.keepStreamAnchors === true,
    now: () => Date.now(),
    summary,
    onProgress,
    streamEvidence: new Map<V1StreamName, string>(),
  };
  // ---- step 4: compact stream provenance evidence ----
  await timePhase(summary.phaseTimingsMs, "provenance", () =>
    recordStreamProvenance(context, stats),
  );

  // ---- step 5: batched, checkpointed phases ----
  await timePhase(summary.phaseTimingsMs, "documents", () =>
    runEvidencePhase(context, "documents", stats, (row, index) => {
    const documentId =
      stringField(row, ["id", "document_id", "doc_id", "slug"]) ?? `doc_${index}`;
    const content =
      stringField(row, ["content", "text", "body", "summary"]) ?? JSON.stringify(row);
    const sourceUri = stringField(row, ["uri", "url", "source_uri", "path"]);
    return {
      input: {
        scopeId,
        content,
        ...(sourceUri ? { sourceUri } : {}),
        sourceClass: "v1_document",
        assertedBy: context.assertedBy,
        metadata: { v1DocumentId: documentId },
      },
      v1Id: documentId,
    };
    }),
  );

  await timePhase(summary.phaseTimingsMs, "chunks", () =>
    runEvidencePhase(context, "chunks", stats, (row, index) => {
      // v1.0 writes chunk rows as `{ chunk: { id, content, ... }, document_id }`.
      // Unwrap the nested object and lift the row-level document_id so real v1
      // exports import without mirrored top-level fields. Flat rows still work.
      const nested = row["chunk"];
      const liftedDocumentId =
        typeof row["document_id"] === "string" ? { document_id: row["document_id"] } : {};
      const chunk: Record<string, unknown> =
        typeof nested === "object" && nested !== null && !Array.isArray(nested)
          ? { ...liftedDocumentId, ...(nested as Record<string, unknown>) }
          : row;
      const text = stringField(chunk, ["text", "content", "chunk", "body"]);
      if (!text) return undefined;
      const chunkId = stringField(chunk, ["id", "chunk_id"]) ?? `chunk_${index}`;
      const documentId = stringField(chunk, ["document_id", "doc_id", "documentId"]);
      const sourceUri =
        stringField(chunk, ["uri", "url", "source_uri"]) ??
        `v1://${context.sourceName}/chunks.ndjson#${chunkId}`;
      return {
        input: {
          scopeId,
          content: text,
          sourceUri,
          sourceClass: "v1_chunk",
          assertedBy: context.assertedBy,
          metadata: { v1ChunkId: chunkId, ...(documentId ? { documentId } : {}) },
        },
        v1Id: chunkId,
      };
    }),
  );

  await timePhase(summary.phaseTimingsMs, "entities", () =>
    runBeliefPhase(context, "entities", stats, (row, derivedFrom) => {
      if (derivedFrom.length === 0) return undefined;
      const name = stringField(row, ["name", "label", "canonical_name", "title"]);
      if (!name) return undefined;
      const description = stringField(row, ["description", "summary", "text"]) ?? name;
      const kind = stringField(row, ["type", "kind"]);
      return {
        scopeId,
        kind: "entity",
        claimKey: `entity:${normalizeValueText(name)}`,
        content: description,
        derivedFrom,
        entities: [{ name, ...(kind ? { kind } : {}) }],
        builderModel: "v1-import",
        builderEndpoint: "cortex-v1",
        metadata: { v1EntityId: stringField(row, ["id", "entity_id"]) ?? name },
      };
    }),
  );

  await timePhase(summary.phaseTimingsMs, "relationships", () =>
    runBeliefPhase(
      context,
      "relationships",
      stats,
      (row, derivedFrom) => {
        if (derivedFrom.length === 0) return undefined;
        const source = stringField(row, ["source", "from", "source_entity", "subject"]);
        const target = stringField(row, ["target", "to", "target_entity", "object"]);
        const predicate = stringField(row, [
          "rel_type",
          "type",
          "predicate",
          "relation",
          "label",
        ]);
        if (!source || !target || !predicate) return undefined;
        const content =
          stringField(row, ["description", "summary", "text"]) ??
          `${source} ${predicate} ${target}`;
        return {
          scopeId,
          kind: "relation",
          claimKey: `relation:${normalizeValueText(source)}:${normalizeValueText(predicate)}:${normalizeValueText(target)}`,
          content,
          derivedFrom,
          entities: [source, target],
          relations: [{ from: source, predicate, to: target }],
          builderModel: "v1-import",
          builderEndpoint: "cortex-v1",
        };
      },
      (created) => {
        summary.relationsCreated += created;
      },
    ),
  );

  const communityMeta = new Map<string, { name: string; entityNames: string[] }>();
  await timePhase(summary.phaseTimingsMs, "communities", () =>
    runBeliefPhase(
      context,
      "communities",
      stats,
      (row, derivedFrom) => {
        if (derivedFrom.length === 0) return undefined;
        const name =
          stringField(row, ["name", "title", "id", "community_id"]) ?? "community";
        const content =
          stringField(row, ["summary", "description", "content", "text"]) ?? JSON.stringify(row);
        const entityNames = stringArrayField(row, [
          "entities",
          "members",
          "entity_names",
          "entityNames",
        ]);
        const claimKey = `community:${normalizeValueText(name)}`;
        communityMeta.set(`${claimKey}\u0000${content}`, { name, entityNames });
        return {
          scopeId,
          kind: "community",
          claimKey,
          content,
          derivedFrom,
          builderModel: "v1-import",
          builderEndpoint: "cortex-v1",
        };
      },
      undefined,
      (entries) => {
        // `community_summaries` (and its FTS mirror) are populated immediately on
        // import, so the review UI and `searchCommunitySummaries()` have content
        // the moment the phase commits, and `pruneOrphanedCommunitySummaries()`
        // keeps them because they carry the imported belief id.
        for (const { input, belief } of entries) {
          const meta = communityMeta.get(`${input.claimKey}\u0000${input.content}`);
          const name = meta?.name ?? input.claimKey.replace(/^community:/u, "");
          engine.enrichmentStore.upsertCommunitySummary({
            scopeId,
            communityId: `v1:${normalizeValueText(name)}`,
            title: name,
            summary: input.content,
            entityNames: meta?.entityNames ?? [],
            evidenceIds: [...(input.derivedFrom ?? [])],
            size: input.derivedFrom?.length ?? 0,
            cohesion: 0,
            beliefId: belief.id,
            modelId: "v1-import",
          });
        }
      },
    ),
  );

  // §2.3: incidence degrees are maintained incrementally by `insertRelation`;
  // one authoritative rebuild at the end of the relations phase is enough. It
  // also runs on a resumed run that skipped the phase but whose scope already
  // holds relations.
  if (summary.relationsCreated > 0 || summary.relationships > 0) {
    await timePhase(summary.phaseTimingsMs, "recomputeDegrees", () =>
      engine.recomputeScopeDegrees(scopeId),
    );
  }

  await timePhase(summary.phaseTimingsMs, "retired", () => runRetiredPhase(context, stats));

  return finalizeSummary();
}
