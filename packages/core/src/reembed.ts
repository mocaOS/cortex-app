/**
 * High-throughput parallel vector re-embedder for one scope.
 *
 * Backfills the `vectors` table (binary + int8 + float32) for active evidence
 * and beliefs, resumable and incremental: unless `force` is set, rows that
 * already carry a vector for the current `embedder.id` (and dimension) are
 * skipped, so a second run is instant. Embedding runs in batches with several
 * `embedBatch()` requests in flight; each resolved batch is written through the
 * `WriteGateway` transaction, which also keeps the `InMemoryVectorIndex` cache
 * in sync. Every embedded row is stamped with `embedder_id` / `dim` so `/v1/recall`
 * knows its exact vector space.
 *
 * Crypto-shredded evidence has a NULL plaintext column; pass
 * `resolveEvidenceContent` (usually `engine.getEvidence(id)?.content`) to
 * decrypt it. Rows that stay unresolved are counted as `skipped`.
 *
 * Wave 32: a batch whose `embedBatch()` call fails (oversized chunk, transient
 * 502/timeout, short reply) is bisected down to single items, so one poison
 * chunk can never mark its healthy neighbours failed. A single item gets one
 * retry after `retryDelayMs` and, when its text exceeds `maxCharsPerItem`, a
 * context-window-safe truncated fallback before it is finally counted failed.
 * Accounting stays exact through every branch: `processed === embedded + failed`
 * for all items actually attempted (an aborted run leaves the rest unprocessed).
 *
 * Wave 31: `kind = 'task'` beliefs are FTS-only by contract, so the belief scan
 * excludes them — a re-embed pass never gives an ephemeral task a dense vector.
 * `kind = 'instruction'` is embedded exactly like every other kind.
 *
 * Media-bearing evidence is embedded from its text (and caption when the
 * resolved content includes it); multimodal embedding stays on the write path.
 */

import {
  float32ToBytes,
  int8ToBytes,
  quantizeBinary,
  quantizeInt8,
  uint32ToBytes,
  type Embedder,
} from "./embedder.ts";
import type { WriteGateway } from "./gateway.ts";

export interface ReembedProgress {
  scopeId: string;
  total: number;
  processed: number;
  embedded: number;
  skipped: number;
  failed: number;
  embedderId: string;
  dim: number;
  elapsedMs: number;
}

export interface ReembedOptions {
  /** Batch size per embedBatch() call (default 32, clamped 1..128). */
  batchSize?: number;
  /** Concurrent in-flight embedBatch() requests (default 4, clamped 1..64). */
  concurrency?: number;
  /** Re-embed even rows that already have a vector for the current embedderId (default false). */
  force?: boolean;
  /**
   * Longest text (in chars) sent for a single item before a failed single-item
   * call falls back to a truncated copy of the text (default 24_000). Chunks
   * longer than a model's context window are the classic poison batch member:
   * the fallback lets the rest of the item's tokens survive instead of losing
   * the whole row.
   */
  maxCharsPerItem?: number;
  /**
   * Delay in ms before retrying a failed single-item embedBatch() call
   * (default 250; `0` disables the wait, which tests use).
   */
  retryDelayMs?: number;
  /** Optional decryption resolver for evidence rows whose plaintext content column is NULL. */
  resolveEvidenceContent?: (id: string, rawContent: string | null) => string | null;
  onProgress?: (progress: ReembedProgress) => void;
  signal?: AbortSignal;
}

export interface ReembedRequest extends ReembedOptions {
  gateway: WriteGateway;
  embedder: Embedder;
  scopeId: string;
}

const DEFAULT_BATCH_SIZE = 32;
const MAX_BATCH_SIZE = 128;
const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 64;
const DEFAULT_MAX_CHARS_PER_ITEM = 24_000;
/** Second-chance width for a text that is still rejected after truncation. */
const FALLBACK_MAX_CHARS_PER_ITEM = 8_000;
const DEFAULT_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 60_000;
/**
 * Bounded keyset scan window: keeps at most one window of raw evidence/belief
 * text in memory at a time so re-embedding a 40k–250k scope stays flat in RSS.
 */
