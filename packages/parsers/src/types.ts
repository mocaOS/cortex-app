/**
 * Public contracts for `@mocaos/cortex-parsers`.
 *
 * Parsers turn institutional documents (HTML, CSV, Office Open XML, EPUB,
 * PDF, JSON/YAML) into clean Markdown that is immediately usable by Cortex
 * v2's structural chunker, `recordEvidence()` and Auto-KG extraction.
 */

import type { OcrClient } from "./ocr-client.ts";
import type { OcrRoleConfig } from "./ocr-config.ts";
import type { OcrRunStats, PdfPageRenderer } from "./ocr-render.ts";

export type DocumentFormat =
  | "markdown"
  | "text"
  | "html"
  | "csv"
  | "tsv"
  | "docx"
  | "pptx"
  | "xlsx"
  | "epub"
  | "pdf"
  | "json"
  | "jsonl"
  | "yaml"
  | "xml"
  | "image";

/** Formats that are binary containers (ZIP/PDF/raster), never valid UTF-8 text. */
export const BINARY_DOCUMENT_FORMATS: readonly DocumentFormat[] = [
  "docx",
  "pptx",
  "xlsx",
  "epub",
  "pdf",
  "image",
];

/** Stable machine-readable codes so callers can map a failure to an HTTP status. */
export type ParserErrorCode = "unsupported_format" | "payload_too_large";

/**
 * Base class for every *expected* parse refusal.
 *
 * Callers (server, CLI, connectors) can branch on `code` — or on the concrete
 * subclass — and answer `415 Unsupported Media Type` /
 * `413 Payload Too Large` instead of leaking a generic 500:
 *
 * ```ts
 * try {
 *   await parseDocument(bytes, filename);
 * } catch (error) {
 *   if (error instanceof UnsupportedFormatError) return reply.code(415);
 *   if (error instanceof PayloadTooLargeError) return reply.code(413);
 *   throw error;
 * }
 * ```
 */
export class ParserError extends Error {
  /** Stable machine-readable failure code. */
  readonly code: ParserErrorCode;

  constructor(code: ParserErrorCode, message: string) {
    super(message);
    this.name = "ParserError";
    this.code = code;
  }
}

export interface UnsupportedFormatErrorDetails {
  /** Filename as supplied by the caller, when known. */
  filename?: string;
  /** Why the bytes were refused (signature, sniffing result, …). */
  reason?: string;
}

/**
 * The bytes are not a format this parser understands — for example a plain
 * `.zip` archive, a legacy binary `.doc`/`.xls`/`.ppt` file, or extensionless
 * binary data that would otherwise have been decoded as UTF-8 `text`.
 */
export class UnsupportedFormatError extends ParserError {
  readonly filename: string | undefined;
  readonly reason: string | undefined;

  constructor(message: string, details: UnsupportedFormatErrorDetails = {}) {
    super("unsupported_format", message);
    this.name = "UnsupportedFormatError";
    this.filename = details.filename;
    this.reason = details.reason;
  }
}

export interface PayloadTooLargeErrorDetails {
  /** Ceiling the caller configured (`ParseOptions.maxBytes`). */
  maxBytes: number;
  /** Size of the input the caller handed in. */
  actualBytes: number;
  filename?: string;
  format?: DocumentFormat;
}

/**
 * A binary container (DOCX/PPTX/XLSX/EPUB/PDF/image) exceeds `maxBytes`.
 *
 * Binary containers are refused instead of sliced: cutting a ZIP at an
 * arbitrary offset destroys its end-of-central-directory record and cutting a
 * PDF destroys its xref trailer, so the parser could only produce garbage.
 * Text formats keep the truncate-with-warning behaviour.
 */
export class PayloadTooLargeError extends ParserError {
  readonly maxBytes: number;
  readonly actualBytes: number;
  readonly filename: string | undefined;
  readonly format: DocumentFormat | undefined;

  constructor(message: string, details: PayloadTooLargeErrorDetails) {
    super("payload_too_large", message);
    this.name = "PayloadTooLargeError";
    this.maxBytes = details.maxBytes;
    this.actualBytes = details.actualBytes;
    this.filename = details.filename;
    this.format = details.format;
  }
}

