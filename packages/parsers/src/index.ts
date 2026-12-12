/**
 * `@mocaos/cortex-parsers` public surface.
 *
 * One router — `parseDocument(input, filename, options)` — turns institutional
 * files into clean Markdown with a title, structural metadata, warnings and a
 * content hash, ready for Cortex v2 `recordEvidence()` and Auto-KG extraction.
 */

import { createHash } from "node:crypto";

import { csvToMarkdown } from "./csv.ts";
import { htmlToMarkdown } from "./html.ts";
import { inferImageMimeType, parseImageMedia, sniffMimeType } from "./image.ts";
import { jsonlToMarkdown, jsonToMarkdown, yamlToMarkdown } from "./json-yaml.ts";
import { docxToMarkdown, epubToMarkdown, pptxToMarkdown, readZipArchive } from "./office.ts";
import { pdfToMarkdown } from "./pdf.ts";
import type { DocumentFormat, ParseOptions, ParsedDocument } from "./types.ts";

export * from "./types.ts";
export * from "./html.ts";
export * from "./csv.ts";
export * from "./office.ts";
export * from "./pdf.ts";
export * from "./json-yaml.ts";
export * from "./image.ts";
export * from "./code-graph.ts";
export * from "./loader-registry.ts";

const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

const EXTENSION_FORMATS: Record<string, DocumentFormat> = {
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  txt: "text",
  text: "text",
  log: "text",
  html: "html",
  htm: "html",
  xhtml: "html",
  csv: "csv",
  tsv: "tsv",
  tab: "tsv",
  docx: "docx",
  pptx: "pptx",
  epub: "epub",
  pdf: "pdf",
  json: "json",
  jsonl: "jsonl",
  ndjson: "jsonl",
  yaml: "yaml",
  yml: "yaml",
  png: "image",
  jpg: "image",
  jpeg: "image",
  webp: "image",
  gif: "image",
};

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function startsWith(bytes: Uint8Array, signature: number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((value, index) => bytes[index] === value);
}

function zipKind(bytes: Uint8Array): DocumentFormat | undefined {
  if (!startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) && !startsWith(bytes, [0x50, 0x4b, 0x05, 0x06])) {
    return undefined;
  }
  // ZIP central-directory names are stored in plaintext; inspect cheaply.
  const probe = Buffer.from(bytes.subarray(0, Math.min(bytes.length, 1_000_000))).toString("latin1");
  if (probe.includes("word/document.xml")) return "docx";
  if (probe.includes("ppt/slides/")) return "pptx";
  if (probe.includes("META-INF/container.xml") || probe.includes(".opf")) return "epub";
  return undefined;
}

/** Detect a document format from its filename and, when ambiguous, its bytes. */
export function detectFormat(filename: string, bytes?: Uint8Array): DocumentFormat {
  const extension = filename.includes(".") ? (filename.split(".").pop() ?? "").toLowerCase() : "";
  const declared = EXTENSION_FORMATS[extension];
  if (declared !== undefined) return declared;
  if (bytes !== undefined) {
    if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "pdf";
    if (sniffMimeType(bytes) !== undefined) return "image";
    const zip = zipKind(bytes);
    if (zip !== undefined) return zip;
    const head = decodeUtf8(bytes.subarray(0, 512)).trimStart();
    if (/^<!doctype\s+html/i.test(head) || /^<html[\s>]/i.test(head)) return "html";
    if (head.startsWith("{") || head.startsWith("[")) return "json";
    if (head.startsWith("<")) return "html";
  }
  return "text";
}

function titleFromMarkdown(markdown: string, filename: string): string {
  const heading = /^#\s+(.+)$/m.exec(markdown);
  if (heading !== null) return (heading[1] as string).trim();
  const base = filename.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  return base.length > 0 ? base : "Untitled document";
}

function finalize(
  format: DocumentFormat,
  parts: { title: string; markdown: string; warnings?: string[]; metadata?: Record<string, unknown> },
  filename: string,
  bytes: Uint8Array,
): ParsedDocument {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const title = parts.title.trim().length > 0 ? parts.title.trim() : titleFromMarkdown(parts.markdown, filename);
  return {
    title,
    markdown: parts.markdown.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim(),
    format,
    metadata: { filename, ...(parts.metadata ?? {}) },
    warnings: parts.warnings ?? [],
    byteLength: bytes.byteLength,
    sha256,
  };
}

/**
 * Parse any supported institutional document into clean Markdown.
 *
 * Binary inputs are passed as `Uint8Array`; text formats may be passed as a
 * string. Oversized inputs are cut to `maxBytes` and reported in `warnings`.
 */