const REEMBED_SCAN_WINDOW = 1024;

type OwnerType = "evidence" | "belief";

interface ReembedItem {
  ownerType: OwnerType;
  ownerId: string;
  text: string;
}

interface EvidenceScanRow {
  seq: number;
  id: string;
  content: string | null;
  crypto_shred: number;
}

interface BeliefScanRow {
  seq: number;
  id: string;
  content: string;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

/**
 * `beliefs` predates the stamped-embedder columns, and `reembed.ts` must not
 * edit the gateway schema; add them once, additively, before stamping beliefs.
 */
function ensureBeliefStampColumns(gateway: WriteGateway): void {
  const columns = new Set(
    gateway.all<{ name: string }>("PRAGMA table_info(beliefs)").map((row) => row.name),
  );
  if (!columns.has("embedder_id")) gateway.run("ALTER TABLE beliefs ADD COLUMN embedder_id TEXT");
  if (!columns.has("dim")) gateway.run("ALTER TABLE beliefs ADD COLUMN dim INTEGER");
}

export async function reembedScopeVectors(request: ReembedRequest): Promise<ReembedProgress> {
  const { gateway, embedder, scopeId } = request;
  const initiatedAt = Date.now();
  const batchSize = clampInt(request.batchSize, DEFAULT_BATCH_SIZE, 1, MAX_BATCH_SIZE);
  const concurrency = clampInt(request.concurrency, DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY);
  const force = request.force === true;
  const signal = request.signal;
  const maxCharsPerItem = clampInt(
    request.maxCharsPerItem,
    DEFAULT_MAX_CHARS_PER_ITEM,
    1,
    Number.MAX_SAFE_INTEGER,
  );
  const retryDelayMs = clampInt(request.retryDelayMs, DEFAULT_RETRY_DELAY_MS, 0, MAX_RETRY_DELAY_MS);

  ensureBeliefStampColumns(gateway);

  const evidenceTotal =
    gateway.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM evidence
        WHERE scope_id = ? AND status = 'active' AND expired_at IS NULL`,
      [scopeId],
    )?.n ?? 0;
  const beliefTotal =
    gateway.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM beliefs
        WHERE scope_id = ? AND standing NOT IN ('retracted','superseded') AND expired_at IS NULL
          AND kind != 'task'`,
      [scopeId],
    )?.n ?? 0;
  const total = Number(evidenceTotal) + Number(beliefTotal);

  const loadExistingForWindow = (
    ownerIds: readonly string[],
  ): Map<string, { embedderId: string; dim: number }> => {
    const map = new Map<string, { embedderId: string; dim: number }>();
    if (force || ownerIds.length === 0) return map;
    for (let offset = 0; offset < ownerIds.length; offset += 400) {
      const slice = ownerIds.slice(offset, offset + 400);
      const placeholders = slice.map(() => "?").join(", ");
      const rows = gateway.all<{ owner_id: string; embedder_id: string; dim: number }>(
        `SELECT owner_id, embedder_id, dim FROM vectors
          WHERE scope_id = ? AND owner_id IN (${placeholders})`,
        [scopeId, ...slice],
      );
      for (const row of rows) {
        map.set(row.owner_id, { embedderId: row.embedder_id, dim: row.dim });
      }
    }
    return map;
  };

  let skipped = 0;
  const isAlreadyEmbedded = (
    existing: Map<string, { embedderId: string; dim: number }>,
    ownerId: string,
  ): boolean => {
    if (force) return false;
    const prior = existing.get(ownerId);
    if (!prior) return false;
    if (prior.embedderId !== embedder.id) return false;
    // A stamped id with a different width is a stale space; re-embed it.
    return embedder.dim <= 0 || prior.dim === embedder.dim;
  };

  let processed = 0;
  let embedded = 0;
  let failed = 0;
  let resolvedDim = embedder.dim;
  let lastSignature = "";

  const snapshot = (): ReembedProgress => ({
    scopeId,
    total,
    processed,
    embedded,
    skipped,
    failed,
    embedderId: embedder.id,
    dim: resolvedDim,
    elapsedMs: Date.now() - initiatedAt,
  });

