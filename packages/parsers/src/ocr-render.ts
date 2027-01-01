/**
 * Shared bounded PDF page rendering, local tesseract helpers, and external
 * endpoint OCR orchestrators.
 *
 * Zero external dependencies: every child process is bounded by a timeout and
 * `AbortSignal` (`SIGKILL`), every temporary directory lives under `tmpdir()`
 * with a private `mkdtemp` prefix and is removed in `finally`, and a missing
 * binary (`ENOENT`) fails closed instead of retrying on every page.
 */

import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { OcrClient } from "./ocr-client.ts";
import {
  DEFAULT_OCR_DPI,
  DEFAULT_OCR_ENDPOINT_MAX_PAGES,
  DEFAULT_OCR_REQUEST_TIMEOUT_MS,
} from "./ocr-config.ts";

// ---------------------------------------------------------------------------
// Telemetry
// ---------------------------------------------------------------------------

export interface OcrRunStats {
  pagesRequested: number;
  pagesCompleted: number;
  pagesFailed: number;
  pagesLocalFallback: number;
  modelCalls: number;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
}

export function createEmptyOcrStats(): OcrRunStats {
  return {
    pagesRequested: 0,
    pagesCompleted: 0,
    pagesFailed: 0,
    pagesLocalFallback: 0,
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    elapsedMs: 0,
  };
}

/** Add every counter of `delta` into `target`, mutating and returning `target`. */
export function mergeOcrStats(target: OcrRunStats, delta: OcrRunStats): OcrRunStats {
  target.pagesRequested += delta.pagesRequested;
  target.pagesCompleted += delta.pagesCompleted;
  target.pagesFailed += delta.pagesFailed;
  target.pagesLocalFallback += delta.pagesLocalFallback;
  target.modelCalls += delta.modelCalls;
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.elapsedMs += delta.elapsedMs;
  return target;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

const DEFAULT_LOCAL_PDF_TIMEOUT_MS = 600_000;
const DEFAULT_OCR_BATCH_SIZE = 10;
const DEFAULT_TESSERACT_LANGUAGE = "deu+eng";
const MAX_CHILD_STDOUT_BYTES = 16 * 1024 * 1024;

function isAborted(signal?: AbortSignal): boolean {
  return signal !== undefined && signal.aborted;
}

function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

function matchesAsciiBytes(bytes: Uint8Array, start: number, literal: string): boolean {
  if (start + literal.length > bytes.length) return false;
  for (let index = 0; index < literal.length; index += 1) {
    if (bytes[start + index] !== literal.charCodeAt(index)) return false;
  }
  return true;
}

function isPdfWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09 || byte === 0x0c || byte === 0x00;
}

/** PDF delimiter byte: whitespace or `( ) < > [ ] { } / %`. */
function isPdfDelimiterByte(byte: number): boolean {
  return (
    isPdfWhitespace(byte) ||
    byte === 0x28 ||
    byte === 0x29 ||
    byte === 0x3c ||
    byte === 0x3e ||
    byte === 0x5b ||
    byte === 0x5d ||
    byte === 0x7b ||
    byte === 0x7d ||
    byte === 0x2f ||
    byte === 0x25
  );
}

/** Page index of a `page-<n>.png` render, for numeric ordering. */
function pageNumberFromName(name: string): number {
  const match = /(\d+)\.png$/.exec(name);
  return match === null ? Number.MAX_SAFE_INTEGER : Number.parseInt(match[1] as string, 10);
}

interface ChildResult {
  ok: boolean;
  stdout: string;
  reason?: string;
}

/**
 * Run one child process with a bounded timeout and `AbortSignal` wiring.
 * Mirrors the `pdf.ts` hygiene: `ENOENT` is surfaced as `reason`, an abort
 * kills with `SIGKILL` immediately, and stdout is capped.
 */
