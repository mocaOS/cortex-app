/**
 * Wave 27 pure helpers for the upgraded `GraphEnrichmentWorker`.
 *
 * Long conversations (25k-60k chars) used to be truncated by extraction
 * batching. These helpers keep the whole document in play: evidence is split
 * into overlapping windows that always reach the tail, every window after the
 * first carries a compact context header, and embeddings are produced by a
 * bounded parallel pool that preserves index alignment.
 *
 * Everything here is pure (no engine, no clock, no I/O) so it is cheap to test
 * and safe to call from the worker's hot path.
 */

import type { Embedder } from "@mocaos/cortex-core";

/** One contiguous, quote-verifiable slice of a parent evidence record. */
export interface ExtractionWindow {
  evidenceId: string;
  windowIndex: number;
  totalWindows: number;
  /** Verbatim slice from the parent evidence content (with optional header prefix on windowIndex > 0). */
  text: string;
  /** Raw verbatim body slice inside evidence.content for quote verification. */
  rawSlice: string;
  startOffset: number;
  endOffset: number;
  header: string;
}

export interface WindowSplitOptions {
  maxWindowChars?: number;
  triggerChars?: number;
  overlapChars?: number;
  maxWindows?: number;
  headerMaxChars?: number;
}

/**
 * Default body size of one extraction window for a direct caller of
 * {@link splitEvidenceIntoWindows}. Kept at 3 000 so a windowed split stays the
 * deterministic, well-tested default.
 */
const DEFAULT_MAX_WINDOW_CHARS = 3_000;

/**
 * Window budget `GraphEnrichmentWorker` passes explicitly (Wave 28 L6).
 *
 * A 5 000-character window is one LLM call instead of ~1.7, so a long document
 * costs noticeably less wall-clock while every window is still small enough to
 * keep extraction precise. The pure splitter keeps its 3 000 default; only the
 * worker opts into the wider budget, and only through this named constant.
 */
export const WORKER_MAX_WINDOW_CHARS = 5_000;
/** Documents at or below this size are never split. */
const DEFAULT_TRIGGER_CHARS = 3_200;
/** Characters repeated between adjacent windows so a sentence survives a cut. */
const DEFAULT_OVERLAP_CHARS = 350;
/** Hard ceiling on windows per evidence record. */
const DEFAULT_MAX_WINDOWS = 12;
/** Character budget for the compact context header. */
const DEFAULT_HEADER_MAX_CHARS = 180;
/** How far back a cut may move to land on a paragraph/line/sentence/word break. */
const SNAP_RADIUS = 200;
/** Preferred cut tokens, most semantic first. */
const SNAP_TOKENS = ["\n\n", "\n", ". ", " "] as const;
/** Cleaned contextual headers are clamped here before they reach a prompt. */
const MAX_CONTEXT_HEADER_CHARS = 280;
/** Fallback titles must carry at least this much signal to be used as a header. */
const MIN_FALLBACK_HEADER_CHARS = 12;
/** Fallback titles are clamped to the same budget as the evidence header. */
const MAX_FALLBACK_TITLE_CHARS = 180;
/** Triple text budget for embedding. */
const MAX_TRIPLE_TEXT_CHARS = 400;
/** Entity summary budget for embedding. */
const MAX_ENTITY_SUMMARY_CHARS = 500;
/** Aliases rendered into an entity summary. */
const MAX_SUMMARY_ALIASES = 6;

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const raw =
    typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.max(min, Math.min(max, raw));
}

/**
 * Extracts the first non-empty line as a compact session header, snapping a
 * too-long line back to the last word boundary inside `maxChars`.
 */
function extractHeader(content: string, maxChars: number): string {
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.length <= maxChars) return trimmed;
    const head = trimmed.slice(0, maxChars);
    let boundary = head.length;
    for (let i = head.length - 1; i >= 0; i -= 1) {
      if (/\s/u.test(head[i] ?? "")) {
        if (i >= Math.floor(maxChars / 2)) boundary = i;
        break;
      }
    }
    return head.slice(0, boundary).trimEnd();
  }
  return "";
}

/**
 * Moves a cut point backwards (at most `SNAP_RADIUS`) onto a paragraph break,
 * line break, sentence end, or word boundary so windows rarely sever text.
 */
function snapCut(content: string, target: number): number {
  if (target <= 0) return 0;
  if (target >= content.length) return content.length;
  const floor = Math.max(0, target - SNAP_RADIUS);
  for (const token of SNAP_TOKENS) {
    const index = content.lastIndexOf(token, target);
    if (index > 0 && index >= floor) {
      return Math.min(content.length, index + token.length);
    }
  }
  return target;
}

