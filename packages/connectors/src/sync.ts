/**
 * Connector sync orchestration.
 *
 * One function turns a plugin's delta stream into signed evidence:
 *
 * - unchanged items are skipped before any chunking (content-hash compare),
 * - modified items are diffed chunk-by-chunk: unchanged chunks are retained
 *   untouched (never retracted, or their value tombstones would block the very
 *   same text AND every vector/enrichment row would churn for nothing),
 *   vanished chunks are SUPERSEDED (`engine.supersedeEvidence`, an edit
 *   marker, no `OB-09` tombstone — so a later revert can re-record the text),
 *   new chunks are recorded,
 * - deleted items cascade through an exact-URI forget (never the substring
 *   `forgetBySourcePrefix`, which would clobber `documents/420` when deleting
 *   `documents/42`),
 * - the cursor advances only after a complete, non-aborted pass,
 * - failures are scrubbed of secrets and backed off exponentially,
 * - one in-memory lock and `AbortController` per source make concurrent syncs
 *   a clean 409 and stop a stuck sync immediately.
 *
 * Every write goes through `CortexEngine` (`recordEvidenceBatch` /
 * `supersedeEvidence` / `forget`) — the single write door (`OB-02`).
 */

import {
  CortexError,
  sha256Hex,
  type CortexEngine,
  type EvidenceInput,
  type PrincipalKeypair,
} from "@mocaos/cortex-core";

import type {
  SourceFreshnessLedger,
  SourceFreshnessTag,
  SourceSyncReceipt,
  SourceSyncStatus,
} from "./p70-source-freshness.ts";
import {
  reconcileConnectorSweepConservative,
  type ConservativeSweepStatus,
  type SyncObservedItem,
  type SyncReconcilePlan,
} from "./p77-sync-reconcile.ts";
import type { ConnectorRegistry } from "./registry.ts";
import { scrubConnectorSecrets, type ConnectorSourceStore } from "./store.ts";
import type {
  ConnectorDeltaEvent,
  ConnectorDocument,
  ConnectorPlugin,
  ConnectorSourceRecord,
  ConnectorSyncCursor,
  ConnectorSyncResult,
} from "./types.ts";

/** Source chunks above this many characters are split on structure. */
export const CONNECTOR_CHUNK_MAX_CHARS = 1800;

interface ActiveConnectorSync {
  controller: AbortController;
}

/** source id → in-flight sync. Presence is the lock. */
const activeSyncs = new Map<string, ActiveConnectorSync>();

/** True while a sync for this source is running (or has an abort pending). */
export function isConnectorSyncActive(sourceId: string): boolean {
  return activeSyncs.has(sourceId);
}

/**
 * Abort an in-flight sync and unlock the source immediately.
 *
 * The source is marked `error` / `Sync aborted` right away and the lock is
 * released before the generator unwinds, so an operator can retry (or a
 * scheduler can move on) without waiting for a stuck upstream request. The
 * cursor is never advanced by an aborted run.
 */
export function abortConnectorSync(sourceId: string, store: ConnectorSourceStore): boolean {
  const active = activeSyncs.get(sourceId);
  if (!active) return false;
  active.controller.abort();
  activeSyncs.delete(sourceId);
  // An aborted attempt is not a sync: status/error change, `last_synced_at`
  // and the cursor stay exactly where the last successful run left them.
  store.markStatus(sourceId, "error", { error: "Sync aborted" });
  return true;
}

export interface SyncConnectorSourceOptions {
  engine: CortexEngine;
  signer: PrincipalKeypair;
  store: ConnectorSourceStore;
  registry: ConnectorRegistry;
  sourceId: string;
  signal?: AbortSignal;
  /**
   * Optional recall-visible source freshness ledger (Wave 77). Attaching a
   * ledger records a receipt for this run; it never implies that the run was a
   * full-inventory sweep.
   */
  freshnessLedger?: SourceFreshnessLedger;
  /**
   * Explicit full-inventory sweep status. Omit for ordinary delta-only syncs:
   * unmentioned prior items stay live and only explicit upsert/delete events
   * apply. `"complete"` declares a complete full inventory; any other status
   * defers inferred absence and deletion.
   */
  sweepStatus?: ConservativeSweepStatus;
  /**
   * True when an explicit sweep stopped before observing every upstream item.
   * A truncated sweep never withdraws or forgets anything.
   */
  truncated?: boolean;
  /** Optional explicit enumeration/uncertainty metadata from the caller. */
  enumerationComplete?: boolean;
  partialSweep?: boolean;
  uncertaintyReason?: string;
}

/**
 * Outcome of one connector sync, plus the `sourceUri`s whose chunks actually
 * changed in this run.
 *
 * `changedSourceUris` lists the `sourceUri`s where this sync RECORDED new
 * active evidence or SUPERSEDED replaced chunks. It is deliberately an
 * additive extension of {@link ConnectorSyncResult} (not a new required field
 * on it) so every existing caller — HTTP handler, scheduler, tests — keeps
 * compiling unchanged while `maybeAutoEnrich` can later target only the files
 * that really changed instead of re-enriching the whole scope.
 *
 * Excluded on purpose: documents skipped by the content-hash compare (nothing
 * changed), documents whose chunks were all refused by value tombstones (or
 * came back as duplicates) with nothing superseded, and true upstream deletes
 * (nothing is left to enrich).
 */
export interface ConnectorSyncOutcome extends ConnectorSyncResult {
  changedSourceUris: string[];
  /** Recall-visible freshness tag when a freshness ledger was supplied. */
  freshnessTag?: SourceFreshnessTag;
  /** Signed/content-addressed sync receipt when a ledger was supplied. */
  freshnessReceipt?: SourceSyncReceipt;
  /** Conservative rename-safe sweep reconciliation plan. */
  reconcilePlan?: SyncReconcilePlan;
}