function runChildProcess(
  command: string,
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<ChildResult> {
  const signal = options.signal;
  if (isAborted(signal)) return Promise.resolve({ ok: false, stdout: "", reason: "aborted" });
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let child: ReturnType<typeof spawn> | undefined;

    function finish(value: ChildResult): void {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    }

    function onAbort(): void {
      child?.kill("SIGKILL");
      finish({ ok: false, stdout: "", reason: "aborted" });
    }

    try {
      child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"], env: process.env });
    } catch {
      finish({ ok: false, stdout: "", reason: "spawn_error" });
      return;
    }
    // Attach immediately: `ENOENT` arrives asynchronously as an `error` event.
    child.on("error", (error: NodeJS.ErrnoException) =>
      finish({ ok: false, stdout: "", reason: error.code ?? "spawn_error" }),
    );
    if (isAborted(signal)) {
      child.kill("SIGKILL");
      finish({ ok: false, stdout: "", reason: "aborted" });
      return;
    }
    timer = setTimeout(
      () => {
        child?.kill("SIGKILL");
        finish({ ok: false, stdout: "", reason: "timeout" });
      },
      Math.max(1, options.timeoutMs),
    );
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes + chunk.length > MAX_CHILD_STDOUT_BYTES) {
        child?.kill("SIGTERM");
        return;
      }
      chunks.push(chunk);
      stdoutBytes += chunk.length;
    });
    child.on("close", (code: number | null) =>
      finish({ ok: code === 0, stdout: Buffer.concat(chunks).toString("utf8"), reason: `exit_${code ?? "null"}` }),
    );
  });
}

function passesQualityCheck(
  text: string,
  check?: (text: string) => { readable: boolean; garbled: boolean },
): boolean {
  if (text.trim().length === 0) return false;
  if (check === undefined) return true;
  const verdict = check(text);
  return verdict.readable && !verdict.garbled;
}

// ---------------------------------------------------------------------------
// Structural PDF probe and binary lookup
// ---------------------------------------------------------------------------

/**
 * Fast zero-allocation raw byte scan for `/Subtype <ws> /Image`.
 *
 * Used to avoid false-positive mixed-PDF OCR on blank text-only separator
 * pages: a page has an embedded raster image only when at least one image
 * XObject object appears in the raw bytes.
 */
export function hasEmbeddedImageObject(bytes: Uint8Array): boolean {
  let index = 0;
  while (index < bytes.length) {
    if (bytes[index] !== 0x2f) {
      index += 1;
      continue;
    }
    if (!matchesAsciiBytes(bytes, index, "/Subtype")) {
      index += 1;
      continue;
    }
    let cursor = index + 8;
    while (cursor < bytes.length && isPdfWhitespace(bytes[cursor] as number)) cursor += 1;
    if (matchesAsciiBytes(bytes, cursor, "/Image")) {
      const after = bytes[cursor + 6];
      // `/Image` must be followed by EOF, whitespace or a PDF delimiter so
      // `/ImageMask` or `/ImageB` never false-positives.
      if (after === undefined || isPdfDelimiterByte(after)) return true;
    }
    // Advance to the candidate token, not past it: `<< /Subtype/Form/Subtype/Image >>`
    // must still find the later `/Subtype/Image`.
    index = cursor;
  }
  return false;
}