/**
 * Computes contiguous, overlapping `[start, end)` spans that cover the whole
 * document. When the natural window count exceeds `maxWindows`, the stride is
 * stretched evenly so the tail is still inside the final window.
 */
function computeSpans(
  content: string,
  maxWindowChars: number,
  overlapChars: number,
  maxWindows: number,
): Array<{ start: number; end: number }> {
  const len = content.length;
  if (len === 0) return [{ start: 0, end: len }];
  if (maxWindows <= 1) return [{ start: 0, end: len }];
  const size = Math.max(1, Math.min(maxWindowChars, len));
  if (size >= len) return [{ start: 0, end: len }];

  const stride = Math.max(1, size - overlapChars);
  const naturalCount = Math.max(2, Math.ceil((len - size) / stride) + 1);
  const windowCount = Math.max(2, Math.min(maxWindows, naturalCount));
  const effectiveStride =
    windowCount <= 2
      ? stride
      : Math.max(1, Math.ceil((len - size) / (windowCount - 1)));

  const ends: number[] = [];
  let previous = 0;
  for (let i = 0; i < windowCount - 1; i += 1) {
    if (previous >= len - 1) break;
    const target = Math.min(len - 1, size + i * effectiveStride);
    const snapped = snapCut(content, target);
    const end = Math.max(previous + 1, Math.min(snapped, len - 1));
    ends.push(end);
    previous = end;
  }

  const spans: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (const end of ends) {
    spans.push({ start, end });
    start = Math.max(0, end - overlapChars);
  }
  spans.push({ start, end: len });
  return spans;
}

/**
 * Splits one evidence record into overlapping extraction windows.
 *
 * Documents at or below `triggerChars` are returned verbatim as a single
 * window. Longer documents are cut into ~`maxWindowChars` slices with
 * `overlapChars` of shared context; cuts snap onto natural boundaries. The
 * final window always ends at `content.length`, so no conversation tail (and no
 * final decision) is ever dropped.
 */
export function splitEvidenceIntoWindows(
  evidence: { id: string; content: string; sourceUri?: string | null },
  options: WindowSplitOptions = {},
): ExtractionWindow[] {
  const content = evidence.content ?? "";
  const maxWindowChars = clampInt(
    options.maxWindowChars,
    DEFAULT_MAX_WINDOW_CHARS,
    200,
    100_000,
  );
  const triggerChars = clampInt(options.triggerChars, DEFAULT_TRIGGER_CHARS, 1, 1_000_000);
  const overlapChars = clampInt(
    options.overlapChars,
    DEFAULT_OVERLAP_CHARS,
    0,
    Math.max(0, maxWindowChars - 1),
  );
  const maxWindows = clampInt(options.maxWindows, DEFAULT_MAX_WINDOWS, 1, 512);
  const headerMaxChars = clampInt(options.headerMaxChars, DEFAULT_HEADER_MAX_CHARS, 20, 2_000);
  const header = extractHeader(content, headerMaxChars);

  const spans =
    content.length <= triggerChars
      ? [{ start: 0, end: content.length }]
      : computeSpans(content, maxWindowChars, overlapChars, maxWindows);

  const totalWindows = spans.length;
  return spans.map((span, windowIndex) => {
    const rawSlice = content.slice(span.start, span.end);
    return {
      evidenceId: evidence.id,
      windowIndex,
      totalWindows,
      text:
        windowIndex === 0
          ? rawSlice
          : `[Context header: ${header}]\n...\n${rawSlice}`,
      rawSlice,
      startOffset: span.start,
      endOffset: span.end,
      header,
    };
  });
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/gu, " ").trim();
}

function asChunkNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function pickContext(payload: Record<string, unknown>, chunkIndex: number): string {
  const { contexts } = payload;
  if (Array.isArray(contexts)) {
    for (const entry of contexts) {
      if (entry === null || typeof entry !== "object") continue;
      const record = entry as Record<string, unknown>;
      const context = record.context;
      if (typeof context !== "string") continue;
      const chunk = asChunkNumber(record.chunk);
      if (chunk === undefined || chunk === chunkIndex) return context;
    }
    const direct = contexts[chunkIndex];
    if (typeof direct === "string") return direct;
    if (direct !== null && typeof direct === "object") {
      const record = direct as Record<string, unknown>;
      const context = record.context;
      const chunk = asChunkNumber(record.chunk);
      if (typeof context === "string" && (chunk === undefined || chunk === chunkIndex)) {
        return context;
      }
    }
  }
  const single = payload.context;
  if (typeof single === "string") return single;
  return "";
}

/**
 * Pulls the per-chunk contextual header a contextual-retrieval LLM call may
 * return. Accepts `{ contexts: [{ chunk, context }] }`, `{ contexts: string[] }`
 * aligned with `chunkIndex`, or a single `{ context: string }`. Falls back to a
 * caller-provided title only when it is long enough to be informative.
 */