const SWEEP_STATUS_VALUES: readonly ConservativeSweepStatus[] = [
  "complete",
  "partial",
  "aborted",
  "auth_revoked",
  "error",
];

function isConservativeSweepStatus(value: unknown): value is ConservativeSweepStatus {
  return typeof value === "string" && (SWEEP_STATUS_VALUES as readonly string[]).includes(value);
}

function readEventSweepSignals(event: ConnectorDeltaEvent): {
  sweepStatus?: ConservativeSweepStatus;
  truncated?: boolean;
  explicit: boolean;
  uncertaintyReason?: string;
} {
  const record = event as unknown as Record<string, unknown>;
  const metadata =
    record.metadata !== null && typeof record.metadata === "object" && !Array.isArray(record.metadata)
      ? (record.metadata as Record<string, unknown>)
      : undefined;
  const rawStatus = record.sweep_status ?? record.sweepStatus ?? metadata?.sweep_status ?? metadata?.sweepStatus;
  const rawTruncated = record.truncated ?? metadata?.truncated;
  const rawComplete =
    record.enumerationComplete ?? record.enumeration_complete ??
    metadata?.enumerationComplete ?? metadata?.enumeration_complete;
  const rawPartial =
    record.partialSweep ?? record.partial_sweep ??
    metadata?.partialSweep ?? metadata?.partial_sweep;
  const rawReason =
    record.uncertaintyReason ?? record.uncertainty_reason ??
    metadata?.uncertaintyReason ?? metadata?.uncertainty_reason;
  const explicit =
    rawStatus !== undefined ||
    rawTruncated !== undefined ||
    rawComplete !== undefined ||
    rawPartial !== undefined;
  const incomplete =
    rawTruncated === true ||
    rawComplete === false ||
    rawPartial === true ||
    (isConservativeSweepStatus(rawStatus) && rawStatus !== "complete");
  let sweepStatus = isConservativeSweepStatus(rawStatus) ? rawStatus : undefined;
  if (incomplete && sweepStatus === undefined) sweepStatus = "partial";
  if (rawComplete === true && rawStatus === undefined && !incomplete) sweepStatus = "complete";
  return {
    ...(sweepStatus !== undefined ? { sweepStatus } : {}),
    ...(typeof rawTruncated === "boolean"
      ? { truncated: rawTruncated }
      : incomplete
        ? { truncated: true }
        : {}),
    explicit,
    ...(typeof rawReason === "string" && rawReason.length > 0
      ? { uncertaintyReason: rawReason }
      : incomplete
        ? { uncertaintyReason: "truncated_walk" }
        : {}),
  };
}

function freshnessStatusForSweep(
  sweepStatus: ConservativeSweepStatus,
  truncated: boolean,
): SourceSyncStatus {
  if (sweepStatus === "auth_revoked") return "auth_revoked";
  if (sweepStatus === "error" || sweepStatus === "aborted") return "error";
  if (sweepStatus === "partial" || truncated) return "partial";
  return "complete";
}

function looksLikeAuthRevoked(error: unknown, message: string): boolean {
  if (error instanceof CortexError && error.code === "connector_auth_failed") return true;
  return /\b401\b|unauthorized|rejected the api token|invalid (?:api )?token|auth[_ ]revoked/iu.test(
    message,
  );
}

function emptyResult(
  source: ConnectorSourceRecord,
  elapsedMs: number,
): ConnectorSyncOutcome {
  return {
    sourceId: source.id,
    pluginId: source.pluginId,
    scopeId: source.scopeId,
    itemsUpserted: 0,
    itemsSkipped: 0,
    itemsDeleted: 0,
    itemsBlocked: 0,
    evidenceCount: 0,
    elapsedMs,
    sweepStatus: "complete",
    enumerationComplete: true,
    partialSweep: false,
    truncated: false,
    changedSourceUris: [],
  };
}

interface ConnectorChunk {
  headingPath: string[];
  /** Breadcrumb prefix + body: the text that is signed as Evidence. */
  context: string;
  content: string;
  startLine: number;
  endLine: number;
}

interface ContentBlock {
  text: string;
  headingPath: string[];
  startLine: number;
  endLine: number;
  /** A block containing a fenced code block is never split. */
  atomic: boolean;
}

/**
 * One open heading level.
 *
 * Stacking `(level, title)` pairs instead of bare titles keeps the breadcrumb
 * honest when a document starts below H1 (a changelog that opens at `##`) or
 * skips a level (`#` → `###`): the stack is popped by level, never by index.
 */
interface HeadingFrame {
  level: number;
  title: string;
}