/** Whether an executable file named `name` exists on the given/ambient `PATH`. */
export function isBinaryOnPath(name: string, env?: Record<string, string | undefined>): boolean {
  const pathValue = env?.PATH ?? process.env.PATH ?? "";
  for (const directory of pathValue.split(":")) {
    if (directory.length === 0) continue;
    try {
      if (statSync(join(directory, name)).isFile()) return true;
    } catch {
      // Missing/unreadable entry: keep scanning.
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Bounded PDF page rendering
// ---------------------------------------------------------------------------

export interface RenderedPdfPage {
  pageNumber: number;
  bytes: Uint8Array;
  mimeType: "image/png" | "image/jpeg";
}

export interface PdfPageRenderRange {
  startPage: number;
  endPage: number;
  dpi: number;
  timeoutMs: number;
  signal?: AbortSignal;
}

export interface PdfPageRenderBatchResult {
  ok: boolean;
  pages: RenderedPdfPage[];
  reachedEof: boolean;
  reason?: string;
}

export type PdfPageRenderer = (
  pdfBytes: Uint8Array,
  range: PdfPageRenderRange,
) => Promise<PdfPageRenderBatchResult>;

/**
 * Default renderer: one private temp directory per call, one bounded
 * `pdftoppm -png -r <dpi> -f <start> -l <end>` batch, reads matching
 * `page-<n>.png` files sorted numerically, and removes PNGs plus the temp
 * directory in `finally`.
 */
export const defaultPdfPageRenderer: PdfPageRenderer = async (pdfBytes, range) => {
  const signal = range.signal;
  if (isAborted(signal)) return { ok: false, pages: [], reachedEof: true, reason: "aborted" };
  const { startPage, endPage, dpi, timeoutMs } = range;
  if (
    !Number.isInteger(startPage) ||
    !Number.isInteger(endPage) ||
    startPage < 1 ||
    endPage < startPage
  ) {
    return { ok: false, pages: [], reachedEof: true, reason: "invalid_range" };
  }
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), "cortex-pdf-render-"));
    const input = join(directory, "input.pdf");
    const prefix = join(directory, "page");
    await writeFile(input, pdfBytes);
    const rendered = await runChildProcess(
      "pdftoppm",
      [
        "-png",
        "-r",
        String(dpi),
        "-f",
        String(startPage),
        "-l",
        String(endPage),
        input,
        prefix,
      ],
      { timeoutMs, ...(signal !== undefined ? { signal } : {}) },
    );
    if (!rendered.ok) {
      if (rendered.reason === "ENOENT") {
        return { ok: false, pages: [], reachedEof: true, reason: "ENOENT" };
      }
      return { ok: false, pages: [], reachedEof: true, reason: rendered.reason ?? "render_failed" };
    }
    const names = (await readdir(directory))
      .filter((name) => /^page-\d+\.png$/.test(name))
      .filter((name) => {
        const number = pageNumberFromName(name);
        return number >= startPage && number <= endPage;
      })
      .sort((left, right) => pageNumberFromName(left) - pageNumberFromName(right));
    const pages: RenderedPdfPage[] = [];
    try {
      for (const name of names) {
        const bytes = await readFile(join(directory, name));
        pages.push({
          pageNumber: pageNumberFromName(name),
          bytes: new Uint8Array(bytes),
          mimeType: "image/png",
        });
      }
    } finally {
      await Promise.all(
        names.map((name) =>
          rm(join(directory as string, name), { force: true }).catch(() => undefined),
        ),
      );
    }
    return {
      ok: true,
      pages,
      reachedEof: pages.length < endPage - startPage + 1,
    };
  } catch (error) {
    if (isAborted(signal)) return { ok: false, pages: [], reachedEof: true, reason: "aborted" };
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return {
      ok: false,
      pages: [],
      reachedEof: true,
      reason: typeof code === "string" ? code : "render_error",
    };
  } finally {
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }
};

// ---------------------------------------------------------------------------
// Local tesseract helpers
// ---------------------------------------------------------------------------

/**
 * OCR one already-rendered image with local `tesseract`.
 *
 * Writes `bytes` to a private temp dir (`input.png` / `input.jpg`), runs
 * `tesseract <path> stdout -l <lang>` (default `deu+eng`, falling back once to
 * `eng` on a real non-ENOENT exit), and removes the temp dir in `finally`.
 */