export async function parseDocument(
  input: Uint8Array | string,
  filename: string,
  options: ParseOptions = {},
): Promise<ParsedDocument> {
  const originalBytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const truncationWarnings: string[] = [];
  let bytes = originalBytes;
  if (bytes.byteLength > maxBytes) {
    bytes = bytes.subarray(0, maxBytes);
    truncationWarnings.push(`Input truncated from ${originalBytes.byteLength} to ${maxBytes} bytes`);
  }

  const format = detectFormat(filename, originalBytes);
  const isTextFormat =
    format === "markdown" || format === "text" || format === "html" || format === "csv" || format === "tsv" || format === "json" || format === "jsonl" || format === "yaml";
  const text = isTextFormat ? decodeUtf8(bytes) : "";
  const zipLimits = { maxEntryBytes: options.maxZipEntryBytes, maxTotalBytes: options.maxZipTotalBytes };

  switch (format) {
    case "markdown":
    case "text": {
      const title = titleFromMarkdown(text, filename);
      return finalize(format, { title, markdown: text, warnings: truncationWarnings, metadata: { characters: text.length } }, filename, originalBytes);
    }
    case "html": {
      const parsed = htmlToMarkdown(text);
      return finalize(
        "html",
        { title: parsed.title, markdown: parsed.markdown, warnings: [...truncationWarnings, ...parsed.warnings] },
        filename,
        originalBytes,
      );
    }
    case "csv":
    case "tsv": {
      const delimiter = options.delimiter ?? (format === "tsv" ? "\t" : ",");
      const parsed = csvToMarkdown(text, {
        delimiter,
        maxRowsPerTable: options.maxRowsPerTable,
      });
      const warnings = [...truncationWarnings];
      if (parsed.rows === 0) warnings.push("CSV contained no data rows");
      return finalize(
        format,
        {
          title: parsed.title,
          markdown: parsed.markdown,
          warnings,
          metadata: { rows: parsed.rows, columns: parsed.columns, tables: parsed.tables, delimiter },
        },
        filename,
        originalBytes,
      );
    }
    case "docx": {
      const parsed = docxToMarkdown(bytes, zipLimits);
      return finalize("docx", { ...parsed, warnings: [...truncationWarnings, ...parsed.warnings] }, filename, originalBytes);
    }
    case "pptx": {
      const parsed = pptxToMarkdown(bytes, zipLimits);
      return finalize("pptx", { ...parsed, warnings: [...truncationWarnings, ...parsed.warnings] }, filename, originalBytes);
    }
    case "epub": {
      const parsed = epubToMarkdown(bytes, zipLimits);
      return finalize("epub", { ...parsed, warnings: [...truncationWarnings, ...parsed.warnings] }, filename, originalBytes);
    }
    case "pdf": {
      const parsed = await pdfToMarkdown(bytes, filename, options);
      return finalize("pdf", { ...parsed, warnings: [...truncationWarnings, ...parsed.warnings] }, filename, originalBytes);
    }
    case "json": {
      const parsed = jsonToMarkdown(text, filename);
      return finalize("json", { ...parsed, warnings: [...truncationWarnings, ...parsed.warnings] }, filename, originalBytes);
    }
    case "jsonl": {
      const parsed = jsonlToMarkdown(text, filename);
      return finalize("jsonl", { ...parsed, warnings: [...truncationWarnings, ...parsed.warnings] }, filename, originalBytes);
    }
    case "yaml": {
      const parsed = yamlToMarkdown(text, filename);
      return finalize("yaml", { ...parsed, warnings: [...truncationWarnings, ...parsed.warnings] }, filename, originalBytes);
    }
    case "image": {
      const declaredMime = inferImageMimeType(filename);
      const parsed = parseImageMedia(bytes, filename, {
        maxBytes,
        ...(declaredMime ? { mimeType: declaredMime } : {}),
      });
      return finalize(
        "image",
        {
          title: parsed.title,
          markdown: parsed.markdown,
          warnings: [...truncationWarnings, ...parsed.warnings],
          metadata: {
            mimeType: parsed.mimeType,
            hasMedia: true,
            mediaSha256: parsed.sha256,
            ...(parsed.width !== undefined ? { width: parsed.width } : {}),
            ...(parsed.height !== undefined ? { height: parsed.height } : {}),
            strippedSegments: parsed.strippedSegments,
            cleanByteLength: parsed.cleanBytes.byteLength,
          },
        },
        filename,
        // L1.5: the document hash is computed over the stripped bytes.
        parsed.cleanBytes,
      );
    }
    default:
      return finalize("text", { title: filename, markdown: text, warnings: truncationWarnings }, filename, originalBytes);
  }
}

/** Inspect a ZIP archive (used by callers that need entry-level metadata). */
export function inspectArchive(bytes: Uint8Array, options: ParseOptions = {}): {
  entries: string[];
  warnings: string[];
} {
  const archive = readZipArchive(bytes, {
    maxEntryBytes: options.maxZipEntryBytes,
    maxTotalBytes: options.maxZipTotalBytes,
  });
  return { entries: [...archive.entries.keys()], warnings: archive.warnings };
}