const CONNECTOR_HEADING_RE = /^(#{1,4})\s+(.+?)\s*#*\s*$/;
const CONNECTOR_FENCE_RE = /^\s{0,3}(`{3,}|~{3,})/;

interface FenceMarker {
  char: string;
  length: number;
}

function fenceMarker(line: string): FenceMarker | undefined {
  const match = CONNECTOR_FENCE_RE.exec(line);
  if (!match) return undefined;
  const fence = match[1] as string;
  return { char: fence[0] as string, length: fence.length };
}

function isFenceClose(line: string, open: FenceMarker): boolean {
  const marker = fenceMarker(line);
  return marker !== undefined && marker.char === open.char && marker.length >= open.length;
}

function splitContentBlocks(text: string): ContentBlock[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ContentBlock[] = [];
  const headingStack: HeadingFrame[] = [];
  let pendingHeadings: string[] = [];
  let buffer: string[] = [];
  let startLine = 0;
  let endLine = 0;
  let blockAtomic = false;
  let fence: FenceMarker | undefined;

  const flush = (): void => {
    if (buffer.some((line) => line.trim().length > 0)) {
      blocks.push({
        text: buffer.join("\n").replace(/^\n+|\n+$/g, ""),
        headingPath: headingStack.map((frame) => frame.title),
        startLine: startLine === 0 ? 1 : startLine,
        endLine: endLine === 0 ? startLine : endLine,
        atomic: blockAtomic,
      });
      buffer = [];
      pendingHeadings = [];
      startLine = 0;
      endLine = 0;
      blockAtomic = false;
      return;
    }
    buffer = [];
    startLine = 0;
    endLine = 0;
    blockAtomic = false;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    const lineNo = index + 1;

    if (fence) {
      // Inside a fence: `# comment` is body text, blank lines never split the
      // block, and the block stays atomic until the closing marker.
      endLine = lineNo;
      buffer.push(line);
      if (isFenceClose(line, fence)) fence = undefined;
      continue;
    }

    const marker = fenceMarker(line);
    if (marker) {
      // A fence always starts a fresh atomic block so it is never split.
      flush();
      const pending = pendingHeadings;
      pendingHeadings = [];
      startLine = lineNo;
      if (pending.length > 0) buffer.push(...pending);
      blockAtomic = true;
      fence = marker;
      endLine = lineNo;
      buffer.push(line);
      continue;
    }

    const heading = CONNECTOR_HEADING_RE.exec(line);
    if (heading) {
      flush();
      const level = (heading[1] as string).length;
      // Pop every open heading at this level or deeper, then push — the stack
      // is keyed by level, so `##` never lands under a stale sibling `##`.
      while (
        headingStack.length > 0 &&
        (headingStack[headingStack.length - 1] as HeadingFrame).level >= level
      ) {
        headingStack.pop();
      }
      headingStack.push({ level, title: (heading[2] as string).trim() });
      // The heading marker travels with the following block so a one-chunk
      // document keeps its `# Title` line verbatim.
      pendingHeadings.push(line.trim());
      continue;
    }
    if (line.trim().length === 0) {
      flush();
      continue;
    }
    if (startLine === 0) {
      startLine = lineNo;
      if (pendingHeadings.length > 0) buffer.push(...pendingHeadings);
      pendingHeadings = [];
    }
    endLine = lineNo;
    buffer.push(line);
  }
  flush();
  if (pendingHeadings.length > 0) {
    blocks.push({
      text: pendingHeadings.join("\n"),
      headingPath: headingStack.map((frame) => frame.title),
      startLine: lines.length,
      endLine: lines.length,
      atomic: false,
    });
  }
  return blocks;
}

function splitOversizedBlock(block: ContentBlock, maxChars: number): ContentBlock[] {
  if (block.atomic) return [block];
  const lines = block.text.split("\n");
  const pieces: ContentBlock[] = [];
  let current: string[] = [];
  let currentLength = 0;
  let currentStart = block.startLine;
  let currentEnd = block.startLine;

  const flush = (): void => {
    if (current.length > 0) {
      pieces.push({
        text: current.join("\n"),
        headingPath: block.headingPath.slice(),
        startLine: currentStart,
        endLine: currentEnd,
        atomic: false,
      });
    }
    current = [];
    currentLength = 0;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    if (line.length > maxChars) {
      flush();
      const lineNo = Math.min(block.startLine + index, block.endLine);
      for (let offset = 0; offset < line.length; offset += maxChars) {
        pieces.push({
          text: line.slice(offset, offset + maxChars),
          headingPath: block.headingPath.slice(),
          startLine: lineNo,
          endLine: lineNo,
          atomic: false,
        });
      }
      continue;
    }
    const added = current.length === 0 ? line.length : line.length + 1;
    if (currentLength + added > maxChars) flush();
    if (current.length === 0) currentStart = Math.min(block.startLine + index, block.endLine);
    currentEnd = Math.min(block.startLine + index, block.endLine);
    current.push(line);
    currentLength = current.length === 1 ? line.length : currentLength + added;
  }
  flush();
  return pieces.filter((piece) => piece.text.trim().length > 0);
}

/**
 * Structural chunker for connector documents.
 *
 * Keeps Markdown heading breadcrumbs on every chunk, keeps fenced code blocks
 * atomic (a `# comment` inside a fence is body text, never a heading), and
 * never splits inside a blank-line paragraph unless the paragraph alone
 * exceeds `maxChars`. A document below the limit yields exactly one chunk.
 */
export function chunkConnectorContent(
  text: string,
  maxChars: number = CONNECTOR_CHUNK_MAX_CHARS,
): ConnectorChunk[] {
  const normalized = text.replace(/\r\n?/g, "\n");
  if (normalized.trim().length === 0) return [];
  const blocks = splitContentBlocks(normalized).flatMap((block) =>
    !block.atomic && block.text.length > maxChars ? splitOversizedBlock(block, maxChars) : [block],
  );

  const chunks: ConnectorChunk[] = [];
  let current: ContentBlock | undefined;

  const push = (block: ContentBlock): void => {
    const breadcrumb = block.headingPath.join(" > ");
    chunks.push({
      headingPath: block.headingPath.slice(),
      content: block.text,
      context: breadcrumb.length > 0 ? `${breadcrumb}\n\n${block.text}` : block.text,
      startLine: block.startLine,
      endLine: block.endLine,
    });
  };

  for (const block of blocks) {
    if (block.text.trim().length === 0) continue;
    if (block.atomic) {
      if (current) {
        push(current);
        current = undefined;
      }
      push(block);
      continue;
    }
    if (!current) {
      current = { ...block, headingPath: block.headingPath.slice() };
      continue;
    }
    const joinedLength = current.text.length + 2 + block.text.length;
    const sameSection =
      current.headingPath.join("\u0000") === block.headingPath.join("\u0000");
    if (sameSection && joinedLength <= maxChars) {
      current.text = `${current.text}\n\n${block.text}`;
      current.endLine = block.endLine;
      continue;
    }
    push(current);
    current = { ...block, headingPath: block.headingPath.slice() };
  }
  if (current) push(current);
  return chunks;
}