export function extractContextualHeaderFromPayload(
  payload: Record<string, unknown>,
  chunkIndex: number,
  fallbackTitle?: string,
): string | undefined {
  const cleaned = collapseWhitespace(pickContext(payload, chunkIndex));
  if (cleaned.length > 0) {
    return cleaned.length > MAX_CONTEXT_HEADER_CHARS
      ? cleaned.slice(0, MAX_CONTEXT_HEADER_CHARS).trimEnd()
      : cleaned;
  }
  const fallback = (fallbackTitle ?? "").trim();
  if (fallback.length >= MIN_FALLBACK_HEADER_CHARS) {
    return fallback.length > MAX_FALLBACK_TITLE_CHARS
      ? fallback.slice(0, MAX_FALLBACK_TITLE_CHARS).trimEnd()
      : fallback;
  }
  return undefined;
}

/**
 * Builds the HippoRAG-2 style searchable triple string used for embedding:
 * `source predicate target` (+ `: description`).
 */
export function buildTripleText(
  sourceName: string,
  predicate: string,
  targetName: string,
  description?: string,
): string {
  const pred = predicate.trim().toLowerCase().replace(/_+/gu, " ");
  const base = `${sourceName.trim()} ${pred} ${targetName.trim()}`;
  const desc = (description ?? "").trim();
  const text = desc.length > 0 ? `${base}: ${desc}` : base;
  return text.length > MAX_TRIPLE_TEXT_CHARS
    ? text.slice(0, MAX_TRIPLE_TEXT_CHARS).trimEnd()
    : text;
}

/**
 * Builds the entity summary string stored in `entity_vectors`: the name, its
 * kind, a short alias list, and a description when present.
 */
export function buildEntitySummaryText(
  name: string,
  kind?: string | null,
  aliases?: readonly string[],
  description?: string,
): string {
  let text = `"${name.trim()}"`;
  const safeKind = (kind ?? "").trim();
  if (safeKind.length > 0) text += ` (${safeKind})`;
  const aliasList = (aliases ?? [])
    .map((alias) => alias.trim())
    .filter((alias) => alias.length > 0)
    .slice(0, MAX_SUMMARY_ALIASES);
  if (aliasList.length > 0) text += ` [aka: ${aliasList.join(", ")}]`;
  const desc = (description ?? "").trim();
  if (desc.length > 0) text += `: ${desc}`;
  return text.length > MAX_ENTITY_SUMMARY_CHARS
    ? text.slice(0, MAX_ENTITY_SUMMARY_CHARS).trimEnd()
    : text;
}

export interface ParallelEmbedOptions {
  batchSize?: number;
  concurrency?: number;
  /**
   * Caller cancellation. The pool checks it before each batch and hands it to
   * `embedder.embedBatch`, so an aborted enrich tears its embed sockets down
   * instead of awaiting them. Unset keeps the call byte-identical.
   */
  signal?: AbortSignal;
}

/**
 * Embeds `texts` through `embedder.embedBatch` with a bounded worker pool.
 * Output vectors keep exact input index alignment regardless of which batch
 * finishes first.
 */
export async function embedTextsInParallel(
  embedder: Embedder,
  texts: readonly string[],
  options: ParallelEmbedOptions = {},
): Promise<Float32Array[]> {
  if (texts.length === 0) return [];

  const batchSize = clampInt(options.batchSize, 32, 1, 128);
  const concurrency = clampInt(options.concurrency, 16, 1, 64);

  const batches: Array<{ start: number; items: string[] }> = [];
  for (let start = 0; start < texts.length; start += batchSize) {
    batches.push({ start, items: texts.slice(start, start + batchSize) });
  }

  const out = new Array<Float32Array>(texts.length);
  let cursor = 0;
  const workerCount = Math.min(concurrency, batches.length);

  const workers: Array<Promise<void>> = [];
  for (let worker = 0; worker < workerCount; worker += 1) {
    workers.push(
      (async () => {
        for (;;) {
          if (options.signal?.aborted) return;
          const index = cursor;
          cursor += 1;
          const batch = batches[index];
          if (batch === undefined) return;
          const vectors = await embedder.embedBatch(batch.items, options.signal);
          if (options.signal?.aborted) return;
          if (vectors.length !== batch.items.length) {
            throw new Error(
              `embedTextsInParallel: embedder returned ${vectors.length} vectors for ${batch.items.length} inputs`,
            );
          }
          for (let i = 0; i < batch.items.length; i += 1) {
            out[batch.start + i] = vectors[i] ?? new Float32Array(0);
          }
        }
      })(),
    );
  }

  await Promise.all(workers);
  return out;
}