  const emit = (forceEmit = false): void => {
    const signature = `${processed}|${embedded}|${skipped}|${failed}`;
    if (!forceEmit && signature === lastSignature) return;
    lastSignature = signature;
    request.onProgress?.(snapshot());
  };

  /**
   * Abortable retry delay. Resolves immediately when the delay is 0 and wakes
   * up the moment the caller's signal aborts, so a cancelled backfill never
   * sits in a timer.
   */
  const delay = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      if (!signal) {
        setTimeout(resolve, ms);
        return;
      }
      if (signal.aborted) {
        resolve();
        return;
      }
      let timer: ReturnType<typeof setTimeout>;
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });

  /** One embedBatch() attempt; `null` means "this call failed" (throw or short reply). */
  const tryEmbed = async (texts: string[]): Promise<Float32Array[] | null> => {
    if (signal?.aborted) return null;
    try {
      const vectors = await embedder.embedBatch(texts, signal);
      if (!Array.isArray(vectors) || vectors.length !== texts.length) return null;
      return vectors;
    } catch {
      // The caller aborted mid-flight: stop here, never bisect or retry.
      return null;
    }
  };

  /**
   * Write the vectors returned for exactly `items` and advance the counters by
   * exactly `items.length`. The only place `processed` moves, so bisection can
   * never double-count: a parent that splits does no accounting itself.
   */
  const commitBatch = (items: ReembedItem[], vectors: Float32Array[]): void => {
    const written: Array<{ item: ReembedItem; vector: Float32Array }> = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i] as ReembedItem;
      const vector = vectors[i];
      if (!vector || vector.length === 0) continue;
      if (embedder.dim > 0 && vector.length !== embedder.dim) continue;
      written.push({ item, vector });
    }
    failed += items.length - written.length;
    if (written.length > 0) {
      try {
        gateway.transaction(() => {
          for (const { item, vector } of written) {
            const dim = vector.length;
            // `insertVector` is the gateway's INSERT OR REPLACE upsert and also
            // updates the in-memory bit-vector cache atomically.
            gateway.insertVector({
              ownerType: item.ownerType,
              ownerId: item.ownerId,
              scopeId,
              embedderId: embedder.id,
              dim,
              binary: uint32ToBytes(quantizeBinary(vector)),
              int8: int8ToBytes(quantizeInt8(vector)),
              float: float32ToBytes(vector),
            });
            const table = item.ownerType === "evidence" ? "evidence" : "beliefs";
            gateway.run(`UPDATE ${table} SET embedder_id = ?, dim = ? WHERE id = ?`, [
              embedder.id,
              dim,
              item.ownerId,
            ]);
            resolvedDim = dim;
          }
        });
        embedded += written.length;
      } catch {
        failed += written.length;
      }
    }
    processed += items.length;
    emit();
  };

  /**
   * The whole retry budget for one item: attempt 0 is the caller's first call,
   * attempt 1 is the single retry after `retryDelayMs`, and an oversized text
   * then gets context-window-safe truncation attempts before the row is
   * finally counted as failed. An abort never counts the item.
   */
  const runSingleItem = async (item: ReembedItem): Promise<void> => {
    const attempts: string[] = [item.text, item.text];
    if (item.text.length > maxCharsPerItem) {
      const truncated = item.text.slice(0, maxCharsPerItem);
      attempts.push(truncated);
      if (truncated.length > FALLBACK_MAX_CHARS_PER_ITEM) {
        attempts.push(truncated.slice(0, FALLBACK_MAX_CHARS_PER_ITEM));
      }
    }
    for (let attempt = 0; attempt < attempts.length; attempt += 1) {
      if (signal?.aborted) return;
      if (attempt > 0) {
        await delay(retryDelayMs);
        if (signal?.aborted) return;
      }
      const vectors = await tryEmbed([attempts[attempt] as string]);
      if (vectors) {
        commitBatch([item], vectors);
        return;
      }
      // Cancelled while the attempt was in flight: leave the item unprocessed.
      if (signal?.aborted) return;
    }
    failed += 1;
    processed += 1;
    emit();
  };

  /**
   * Embed one queued batch, bisecting on failure down to single items so one
   * poison chunk (oversized text, transient 502, mismatched reply) can never
   * take its healthy neighbours down with it.
   *
   * A batch of one goes straight to {@link runSingleItem}: its `attempt 0` is
   * the first call, so the retry budget starts there instead of spending an
   * extra, un-delayed attempt on a doomed pre-check.
   */
  const runBatch = async (batch: ReembedItem[]): Promise<void> => {
    if (batch.length === 0) return;
    if (signal?.aborted) return;
    if (batch.length === 1) {
      await runSingleItem(batch[0] as ReembedItem);
      return;
    }
    const vectors = await tryEmbed(batch.map((item) => item.text));
    if (vectors) {
      commitBatch(batch, vectors);
      return;
    }
    if (signal?.aborted) return;
    const mid = Math.floor(batch.length / 2);
    await runBatch(batch.slice(0, mid));
    if (signal?.aborted) return;
    await runBatch(batch.slice(mid));
  };

  const drainWindow = async (items: ReembedItem[]): Promise<void> => {
    if (items.length === 0) return;
    const batches: Array<ReembedItem[] | undefined> = [];
    for (let i = 0; i < items.length; i += batchSize) {
      batches.push(items.slice(i, i + batchSize));
    }
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        if (signal?.aborted) return;
        const index = cursor;
        cursor += 1;
        const batch = batches[index];
        if (!batch) return;
        batches[index] = undefined;
        await runBatch(batch);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, Math.max(1, batches.length)) }, () => worker()),
    );
  };

  // Stream evidence in bounded keyset windows so peak memory stays O(window), not O(scope).
  let lastEvidenceSeq = -1;
  for (;;) {
    if (signal?.aborted) break;
    const page = gateway.all<EvidenceScanRow>(
      `SELECT seq, id, content, crypto_shred FROM evidence
        WHERE scope_id = ? AND status = 'active' AND expired_at IS NULL AND seq > ?
        ORDER BY seq ASC
        LIMIT ?`,
      [scopeId, lastEvidenceSeq, REEMBED_SCAN_WINDOW],
    );
    if (page.length === 0) break;
    lastEvidenceSeq = page[page.length - 1]!.seq;
    const existing = loadExistingForWindow(page.map((row) => row.id));
    const windowItems: ReembedItem[] = [];
    for (const row of page) {
      if (isAlreadyEmbedded(existing, row.id)) {
        skipped += 1;
        continue;
      }
      let text: string | null = row.content;
      if (text === null && request.resolveEvidenceContent) {
        try {
          text = request.resolveEvidenceContent(row.id, row.content);
        } catch {
          text = null;
        }
      }
      if (text === null || text.length === 0) {
        skipped += 1;
        continue;
      }
      windowItems.push({ ownerType: "evidence", ownerId: row.id, text });
    }
    await drainWindow(windowItems);
    if (page.length < REEMBED_SCAN_WINDOW) break;
  }

  // Stream beliefs in bounded keyset windows.
  let lastBeliefSeq = -1;
  for (;;) {
    if (signal?.aborted) break;
    const page = gateway.all<BeliefScanRow>(
      `SELECT seq, id, content FROM beliefs
        WHERE scope_id = ? AND standing NOT IN ('retracted','superseded') AND expired_at IS NULL
          AND kind != 'task' AND seq > ?
        ORDER BY seq ASC
        LIMIT ?`,
      [scopeId, lastBeliefSeq, REEMBED_SCAN_WINDOW],
    );
    if (page.length === 0) break;
    lastBeliefSeq = page[page.length - 1]!.seq;
    const existing = loadExistingForWindow(page.map((row) => row.id));
    const windowItems: ReembedItem[] = [];
    for (const row of page) {
      if (isAlreadyEmbedded(existing, row.id)) {
        skipped += 1;
        continue;
      }
      if (row.content === null || row.content.length === 0) {
        skipped += 1;
        continue;
      }
      windowItems.push({ ownerType: "belief", ownerId: row.id, text: row.content });
    }
    await drainWindow(windowItems);
    if (page.length < REEMBED_SCAN_WINDOW) break;
  }

  const final = snapshot();
  emit(true);
  return final;
}