/**
 * Build the evidence inputs for one document.
 *
 * Small documents stay one record; documents above `CONNECTOR_CHUNK_MAX_CHARS`
 * are chunked structurally (headings and fenced code preserved) so recall gets
 * contextual breadcrumbs instead of one oversized record.
 */
export function buildConnectorEvidenceInputs(
  source: ConnectorSourceRecord,
  pluginId: string,
  doc: ConnectorDocument,
): EvidenceInput[] {
  const content = String(doc.content ?? "");
  if (content.trim().length === 0) return [];

  const chunks = chunkConnectorContent(content, CONNECTOR_CHUNK_MAX_CHARS);

  return chunks.map((chunk) => {
    const input: EvidenceInput = {
      scopeId: source.scopeId,
      content: chunk.context,
      sourceUri: doc.sourceUri,
      sourceClass: pluginId,
      metadata: {
        connectorId: source.id,
        pluginId,
        externalId: doc.externalId,
        title: doc.title,
        contentHash: doc.contentHash,
        ...doc.metadata,
        chunkId: `ch_${sha256Hex(`${doc.sourceUri}\0${chunk.headingPath.join(" > ")}\0${chunk.content}`)}`,
        headingPath: chunk.headingPath,
        startLine: chunk.startLine,
        endLine: chunk.endLine,
        chunkHash: sha256Hex(chunk.content),
      },
    };
    if (doc.validAt !== undefined) input.validAt = doc.validAt;
    return input;
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Retract every active chunk of EXACTLY one `sourceUri`.
 *
 * `engine.forgetBySourcePrefix()` matches with `substr(source_uri, 1, n) = prefix`,
 * so `…/documents/42` also matches `…/documents/420`. Connector provenance ids
 * have that shape, so deletes and updates must retract by exact URI only.
 */
export function forgetExactSourceUri(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  sourceUri: string,
  reason: string,
): number {
  let forgotten = 0;
  for (let pass = 0; pass < 100; pass += 1) {
    const exact = engine
      .listEvidenceBySource(scopeId, sourceUri, 500)
      .filter((record) => record.sourceUri === sourceUri);
    if (exact.length === 0) break;
    for (const record of exact) {
      engine.forget({ scopeId, evidenceId: record.id, reason }, signer);
      forgotten += 1;
    }
    if (exact.length < 500) break;
  }
  return forgotten;
}

interface ChunkDiff {
  /** Chunks that are not active yet and must be recorded. */
  toRecord: EvidenceInput[];
  forgotten: number;
  retained: number;
}

/**
 * Per-sync index of how many evidence rows each `(sourceUri, contentHash)`
 * already owns (ACTIVE **and** RETRACTED).
 *
 * It exists because a `v1 → v2 → v1` revert re-records the exact text of an
 * earlier version: the superseded `v1` row still owns the content-addressed
 * evidence id, so `recordEvidenceBatch()` would return the retracted row as a
 * duplicate instead of recording a new active one. A generation counter keeps
 * the re-record deterministic for crash-safe retries.
 *
 * Counts are loaded LAZILY, once per source URI that actually has chunks to
 * record, with a single `GROUP BY content_hash` count (`loadStoredChunkCounts`)
 * — no `engine.listEvidence(scopeId, true)` AES-GCM decryption scan, and a sync
 * that records nothing issues zero `evidence` queries.
 */
interface ContentGenerations {
  /** `${sourceUri}\u0000${contentHash}` → rows already stored. */
  counts: Map<string, number>;
  /** Source URIs whose stored counts were already loaded from SQLite. */
  loaded: Set<string>;
}

function createGenerations(): ContentGenerations {
  return { counts: new Map(), loaded: new Set() };
}

/** `${sourceUri}\u0000${contentHash}` → rows already stored for that source. */
function generationKey(sourceUri: string, contentHash: string): string {
  return `${sourceUri}\u0000${contentHash}`;
}

/**
 * Load how many rows one exact `sourceUri` already stores per content hash.
 *
 * A plain SQL count: no content decryption, no full-scope scan, one query per
 * source URI that genuinely records chunks in this sync.
 */
function loadStoredChunkCounts(
  engine: CortexEngine,
  scopeId: string,
  sourceUri: string,
  generations: ContentGenerations,
): void {
  if (generations.loaded.has(sourceUri)) return;
  generations.loaded.add(sourceUri);
  const rows = engine.db
    .prepare(
      `SELECT content_hash, COUNT(*) AS n FROM evidence
       WHERE scope_id = ? AND source_uri = ?
       GROUP BY content_hash`,
    )
    .all<{ content_hash: string; n: number }>(scopeId, sourceUri);
  for (const row of rows) {
    generations.counts.set(generationKey(sourceUri, row.content_hash), Number(row.n));
  }
}

/**
 * Deterministic, non-colliding id for a chunk that replaces an already stored
 * (retracted) row of the same source and text.
 */
function revertedChunkId(
  scopeId: string,
  sourceUri: string,
  contentHash: string,
  generation: number,
): string {
  return `connchunk_${sha256Hex(
    `${scopeId}\u0000${sourceUri}\u0000${contentHash}\u0000${generation}`,
  ).slice(0, 24)}`;
}

/**
 * Retract every ACTIVE chunk of EXACTLY one `sourceUri` as an EDIT.
 *
 * Used when a document is temporarily cleared upstream (empty content): the
 * old chunks are superseded (no `OB-09` tombstone), so restoring the document
 * later re-ingests its text cleanly. A true delete keeps
 * {@link forgetExactSourceUri}.
 */
export function supersedeExactSourceUri(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  sourceUri: string,
  reason: string,
): number {
  let superseded = 0;
  for (let pass = 0; pass < 100; pass += 1) {
    const exact = engine
      .listEvidenceBySource(scopeId, sourceUri, 500)
      .filter((record) => record.sourceUri === sourceUri);
    if (exact.length === 0) break;
    for (const record of exact) {
      engine.supersedeEvidence({ scopeId, evidenceId: record.id, reason }, signer);
      superseded += 1;
    }
    if (exact.length < 500) break;
  }
  return superseded;
}

/**
 * Diff one document's new chunk set against its currently active chunks.
 *
 * Unchanged chunks are RETAINED untouched: their evidence rows, vectors and
 * `enrichment_state` rows stay exactly as they are (zero re-embedding, zero
 * LLM re-enrichment), and no tombstone is written for the very same text.
 *
 * A vanished chunk is *superseded* (`engine.supersedeEvidence`), not
 * forgotten: an edited document replaced it, it did not ban the value.
 * `forget()` writes a permanent value-keyed tombstone (`OB-09`), which would
 * make every `v1 → v2 → v1` edit/revert impossible. Genuine deletions
 * (document removed upstream, explicit human `forget`) keep going through
 * `forget()` and stay permanently blocked.
 *
 * This is the exact contract `packages/feeders/src/github-sync.ts` uses for
 * git repositories, so both feeders retract edits identically.
 */
function applyChunkDiff(
  engine: CortexEngine,
  signer: PrincipalKeypair,
  scopeId: string,
  sourceUri: string,
  inputs: readonly EvidenceInput[],
  generations: ContentGenerations,
): ChunkDiff {
  const newHashes = new Set(inputs.map((input) => sha256Hex(String(input.content))));
  const retained = new Set<string>();
  let forgotten = 0;

  for (let pass = 0; pass < 100; pass += 1) {
    const exact = engine
      .listEvidenceBySource(scopeId, sourceUri, 500)
      .filter((record) => record.sourceUri === sourceUri);
    if (exact.length === 0) break;
    let progress = 0;
    for (const record of exact) {
      const hash =
        typeof record.contentHash === "string" && record.contentHash.length > 0
          ? record.contentHash
          : sha256Hex(record.content ?? "");
      if (newHashes.has(hash)) {
        retained.add(hash);
        continue;
      }
      // Supersession, not a ban: no `tombstones` row is written (`OB-09`).
      engine.supersedeEvidence(
        { scopeId, evidenceId: record.id, reason: "updated in connector source" },
        signer,
      );
      forgotten += 1;
      progress += 1;
    }
    // `listEvidenceBySource` caps at 500 rows; keep paging by retracting what is
    // gone. Without progress the remaining rows are all retained (a single
    // document with >500 retained chunks), which is a safe stopping point.
    if (exact.length < 500 || progress === 0) break;
  }

  const newChunks = inputs.filter(
    (input) => !retained.has(sha256Hex(String(input.content))),
  );
  if (newChunks.length === 0) return { toRecord: [], forgotten, retained: retained.size };

  // A revert to an earlier version re-records text whose stored (retracted)
  // row still owns the default derived id; give it a deterministic generation
  // suffix. Counts are loaded lazily, once per source URI that records chunks.
  loadStoredChunkCounts(engine, scopeId, sourceUri, generations);
  const toRecord = newChunks.map((input) => {
    const contentHash = sha256Hex(String(input.content));
    const key = generationKey(sourceUri, contentHash);
    const generation = generations.counts.get(key) ?? 0;
    // ALWAYS bump the counter for every queued chunk — including generation 0,
    // which records under the default derived id. A single sync may queue the
    // same text more than once (`[B, C, B]` for one URI): the first `B` owns
    // the derived id, so the second `B` must take generation 1 or
    // `recordEvidenceBatch()` would return the just-retracted row as a
    // duplicate and silently drop the document.
    generations.counts.set(key, generation + 1);
    if (generation === 0) return input;
    return {
      ...input,
      evidenceId: revertedChunkId(scopeId, sourceUri, contentHash, generation),
    };
  });
  return { toRecord, forgotten, retained: retained.size };
}

/**
 * Run one incremental sync for a connector source.
 *
 * Throws `conflict` when another sync for the same source is running,
 * `not_found` for unknown sources/plugins, `aborted` when the run was aborted,
 * and `connector_sync_failed` (scrubbed) for upstream failures.
 */
export async function syncConnectorSource(
  options: SyncConnectorSourceOptions,
): Promise<ConnectorSyncOutcome> {
  const started = Date.now();
  const { engine, signer, store, registry, sourceId, signal } = options;

  if (activeSyncs.has(sourceId)) {
    throw new CortexError("conflict", "connector sync already running");
  }

  const controller = new AbortController();
  const active: ActiveConnectorSync = { controller };
  activeSyncs.set(sourceId, active);
  const release = (): void => {
    if (activeSyncs.get(sourceId) === active) activeSyncs.delete(sourceId);
  };

  const forwardAbort = (): void => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", forwardAbort, { once: true });
  }

  let secrets: Record<string, string> = {};

  try {
    const source = store.get(sourceId);
    if (!source) {
      throw new CortexError("not_found", `connector source ${sourceId} not found`);
    }
    const plugin = registry.get(source.pluginId);
    if (!plugin) {
      throw new CortexError(
        "not_found",
        `connector plugin ${source.pluginId} is not registered`,
      );
    }
    plugin.validateConfig(source.config);

    secrets = store.decryptSecretsFor(sourceId);
    const cursor = store.getCursor(sourceId);
    const priorHashes = { ...cursor.itemHashes };
    const priorSourceUris = { ...(cursor.itemSourceUris ?? {}) };
    const working: ConnectorSyncCursor = {
      itemHashes: { ...cursor.itemHashes },
      ...(cursor.itemSourceUris !== undefined
        ? { itemSourceUris: { ...cursor.itemSourceUris } }
        : {}),
    };
    if (cursor.cursor !== undefined) working.cursor = cursor.cursor;

    store.markStatus(sourceId, "syncing");

    const result = emptyResult(source, 0);

    // Lazy per-source-URI index (see `ContentGenerations`): opaque here, it is
    // populated with one `GROUP BY` count only for a `sourceUri` that actually
    // has chunks to record, so a no-op sync runs zero `evidence` queries and
    // never decrypts a full scope.
    const generations = createGenerations();
    const changedSourceUris = new Set<string>();

    let activeSweepStatus: ConservativeSweepStatus = options.sweepStatus ?? "complete";
    const callerTruncated =
      options.truncated === true ||
      options.enumerationComplete === false ||
      options.partialSweep === true;
    let activeTruncated = callerTruncated;
    if (options.enumerationComplete === false || options.partialSweep === true) {
      if (activeSweepStatus === "complete") activeSweepStatus = "partial";
    }
    let uncertaintyReason: string | undefined = options.uncertaintyReason;
    // Freshness receipt recording is independent from full-inventory sweep
    // semantics: a supplied ledger NEVER implies that the caller observed the
    // whole upstream corpus. Only an explicit sweep status/truncation signal
    // (from options or a plugin event) turns on absence reconciliation.
    let explicitSweepSignal =
      options.sweepStatus !== undefined ||
      options.truncated === true ||
      options.enumerationComplete !== undefined ||
      options.partialSweep !== undefined;
    const observedByExternalId = new Map<string, SyncObservedItem>();
    const deleteEvents: Array<{
      externalId: string;
      sourceUri: string;
      contentHash?: string;
    }> = [];
    const deletedExternalIds = new Set<string>();

    const inferPriorSourceUri = (externalId: string): string | undefined => {
      const row = engine.db
        .prepare(
          `SELECT source_uri FROM evidence
           WHERE scope_id = ? AND status = 'active'
             AND metadata_json LIKE ? AND metadata_json LIKE ?
           LIMIT 1`,
        )
        .get<{ source_uri: string | null }>(
          source.scopeId,
          `%"connectorId":${JSON.stringify(source.id)}%`,
          `%"externalId":${JSON.stringify(externalId)}%`,
        );
      return typeof row?.source_uri === "string" && row.source_uri.length > 0
        ? row.source_uri
        : undefined;
    };

    for await (const event of plugin.fetchDelta(
      source.config,
      secrets,
      working,
      controller.signal,
    )) {
      if (controller.signal.aborted) break;

      const eventSweep = readEventSweepSignals(event);
      if (eventSweep.explicit) explicitSweepSignal = true;
      if (eventSweep.sweepStatus !== undefined) {
        activeSweepStatus = eventSweep.sweepStatus;
        explicitSweepSignal = true;
      }
      if (eventSweep.truncated === true) {
        activeTruncated = true;
        explicitSweepSignal = true;
      }
      if (eventSweep.truncated === false && eventSweep.sweepStatus === "complete" && !activeTruncated) {
        // Explicit complete, untruncated enumeration.
        activeTruncated = false;
      }
      if (eventSweep.uncertaintyReason !== undefined) uncertaintyReason = eventSweep.uncertaintyReason;
      if (event.kind === "sweep") {
        const sweepObserved = (event as unknown as { observedItems?: unknown }).observedItems;
        if (Array.isArray(sweepObserved)) {
          for (const raw of sweepObserved) {
            if (raw === null || typeof raw !== "object") continue;
            const item = raw as Record<string, unknown>;
            if (
              typeof item["externalId"] !== "string" ||
              item["externalId"].length === 0 ||
              typeof item["sourceUri"] !== "string" ||
              typeof item["contentHash"] !== "string"
            ) {
              continue;
            }
            if (deletedExternalIds.has(item["externalId"])) continue;
            observedByExternalId.set(item["externalId"], {
              externalId: item["externalId"],
              sourceUri: item["sourceUri"],
              contentHash: item["contentHash"],
              ...(typeof item["revision"] === "string"
                ? { revision: item["revision"] }
                : {}),
            });
          }
        }
        if (eventSweep.sweepStatus === "partial" || activeTruncated) {
          if (activeSweepStatus === "complete") activeSweepStatus = "partial";
        }
        continue;
      }

      if (event.kind === "upsert") {
        const doc = event.doc;
        const revisionCandidate =
          doc.metadata !== undefined && typeof doc.metadata["revision"] === "string"
            ? (doc.metadata["revision"] as string)
            : doc.metadata !== undefined && typeof doc.metadata["revisionHash"] === "string"
              ? (doc.metadata["revisionHash"] as string)
              : undefined;
        observedByExternalId.set(doc.externalId, {
          externalId: doc.externalId,
          sourceUri: doc.sourceUri,
          contentHash: doc.contentHash,
          ...(revisionCandidate !== undefined ? { revision: revisionCandidate } : {}),
        });
        const priorHash = priorHashes[doc.externalId];
        const priorUri =
          priorSourceUris[doc.externalId] ?? inferPriorSourceUri(doc.externalId);
        if (
          priorHash !== undefined &&
          priorHash === doc.contentHash &&
          (priorUri === undefined || priorUri === doc.sourceUri)
        ) {
          result.itemsSkipped += 1;
          continue;
        }
        // Diff-based update: retain chunks whose text is already active,
        // supersede only vanished chunks (edit marker, no `OB-09` tombstone),
        // record only genuinely new chunks. Never forget-then-re-record, or the
        // engine's value tombstones block every unchanged chunk forever.
        const inputs = buildConnectorEvidenceInputs(source, plugin.id, doc);
        if (inputs.length > 0) {
          const diff = applyChunkDiff(
            engine,
            signer,
            source.scopeId,
            doc.sourceUri,
            inputs,
            generations,
          );
          if (diff.toRecord.length > 0) {
            const batch = await engine.recordEvidenceBatch(diff.toRecord, signer);
            result.evidenceCount += batch.records.length + batch.duplicates.length;
            result.itemsBlocked += batch.blocked.length;
            // Only a document that really wrote active evidence (or replaced
            // chunks) is "changed": all-blocked / all-duplicate writes with
            // nothing superseded are not worth enriching again.
            if (batch.records.length > 0 || diff.forgotten > 0) {
              changedSourceUris.add(doc.sourceUri);
            }
          } else if (diff.forgotten > 0) {
            changedSourceUris.add(doc.sourceUri);
          }
        } else {
          // The document became empty upstream: supersede its chunks (an edit,
          // not a ban), so text restored later re-ingests cleanly.
          const superseded = supersedeExactSourceUri(
            engine,
            signer,
            source.scopeId,
            doc.sourceUri,
            "updated in connector source",
          );
          if (superseded > 0) changedSourceUris.add(doc.sourceUri);
        }
        working.itemHashes[doc.externalId] = doc.contentHash;
        working.itemSourceUris = {
          ...(working.itemSourceUris ?? {}),
          [doc.externalId]: doc.sourceUri,
        };
        result.itemsUpserted += 1;
        continue;
      }

      // Buffer deletes until sweep reconciliation: a partial/truncated sweep
      // must never infer deletion or tombstone a still-live upstream document.
      deleteEvents.push({
        externalId: event.externalId,
        sourceUri: event.sourceUri,
        ...(event.contentHash !== undefined ? { contentHash: event.contentHash } : {}),
      });
      deletedExternalIds.add(event.externalId);
      observedByExternalId.delete(event.externalId);
    }

    if (controller.signal.aborted) {
      throw new CortexError("aborted", "Sync aborted");
    }

    // Conservative sweep reconciliation: only a complete, untruncated sweep
    // may emit withdraw/forget; incomplete sweeps defer absence and preserve
    // both evidence and cursor itemHashes.
    const deleteUriByExternalId = new Map(
      deleteEvents.map((entry) => [entry.externalId, entry.sourceUri] as const),
    );
    const priorItems: SyncObservedItem[] = Object.entries(priorHashes).map(
      ([externalId, contentHash]) => ({
        externalId,
        sourceUri:
          priorSourceUris[externalId] ??
          inferPriorSourceUri(externalId) ??
          deleteUriByExternalId.get(externalId) ??
          observedByExternalId.get(externalId)?.sourceUri ??
          "",
        contentHash,
      }),
    );
    const observedItems = Array.from(observedByExternalId.values()).filter(
      (item) => !deletedExternalIds.has(item.externalId),
    );
    // Incremental/delta plugins emit only changed documents; unmentioned prior
    // items are assumed still live so a plain delta pass (even with a freshness
    // ledger attached) never infers absence. Only an explicit sweep signal
    // turns on full conservative sweep reconciliation.
    const observedForPlan = [...observedItems];
    if (!explicitSweepSignal) {
      const observedIds = new Set(observedItems.map((item) => item.externalId));
      for (const priorItem of priorItems) {
        if (deletedExternalIds.has(priorItem.externalId)) continue;
        if (!observedIds.has(priorItem.externalId)) observedForPlan.push(priorItem);
      }
    }
    const plan = reconcileConnectorSweepConservative({
      prior: priorItems,
      observed: observedForPlan,
      sweepStatus: activeSweepStatus,
      truncated: activeTruncated,
    });
    result.reconcilePlan = plan;

    for (const action of plan.actions) {
      if (action.kind === "supersede_move") {
        const priorSourceUri = action.priorSourceUri ?? action.sourceUri;
        const matchedPrior = priorItems.find(
          (item) =>
            item.sourceUri === priorSourceUri &&
            (item.externalId === action.externalId ||
              item.contentHash === action.contentHash),
        );
        if (matchedPrior !== undefined && matchedPrior.externalId !== action.externalId) {
          delete working.itemHashes[matchedPrior.externalId];
          if (working.itemSourceUris !== undefined) {
            delete working.itemSourceUris[matchedPrior.externalId];
          }
        }
        if (priorSourceUri.length > 0 && priorSourceUri !== action.sourceUri) {
          const superseded = supersedeExactSourceUri(
            engine,
            signer,
            source.scopeId,
            priorSourceUri,
            "moved in connector source",
          );
          if (superseded > 0) changedSourceUris.add(priorSourceUri);
        }
        continue;
      }
      if (action.kind === "withdraw") {
        forgetExactSourceUri(
          engine,
          signer,
          source.scopeId,
          action.sourceUri,
          "removed from connector source",
        );
        delete working.itemHashes[action.externalId];
        if (working.itemSourceUris !== undefined) {
          delete working.itemSourceUris[action.externalId];
        }
        result.itemsDeleted += 1;
        continue;
      }
      if (action.kind === "defer_absence") {
        // Keep the prior itemHashes entry and all active evidence untouched.
        continue;
      }
    }
    // Explicit delete events emitted by a connector (e.g. an authoritative
    // 404/410 retraction) are deferred by the conservative plan on a partial
    // sweep, but still prove absence and should be applied — unless the caller
    // explicitly marked this pass as truncated/incomplete.
    if (!callerTruncated) {
      for (const entry of deleteEvents) {
        if (!(entry.externalId in working.itemHashes)) continue;
        const sourceUri =
          working.itemSourceUris?.[entry.externalId] ??
          priorSourceUris[entry.externalId] ??
          entry.sourceUri ??
          inferPriorSourceUri(entry.externalId) ??
          "";
        if (sourceUri.length > 0) {
          forgetExactSourceUri(
            engine,
            signer,
            source.scopeId,
            sourceUri,
            "removed from connector source",
          );
        }
        delete working.itemHashes[entry.externalId];
        if (working.itemSourceUris !== undefined) {
          delete working.itemSourceUris[entry.externalId];
        }
        result.itemsDeleted += 1;
      }
    }
    // A delete event naming an item never recorded in the cursor still counts
    // as processed on a complete sweep (legacy delete-event compatibility).
    if (plan.completeSweep) {
      for (const entry of deleteEvents) {
        if (!(entry.externalId in priorHashes)) {
          delete working.itemHashes[entry.externalId];
          if (working.itemSourceUris !== undefined) {
            delete working.itemSourceUris[entry.externalId];
          }
          result.itemsDeleted += 1;
        }
      }
    }

    // Delta-only passes (no explicit sweep status from caller or plugin
    // events) never prove full-inventory enumeration, so report incomplete.
    const enumerationComplete =
      explicitSweepSignal && activeSweepStatus === "complete" && !activeTruncated;
    result.sweepStatus = activeSweepStatus;
    result.truncated = activeTruncated;
    result.enumerationComplete = enumerationComplete;
    result.partialSweep = !enumerationComplete;
    if (!enumerationComplete) {
      result.uncertaintyReason =
        uncertaintyReason ?? (explicitSweepSignal ? "truncated_walk" : "unknown");
    }
    if (options.freshnessLedger !== undefined) {
      const receipt = options.freshnessLedger.recordSync({
        sourceId,
        scopeId: source.scopeId,
        cursor: working.cursor ?? null,
        itemsSeen: observedItems.length + deleteEvents.length,
        itemsUpdated: result.itemsUpserted,
        itemsRemoved: result.itemsDeleted,
        status: freshnessStatusForSweep(activeSweepStatus, activeTruncated),
        completedAt: Date.now(),
      });
      result.freshnessReceipt = receipt;
      result.freshnessTag = options.freshnessLedger.evaluate(sourceId);
    }

    // The cursor only advances after a complete pass: an aborted or failed run
    // re-reads the same window next time instead of silently dropping items.
    store.saveCursor(sourceId, working);
    store.recordSuccess(sourceId, {
      syncedAt: Date.now(),
      documentCount: Object.keys(working.itemHashes).length,
    });
    if (result.itemsBlocked > 0) {
      // Tombstones from earlier deletes/extractions blocked re-recorded text:
      // surface it instead of silently claiming a clean sync.
      store.markStatus(sourceId, "ok", {
        error:
          `${result.itemsBlocked} chunk(s) blocked by value tombstones; ` +
          "clear the tombstone or re-import the document to re-activate them",
      });
    }

    result.elapsedMs = Date.now() - started;
    result.changedSourceUris = Array.from(changedSourceUris);
    return result;
  } catch (error) {
    const aborted = controller.signal.aborted;
    const message = scrubConnectorSecrets(errorMessage(error), secrets);
    if (options.freshnessLedger !== undefined) {
      const failedSource = store.get(sourceId);
      if (failedSource !== undefined) {
        try {
          options.freshnessLedger.recordSync({
            sourceId,
            scopeId: failedSource.scopeId,
            cursor: store.getCursor(sourceId).cursor ?? null,
            itemsSeen: 0,
            itemsUpdated: 0,
            itemsRemoved: 0,
            status:
              !aborted && looksLikeAuthRevoked(error, message)
                ? "auth_revoked"
                : "error",
            completedAt: Date.now(),
          });
        } catch {
          /* freshness receipt must never mask the sync failure */
        }
      }
    }
    if (aborted) {
      // `abortConnectorSync()` already marked the row when it released the
      // lock; an externally cancelled sync marks it here. An aborted attempt
      // did not sync, so `last_synced_at` stays untouched.
      if (activeSyncs.get(sourceId) === active) {
        store.markStatus(sourceId, "error", { error: "Sync aborted" });
      }
      throw new CortexError("aborted", "Sync aborted");
    }
    store.recordFailure(sourceId, message);
    if (error instanceof CortexError) {
      throw new CortexError(error.code, message, error.details);
    }
    throw new CortexError("connector_sync_failed", message);
  } finally {
    if (signal) signal.removeEventListener("abort", forwardAbort);
    release();
  }
}

/**
 * Convenience type guard used by schedulers and diagnostics: does this plugin
 * advertise a usable delta stream?
 */
export function isConnectorPlugin(value: unknown): value is ConnectorPlugin<Record<string, unknown>> {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as Partial<ConnectorPlugin<Record<string, unknown>>>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.label === "string" &&
    typeof candidate.fetchDelta === "function"
  );
}