export async function runLocalTesseractOnImageBytes(
  bytes: Uint8Array,
  mimeType: "image/png" | "image/jpeg",
  options: { timeoutMs: number; signal?: AbortSignal; language?: string },
): Promise<{ ok: boolean; text: string; reason?: string }> {
  const signal = options.signal;
  if (isAborted(signal)) return { ok: false, text: "", reason: "aborted" };
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), "cortex-image-ocr-"));
    const imagePath = join(directory, mimeType === "image/png" ? "input.png" : "input.jpg");
    await writeFile(imagePath, bytes);
    const language = options.language ?? DEFAULT_TESSERACT_LANGUAGE;
    const childOptions = { timeoutMs: options.timeoutMs, ...(signal !== undefined ? { signal } : {}) };
    let result = await runChildProcess("tesseract", [imagePath, "stdout", "-l", language], childOptions);
    if (
      !result.ok &&
      language === DEFAULT_TESSERACT_LANGUAGE &&
      (result.reason ?? "").startsWith("exit_")
    ) {
      result = await runChildProcess(
        "tesseract",
        [imagePath, "stdout", "-l", "eng"],
        childOptions,
      );
    }
    if (!result.ok) {
      return { ok: false, text: "", reason: result.reason ?? "ocr_failed" };
    }
    return { ok: true, text: result.stdout.trim() };
  } catch (error) {
    if (isAborted(signal)) return { ok: false, text: "", reason: "aborted" };
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return { ok: false, text: "", reason: typeof code === "string" ? code : "ocr_error" };
  } finally {
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

interface PageBatch {
  startPage: number;
  endPage: number;
  /** Present for explicit `pageNumbers` selections; absent for sequential runs. */
  targetPages?: number[];
}

function normalizePageNumbers(pageNumbers: number[], maxPages: number): number[] {
  const unique = new Set<number>();
  for (const value of pageNumbers) {
    if (Number.isInteger(value) && value > 0) unique.add(value);
  }
  return Array.from(unique)
    .sort((left, right) => left - right)
    .slice(0, Math.max(0, maxPages));
}

function buildPageBatches(
  pageNumbers: number[] | undefined,
  maxPagesInput: number,
  batchSizeInput: number,
): PageBatch[] {
  const maxPages = Math.max(1, maxPagesInput);
  const batchSize = Math.max(1, batchSizeInput);
  if (pageNumbers === undefined) {
    const batches: PageBatch[] = [];
    for (let start = 1; start <= maxPages; start += batchSize) {
      batches.push({ startPage: start, endPage: Math.min(start + batchSize - 1, maxPages) });
    }
    return batches;
  }
  const wanted = normalizePageNumbers(pageNumbers, maxPages);
  if (wanted.length === 0) return [];
  const runs: number[][] = [];
  let current: number[] = [];
  for (const page of wanted) {
    const previous = current[current.length - 1];
    if (previous !== undefined && page === previous + 1) {
      current.push(page);
    } else {
      if (current.length > 0) runs.push(current);
      current = [page];
    }
  }
  if (current.length > 0) runs.push(current);
  const batches: PageBatch[] = [];
  for (const run of runs) {
    for (let offset = 0; offset < run.length; offset += batchSize) {
      const chunk = run.slice(offset, offset + batchSize);
      const first = chunk[0];
      const last = chunk[chunk.length - 1];
      if (first === undefined || last === undefined) continue;
      batches.push({ startPage: first, endPage: last, targetPages: chunk });
    }
  }
  return batches;
}

/**
 * Bounded local PDF OCR: renders pages in batches with `pdftoppm` and OCRs each
 * page with local `tesseract` (`deu+eng` latched to `eng` on a real exit).
 *
 * Supports either explicit `pageNumbers` (sorted unique positive ints, grouped
 * into contiguous runs and capped by `batchSize` and total `maxPages`) or
 * sequential `1..maxPages` in batches of `batchSize` (default 10). `timeoutMs`
 * is ONE deadline for the whole run (default 600 000 ms). Returns
 * `## Page N` Markdown joined by blank lines, or `null` when no page yielded
 * non-empty text.
 */
export async function runLocalPdfOcrPages(
  pdfBytes: Uint8Array,
  options: {
    pageNumbers?: number[];
    dpi?: number;
    maxPages?: number;
    batchSize?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    pageRenderer?: PdfPageRenderer;
  } = {},
): Promise<{
  markdown: string | null;
  pages: Array<{ pageNumber: number; text: string }>;
  stats: OcrRunStats;
  missingBinary?: boolean;
}> {
  const started = Date.now();
  const stats = createEmptyOcrStats();
  const signal = options.signal;
  const pages: Array<{ pageNumber: number; text: string }> = [];
  const finalize = (missingBinary: boolean) => {
    stats.elapsedMs = Date.now() - started;
    const markdown = pages
      .filter((page) => page.text.length > 0)
      .map((page) => `## Page ${page.pageNumber}\n\n${page.text}`)
      .join("\n\n");
    return {
      markdown: markdown.length > 0 ? markdown : null,
      pages,
      stats,
      ...(missingBinary ? { missingBinary: true } : {}),
    };
  };
  if (isAborted(signal)) return finalize(false);

  const dpi = options.dpi ?? DEFAULT_OCR_DPI;
  const maxPages = Math.max(1, options.maxPages ?? DEFAULT_OCR_ENDPOINT_MAX_PAGES);
  const batchSize = Math.min(20, Math.max(1, options.batchSize ?? DEFAULT_OCR_BATCH_SIZE));
  const deadline = started + (options.timeoutMs ?? DEFAULT_LOCAL_PDF_TIMEOUT_MS);
  const remainingMs = (): number => Math.max(1, deadline - Date.now());
  const childOptions = (): { timeoutMs: number; signal?: AbortSignal } => ({
    timeoutMs: remainingMs(),
    ...(signal !== undefined ? { signal } : {}),
  });
  const pageRenderer = options.pageRenderer ?? defaultPdfPageRenderer;
  const batches = buildPageBatches(options.pageNumbers, maxPages, batchSize);

  let directory: string | undefined;
  let missingBinary = false;
  try {
    directory = await mkdtemp(join(tmpdir(), "cortex-pdf-ocr-"));
    // Latch the `deu+eng` -> `eng` fallback so a missing `deu` traineddata is
    // not paid twice on every page.
    let tesseractLanguage = DEFAULT_TESSERACT_LANGUAGE;
    let deuFallbackTried = false;

    outer: for (const batch of batches) {
      if (Date.now() >= deadline || isAborted(signal)) break;
      const rendered = await pageRenderer(pdfBytes, {
        startPage: batch.startPage,
        endPage: batch.endPage,
        dpi,
        timeoutMs: remainingMs(),
        ...(signal !== undefined ? { signal } : {}),
      });
      if (!rendered.ok) {
        if (rendered.reason === "ENOENT") {
          missingBinary = true;
          break;
        }
        if (rendered.reason === "aborted" || isAborted(signal)) break;
        if (rendered.pages.length === 0) break;
      }
      let renderedPages = [...rendered.pages]
        .filter((page) => page.pageNumber >= batch.startPage && page.pageNumber <= batch.endPage)
        .sort((left, right) => left.pageNumber - right.pageNumber);
      if (batch.targetPages !== undefined) {
        const wanted = new Set(batch.targetPages);
        renderedPages = renderedPages.filter((page) => wanted.has(page.pageNumber));
      }
      for (const page of renderedPages) {
        if (Date.now() >= deadline || isAborted(signal)) break outer;
        stats.pagesRequested += 1;
        const extension = page.mimeType === "image/png" ? "png" : "jpg";
        const imagePath = join(directory, `page-${page.pageNumber}.${extension}`);
        try {
          await writeFile(imagePath, page.bytes);
          let ocr = await runChildProcess(
            "tesseract",
            [imagePath, "stdout", "-l", tesseractLanguage],
            childOptions(),
          );
          if (!ocr.ok) {
            if (ocr.reason === "ENOENT") {
              missingBinary = true;
              stats.pagesFailed += 1;
              break outer;
            }
            if (!deuFallbackTried && (ocr.reason ?? "").startsWith("exit_")) {
              deuFallbackTried = true;
              tesseractLanguage = "eng";
              const fallback = await runChildProcess(
                "tesseract",
                [imagePath, "stdout", "-l", "eng"],
                childOptions(),
              );
              if (!fallback.ok && fallback.reason === "ENOENT") {
                missingBinary = true;
                stats.pagesFailed += 1;
                break outer;
              }
              ocr = fallback;
            }
          }
          if (!ocr.ok) {
            stats.pagesFailed += 1;
            if (ocr.reason === "aborted") break outer;
            continue;
          }
          stats.pagesCompleted += 1;
          pages.push({ pageNumber: page.pageNumber, text: ocr.stdout.trim() });
        } finally {
          // Delete each PNG immediately: peak temp usage stays <= one batch.
          await rm(imagePath, { force: true }).catch(() => undefined);
        }
      }
      if (batch.targetPages === undefined) {
        const expected = batch.endPage - batch.startPage + 1;
        if (rendered.reachedEof || rendered.pages.length < expected) break;
      }
    }
  } catch {
    // Fail soft with whatever pages finished; the temp dir is cleaned below.
  } finally {
    if (directory !== undefined) {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  return finalize(missingBinary);
}

// ---------------------------------------------------------------------------
// External endpoint OCR orchestrators
// ---------------------------------------------------------------------------

export interface PdfPageOcrOutcome {
  pageNumber: number;
  markdown: string;
  source: "endpoint" | "local" | "failed";
  warning?: string;
}

export interface ExternalPdfOcrResult {
  markdown: string;
  pages: PdfPageOcrOutcome[];
  stats: OcrRunStats;
  warnings: string[];
  ocrSource: "endpoint" | "local" | "mixed" | "none";
}

export interface ExternalPdfOcrOptions {
  pageNumbers?: number[];
  dpi?: number;
  maxPages?: number;
  batchSize?: number;
  /** Whole-document deadline in ms (default 600 000). */
  timeoutMs?: number;
  /** Per-page OCR request timeout in ms (default `client.config.timeoutMs`). */
  pageTimeoutMs?: number;
  signal?: AbortSignal;
  pageRenderer?: PdfPageRenderer;
  allowLocalFallback?: boolean;
  localPageOcr?: (
    page: RenderedPdfPage,
    opts: { timeoutMs: number; signal?: AbortSignal },
  ) => Promise<string | null>;
  qualityCheck?: (text: string) => { readable: boolean; garbled: boolean };
}

/**
 * OCR a PDF through an external {@link OcrClient} in bounded render batches.
 *
 * Pages are dispatched concurrently within a batch (fan-out capped to
 * `min(batchSize, client.config.concurrency)`), but outcomes and Markdown are
 * emitted in strict ascending page order regardless of response arrival.
 * Per-page endpoint failure, empty output or `qualityCheck` rejection falls
 * back to local OCR on the already-rendered page bytes when enabled.
 */
export async function runExternalPdfOcr(
  pdfBytes: Uint8Array,
  client: OcrClient,
  options: ExternalPdfOcrOptions = {},
): Promise<ExternalPdfOcrResult> {
  const started = Date.now();
  const stats = createEmptyOcrStats();
  const warnings: string[] = [];
  const outcomes: PdfPageOcrOutcome[] = [];
  const signal = options.signal;
  if (isAborted(signal)) throw abortError();

  const batchSize = Math.min(20, Math.max(1, options.batchSize ?? DEFAULT_OCR_BATCH_SIZE));
  const dpi = options.dpi ?? DEFAULT_OCR_DPI;
  const maxPages = Math.max(1, options.maxPages ?? DEFAULT_OCR_ENDPOINT_MAX_PAGES);
  const effectiveTimeoutMs = options.timeoutMs ?? DEFAULT_LOCAL_PDF_TIMEOUT_MS;
  const deadline = Date.now() + effectiveTimeoutMs;
  const remainingMs = (): number => Math.max(0, deadline - Date.now());
  const pageTimeoutBudget = (): number =>
    Math.max(1, Math.min(options.pageTimeoutMs ?? client.config.timeoutMs, remainingMs()));
  const pageRenderer = options.pageRenderer ?? defaultPdfPageRenderer;
  const allowLocalFallback = options.allowLocalFallback !== false;
  const qualityCheck = options.qualityCheck;
  const localPageOcr = options.localPageOcr;
  const endpointLabel = client.config.endpointLabel;
  const batches = buildPageBatches(options.pageNumbers, maxPages, batchSize);
  const fanOut = Math.max(1, Math.min(batchSize, client.config.concurrency));
  let deadlineSkipped = false;

  const processPage = async (page: RenderedPdfPage): Promise<PdfPageOcrOutcome> => {
    if (isAborted(signal)) throw abortError();
    if (remainingMs() <= 0) {
      deadlineSkipped = true;
      return { pageNumber: page.pageNumber, markdown: "", source: "failed" };
    }
    stats.pagesRequested += 1;

    let failureWarning: string | undefined;
    let endpointMarkdown: string | undefined;
    let deadlineBeforeCall = false;

    try {
      if (remainingMs() <= 0) {
        deadlineSkipped = true;
        deadlineBeforeCall = true;
      } else {
        const requestTimeoutMs = pageTimeoutBudget();
        stats.modelCalls += 1;
        const result = await client.ocrImage({
          imageBytes: page.bytes,
          mimeType: page.mimeType,
          pageNumber: page.pageNumber,
          ...(signal !== undefined ? { signal } : {}),
          timeoutMs: requestTimeoutMs,
        });
        if (isAborted(signal)) throw abortError();
        stats.inputTokens += result.inputTokens;
        stats.outputTokens += result.outputTokens;
        if (result.truncated) {
          warnings.push(`OCR page ${page.pageNumber} output hit max_tokens limit and may be truncated`);
        }
        const trimmed = result.markdown.trim();
        if (trimmed.length === 0) {
          failureWarning = `${endpointLabel} returned empty OCR for page ${page.pageNumber}`;
        } else if (!passesQualityCheck(result.markdown, qualityCheck)) {
          failureWarning = `${endpointLabel} returned unreadable OCR for page ${page.pageNumber}`;
        } else {
          endpointMarkdown = trimmed;
        }
      }
    } catch {
      if (isAborted(signal)) throw abortError();
      failureWarning = `${endpointLabel} OCR failed for page ${page.pageNumber}`;
    }

    if (endpointMarkdown !== undefined) {
      stats.pagesCompleted += 1;
      return { pageNumber: page.pageNumber, markdown: endpointMarkdown, source: "endpoint" };
    }

    if (failureWarning !== undefined) warnings.push(failureWarning);

    if (allowLocalFallback && !deadlineBeforeCall) {
      if (isAborted(signal)) throw abortError();
      let localText: string | null = null;
      try {
        const localTimeoutMs = pageTimeoutBudget();
        if (localPageOcr !== undefined) {
          localText = await localPageOcr(page, {
            timeoutMs: localTimeoutMs,
            ...(signal !== undefined ? { signal } : {}),
          });
        } else {
          const local = await runLocalTesseractOnImageBytes(page.bytes, page.mimeType, {
            timeoutMs: localTimeoutMs,
            ...(signal !== undefined ? { signal } : {}),
          });
          localText = local.ok ? local.text : null;
        }
      } catch {
        if (isAborted(signal)) throw abortError();
        localText = null;
      }
      if (isAborted(signal)) throw abortError();
      const trimmedLocal = (localText ?? "").trim();
      if (trimmedLocal.length > 0 && passesQualityCheck(trimmedLocal, qualityCheck)) {
        stats.pagesCompleted += 1;
        stats.pagesLocalFallback += 1;
        return { pageNumber: page.pageNumber, markdown: trimmedLocal, source: "local" };
      }
    }

    stats.pagesFailed += 1;
    return {
      pageNumber: page.pageNumber,
      markdown: "",
      source: "failed",
      ...(failureWarning !== undefined ? { warning: failureWarning } : {}),
    };
  };

  outer: for (const batch of batches) {
    if (isAborted(signal)) throw abortError();
    if (remainingMs() <= 0) {
      deadlineSkipped = true;
      break;
    }
    const rendered = await pageRenderer(pdfBytes, {
      startPage: batch.startPage,
      endPage: batch.endPage,
      dpi,
      timeoutMs: Math.max(1, remainingMs()),
      ...(signal !== undefined ? { signal } : {}),
    });
    if (isAborted(signal)) throw abortError();
    if (!rendered.ok) {
      const reason = rendered.reason ?? "render_failed";
      warnings.push(
        `PDF page render failed for pages ${batch.startPage}-${batch.endPage} (${reason})`,
      );
      if (rendered.pages.length === 0) break;
    }
    let renderedPages = [...rendered.pages]
      .filter((page) => page.pageNumber >= batch.startPage && page.pageNumber <= batch.endPage)
      .sort((left, right) => left.pageNumber - right.pageNumber);
    if (batch.targetPages !== undefined) {
      const wanted = new Set(batch.targetPages);
      renderedPages = renderedPages.filter((page) => wanted.has(page.pageNumber));
    }
    for (let offset = 0; offset < renderedPages.length; offset += fanOut) {
      if (isAborted(signal)) throw abortError();
      if (remainingMs() <= 0) {
        deadlineSkipped = true;
        break outer;
      }
      const chunk = renderedPages.slice(offset, offset + fanOut);
      const chunkOutcomes = await Promise.all(chunk.map((page) => processPage(page)));
      outcomes.push(...chunkOutcomes);
      if (isAborted(signal)) throw abortError();
    }
    if (batch.targetPages === undefined) {
      const expected = batch.endPage - batch.startPage + 1;
      if (rendered.reachedEof || rendered.pages.length < expected) break;
    }
  }
  if (deadlineSkipped) {
    warnings.push(
      `OCR whole-document deadline of ${effectiveTimeoutMs}ms exceeded; remaining pages skipped`,
    );
  }

  outcomes.sort((left, right) => left.pageNumber - right.pageNumber);
  const succeeded = outcomes.filter(
    (outcome) => outcome.source === "endpoint" || outcome.source === "local",
  );
  const markdown = succeeded
    .map((outcome) => `## Page ${outcome.pageNumber}\n\n${outcome.markdown}`)
    .join("\n\n");
  let ocrSource: ExternalPdfOcrResult["ocrSource"] = "none";
  if (succeeded.length > 0) {
    const hasEndpoint = succeeded.some((outcome) => outcome.source === "endpoint");
    const hasLocal = succeeded.some((outcome) => outcome.source === "local");
    ocrSource = hasEndpoint && hasLocal ? "mixed" : hasEndpoint ? "endpoint" : "local";
  }
  stats.elapsedMs = Date.now() - started;
  return { markdown, pages: outcomes, stats, warnings, ocrSource };
}

export interface ImageOcrResult {
  markdown: string;
  source: "endpoint" | "local" | "none";
  stats: OcrRunStats;
  warnings: string[];
}

/**
 * OCR a single image through an optional external client, falling back to
 * local `tesseract` on endpoint failure, empty output or quality rejection.
 * Always fail-soft (`source: "none"`) unless the caller's `AbortSignal` fires.
 */
export async function runImageOcr(
  bytes: Uint8Array,
  mimeType: "image/png" | "image/jpeg",
  options: {
    client?: OcrClient;
    allowLocalFallback?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
    qualityCheck?: (text: string) => { readable: boolean; garbled: boolean };
  },
): Promise<ImageOcrResult> {
  const started = Date.now();
  const stats = createEmptyOcrStats();
  const warnings: string[] = [];
  const signal = options.signal;
  if (isAborted(signal)) throw abortError();
  const localTimeoutMs =
    options.timeoutMs ?? options.client?.config.timeoutMs ?? DEFAULT_OCR_REQUEST_TIMEOUT_MS;
  const allowLocalFallback = options.allowLocalFallback !== false;
  const qualityCheck = options.qualityCheck;
  stats.pagesRequested = 1;

  let markdown = "";
  let source: ImageOcrResult["source"] = "none";
  let failureWarning: string | undefined;

  if (options.client !== undefined) {
    const endpointLabel = options.client.config.endpointLabel;
    try {
      const endpointTimeoutMs = options.timeoutMs ?? options.client.config.timeoutMs;
      stats.modelCalls += 1;
      const result = await options.client.ocrImage({
        imageBytes: bytes,
        mimeType,
        ...(signal !== undefined ? { signal } : {}),
        timeoutMs: endpointTimeoutMs,
      });
      if (isAborted(signal)) throw abortError();
      stats.inputTokens += result.inputTokens;
      stats.outputTokens += result.outputTokens;
      if (result.truncated) {
        warnings.push("OCR image output hit max_tokens limit and may be truncated");
      }
      const trimmed = result.markdown.trim();
      if (trimmed.length === 0) {
        failureWarning = `${endpointLabel} returned empty OCR for image`;
      } else if (!passesQualityCheck(result.markdown, qualityCheck)) {
        failureWarning = `${endpointLabel} returned unreadable OCR for image`;
      } else {
        markdown = trimmed;
        source = "endpoint";
        stats.pagesCompleted += 1;
      }
    } catch {
      if (isAborted(signal)) throw abortError();
      failureWarning = `${endpointLabel} OCR failed for image`;
    }
  }

  if (source === "none") {
    if (failureWarning !== undefined) warnings.push(failureWarning);
    if (allowLocalFallback) {
      if (isAborted(signal)) throw abortError();
      const local = await runLocalTesseractOnImageBytes(bytes, mimeType, {
        timeoutMs: localTimeoutMs,
        ...(signal !== undefined ? { signal } : {}),
      });
      if (isAborted(signal)) throw abortError();
      if (!local.ok) {
        warnings.push(
          local.reason === "ENOENT"
            ? "Local OCR unavailable (tesseract not installed)"
            : `Local OCR failed (${local.reason ?? "unavailable"})`,
        );
      }
      const trimmed = local.text.trim();
      if (local.ok && trimmed.length > 0 && passesQualityCheck(trimmed, qualityCheck)) {
        markdown = trimmed;
        source = "local";
        stats.pagesCompleted += 1;
        stats.pagesLocalFallback += 1;
      } else {
        stats.pagesFailed += 1;
      }
    } else {
      stats.pagesFailed += 1;
    }
  }

  stats.elapsedMs = Date.now() - started;
  return { markdown, source, stats, warnings };
}