export interface ParsedDocument {
  /** Human-readable title, derived from the document when possible. */
  title: string;
  /** Clean structured Markdown body (no surrounding front matter). */
  markdown: string;
  /** Detected or requested source format. */
  format: DocumentFormat;
  /** Format-specific extraction metadata (counts, page/slide counts, ...). */
  metadata: Record<string, unknown>;
  /** Non-fatal extraction problems the caller should surface to a human. */
  warnings: string[];
  /** Size of the original input in bytes. */
  byteLength: number;
  /** SHA-256 hex digest of the original input bytes. */
  sha256: string;
}

export interface ParseOptions {
  /** Optional HTTP Docling sidecar used for scanned / image-only PDFs. */
  doclingUrl?: string;
  /** Docling request timeout in milliseconds (default `300_000`, i.e. 5 minutes). */
  doclingTimeoutMs?: number;
  /**
   * Input size ceiling in bytes (default `100_000_000`, i.e. 100 MB).
   *
   * Text formats are cut to `maxBytes` and report the cut in `warnings`.
   * Binary containers (PDF, DOCX, PPTX, XLSX, EPUB, images) are refused with a
   * {@link PayloadTooLargeError} instead of being sliced, because truncating a
   * ZIP destroys its end-of-central-directory record and truncating a PDF
   * destroys its xref trailer — the parser could only return garbage.
   */
  maxBytes?: number;
  /** Maximum data rows per generated GFM table (default 500). */
  maxRowsPerTable?: number;
  /** Maximum uncompressed size of a single ZIP entry (default 32 MiB). */
  maxZipEntryBytes?: number;
  /** Maximum total uncompressed size of a ZIP archive (default 128 MiB). */
  maxZipTotalBytes?: number;
  /** Delimiter override for CSV/TSV parsing. */
  delimiter?: string;
  /**
   * Caller cancellation. Aborting throws an `AbortError` (never a generic
   * `Error`); an in-flight Docling request or `pdftotext` child is stopped.
   */
  signal?: AbortSignal;
  /** Set to `false` to disable the optional local `pdftotext` fallback (default on). */
  allowLocalPdfToText?: boolean;
  /**
   * Set to `true` to enable the bounded local OCR fallback for scanned or
   * unreadable PDFs (`pdftoppm` + `tesseract`, first page onward, bounded
   * timeout, private temp dir). Default `false`: CPU OCR is slow, so callers
   * opt in explicitly.
   */
  allowLocalOcr?: boolean;
  /**
   * Explicit external OCR configuration, or `false` to forbid external OCR
   * even when `CORTEX_OCR_MODEL` is present in `process.env`. When omitted,
   * the OCR role is resolved lazily from the environment only if OCR is needed.
   */
  ocrConfig?: OcrRoleConfig | false;
  /**
   * Optional pre-built external OCR client (shares an instance concurrency
   * limiter, or acts as a mock in hermetic tests).
   */
  ocrClient?: OcrClient;
  /** Optional telemetry callback invoked whenever OCR executes. */
  onOcrStats?: (stats: OcrRunStats) => void;
  /** Injectable PDF page renderer (hermetic tests, custom sandboxes). */
  pdfPageRenderer?: PdfPageRenderer;
  /** Set to `false` to disable page-level mixed-PDF OCR rescue (default on with `allowLocalOcr`). */
  allowMixedPageOcr?: boolean;
  /** Maximum XML element nesting depth before parsing stops (default 64). */
  maxXmlDepth?: number;
  /** Maximum number of XML elements before parsing stops (default 50_000). */
  maxXmlNodes?: number;
  /** Maximum spreadsheet grid cells materialized across all XLSX sheets (default 250_000). */
  maxXlsxCells?: number;
}

export interface HtmlParseResult {
  title: string;
  markdown: string;
  warnings: string[];
}

export interface CsvParseResult {
  title: string;
  markdown: string;
  rows: number;
  columns: number;
  tables: number;
}
