/**
 * Public contracts for `@mocaos/cortex-parsers`.
 *
 * Parsers turn institutional documents (HTML, CSV, Office Open XML, EPUB,
 * PDF, JSON/YAML) into clean Markdown that is immediately usable by Cortex
 * v2's structural chunker, `recordEvidence()` and Auto-KG extraction.
 */

export type DocumentFormat =
  | "markdown"
  | "text"
  | "html"
  | "csv"
  | "tsv"
  | "docx"
  | "pptx"
  | "epub"
  | "pdf"
  | "json"
  | "jsonl"
  | "yaml"
  | "image";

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
  /** Docling request timeout in milliseconds (default 120_000). */
  doclingTimeoutMs?: number;
  /** Input size ceiling in bytes (default 64 MiB). Larger inputs are cut. */
  maxBytes?: number;
  /** Maximum data rows per generated GFM table (default 500). */
  maxRowsPerTable?: number;
  /** Maximum uncompressed size of a single ZIP entry (default 32 MiB). */
  maxZipEntryBytes?: number;
  /** Maximum total uncompressed size of a ZIP archive (default 128 MiB). */
  maxZipTotalBytes?: number;
  /** Delimiter override for CSV/TSV parsing. */
  delimiter?: string;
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
