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
import {
  docxToMarkdown,
  epubToMarkdown,
  listZipEntryNames,
  pptxToMarkdown,
  readZipArchive,
} from "./office.ts";
import { pdfToMarkdown } from "./pdf.ts";
import {
  BINARY_DOCUMENT_FORMATS,
  PayloadTooLargeError,
  UnsupportedFormatError,
  type DocumentFormat,
  type ParseOptions,
  type ParsedDocument,
} from "./types.ts";
import { xlsxToMarkdown } from "./xlsx.ts";
import { looksLikeXml, xmlToMarkdown } from "./xml.ts";
import { extractStructuredDocument, STRUCTURED_DOCUMENT_SCHEMA } from "./p69-doc-structure.ts";
import { computeImmutableRevisionRecord } from "./p77-revision-identity.ts";

export * from "./types.ts";
export * from "./html.ts";
export * from "./csv.ts";
export * from "./office.ts";
export * from "./pdf.ts";
export * from "./ocr-config.ts";
export * from "./ocr-client.ts";
export * from "./ocr-render.ts";
export * from "./json-yaml.ts";
export * from "./image.ts";
export * from "./extract-images.ts";
export * from "./xlsx.ts";
export * from "./xml.ts";
export * from "./code-graph.ts";
export * from "./p60-symbol-projection.ts";
export {
  CODE_GRAPH_V2_SCHEMA,
  normalizeRelativePath,
  computeStableSymbolId,
  sliceLocator,
  extractCodeGraphV2,
  extractStableCodeGraph,
  computeSymbolImpactNeighborhood,
  type SourceLocator,
  type StableCodeSymbol,
  type StableImportBinding,
  type StableCodeImport,
  type StableCodeEdge,
  type StableCodeGraphExtraction,
  type StableSymbolIdInput,
  type ExtractCodeGraphV2Options,
  type SymbolBoundGovernanceDecision,
  type SymbolGovernanceDecisionJoin,
  type ImpactNeighborhoodNode,
  type SymbolImpactNeighborhoodInput,
  type SymbolImpactNeighborhood,
  type CodeEdgePredicate as CodeGraphV2EdgePredicate,
  type CodeResolutionStatus as CodeGraphV2ResolutionStatus,
  formatCodeLocator as formatCodeGraphV2Locator,
} from "./p67-code-graph-v2.ts";
export * from "./loader-registry.ts";
export * from "./p69-doc-structure.ts";
export * from "./p77-revision-identity.ts";
export * from "./p77-text-layout.ts";
export * from "./p77-table-reanchor.ts";
export * from "./p77-figure-region.ts";

/**
 * Single authoritative input ceiling: 100 MB.
 *
 * 149-page scanned PDFs and institution-sized workbooks are the target corpus,
 * so the ceiling is no longer the historical 64 MiB. `feeders`, connectors, the
 * CLI and the server must read this constant instead of hard-coding their own.
 */
export const DEFAULT_MAX_BYTES = 100_000_000;

/** Sample window for the binary sniff: the first 8 KiB are decisive. */
const BINARY_SAMPLE_BYTES = 8 * 1024;

/** Share of control / non-UTF-8 bytes above which a sample counts as binary. */
const MAX_BINARY_SAMPLE_RATIO = 0.3;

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
  xlsx: "xlsx",
  epub: "epub",
  pdf: "pdf",
  xml: "xml",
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

/** Canonical raster image extensions (metadata is stripped on ingest). */
export const SUPPORTED_IMAGE_EXTENSIONS: readonly string[] = Object.freeze([
  "gif",
  "jpeg",
  "jpg",
  "png",
  "webp",
]);

/**
 * Every extension `parseDocument()` can route, sorted.
 *
 * CLIs, UIs, feeders and connectors must derive their allow-lists from this
 * constant (and {@link SUPPORTED_IMAGE_EXTENSIONS} /
 * {@link SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS}) instead of keeping private
 * copies — that drift is exactly how `.xlsx` uploads silently went missing.
 */
export const SUPPORTED_DOCUMENT_EXTENSIONS: readonly string[] = Object.freeze(
  Object.keys(EXTENSION_FORMATS).sort(),
);

/** Document extensions that exclude rasters (no image metadata stripping needed). */
export const SUPPORTED_TEXT_AND_DOCUMENT_EXTENSIONS: readonly string[] = Object.freeze(
  SUPPORTED_DOCUMENT_EXTENSIONS.filter((extension) => !SUPPORTED_IMAGE_EXTENSIONS.includes(extension)),
);

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((value, index) => bytes[index] === value);
}

function asciiSignature(text: string): readonly number[] {
  return Object.freeze([...text].map((char) => char.charCodeAt(0)));
}

function isZipMagic(bytes: Uint8Array): boolean {
  // local file header, empty archive (EOCD only), spanned/split marker
  return (
    startsWith(bytes, [0x50, 0x4b, 0x03, 0x04]) ||
    startsWith(bytes, [0x50, 0x4b, 0x05, 0x06]) ||
    startsWith(bytes, [0x50, 0x4b, 0x07, 0x08])
  );
}

/** Binary signatures a text router must never decode as UTF-8. */
const BINARY_SIGNATURES: ReadonlyArray<{ label: string; bytes: readonly number[] }> = [
  // Legacy binary Office (.doc / .xls / .ppt) and MSI: OLE2 compound file.
  { label: "legacy binary Office (.doc/.xls/.ppt)", bytes: [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] },
  { label: "ELF binary", bytes: asciiSignature("\x7fELF") },
  { label: "Mach-O binary", bytes: [0xcf, 0xfa, 0xed, 0xfe] },
  { label: "Mach-O binary", bytes: [0xce, 0xfa, 0xed, 0xfe] },
  { label: "Mach-O binary", bytes: [0xfe, 0xed, 0xfa, 0xce] },
  { label: "Mach-O binary", bytes: [0xfe, 0xed, 0xfa, 0xcf] },
  { label: "PE/COFF executable", bytes: [0x4d, 0x5a] },
  { label: "gzip stream", bytes: [0x1f, 0x8b] },
  { label: "bzip2 stream", bytes: [0x42, 0x5a, 0x68] },
  { label: "7-Zip archive", bytes: [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] },
  { label: "RAR archive", bytes: [0x52, 0x61, 0x72, 0x21, 0x1a, 0x07] },
  { label: "SQLite database", bytes: asciiSignature("SQLite format 3\u0000") },
  { label: "WASM module", bytes: [0x00, 0x61, 0x73, 0x6d] },
];

function isControlByte(byte: number): boolean {
  // Tab, LF, CR and FF are normal in text; every other C0 control is not.
  return byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0d && byte !== 0x0c;
}

/**
 * Validate the sample as UTF-8, tolerating a sequence cut at the sample edge.
 *
 * `BINARY_SAMPLE_BYTES` (8192) is not a multiple of 3, so `subarray(0, 8192)`
 * regularly ends inside a 2-, 3- or 4-byte sequence. A strict one-shot decode
 * would throw on that dangling continuation and misclassify a perfectly valid
 * Japanese/Thai/emoji/dense-German file as binary. Streaming mode buffers a
 * trailing incomplete sequence instead of failing, while still rejecting every
 * genuinely invalid byte before it.
 */
function isUtf8Sample(sample: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample, { stream: true });
    return true;
  } catch {
    return false;
  }
}

/** Ratio-based fallback: NUL bytes or mostly control / non-UTF-8 bytes. */
function looksLikeBinarySample(sample: Uint8Array): boolean {
  if (sample.length === 0) return false;
  let control = 0;
  let high = 0;
  for (const byte of sample) {
    if (byte === 0x00) return true;
    if (isControlByte(byte) || byte === 0x7f) control += 1;
    else if (byte >= 0x80) high += 1;
  }
  if (control / sample.length > MAX_BINARY_SAMPLE_RATIO) return true;
  if (high === 0) return false;
  // High bytes are ordinary in UTF-8 prose (umlauts, CJK); only count them
  // when the sample is not valid UTF-8 at all.
  if (isUtf8Sample(sample)) return false;
  return (control + high) / sample.length > MAX_BINARY_SAMPLE_RATIO;
}

/**
 * True when `bytes` are binary and must not be decoded as UTF-8 text.
 *
 * Recognised containers get a specific label ({@link describeBinaryInput}):
 * every ZIP signature counts as binary here (`PK\x03\x04`, `PK\x05\x06`,
 * `PK\x07\x08`) — the router classifies Office/EPUB archives from the central
 * directory *before* consulting this predicate, so only genuine archives and
 * unknown ZIPs reach it. OLE2 legacy Office files, executables, gzip / bzip2 /
 * 7-Zip / RAR archives, SQLite databases and WASM modules are caught by
 * signature, and anything else by a NUL / control-byte sample over the first
 * 8 KiB. Valid UTF-8 prose with umlauts or CJK characters stays text.
 */
export function looksLikeBinary(bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false;
  if (describeBinarySignature(bytes) !== undefined) return true;
  // Any ZIP reaching this point is an archive the router did not recognise.
  if (isZipMagic(bytes)) return true;
  return looksLikeBinarySample(bytes.subarray(0, Math.min(bytes.length, BINARY_SAMPLE_BYTES)));
}

function describeBinarySignature(bytes: Uint8Array): string | undefined {
  for (const signature of BINARY_SIGNATURES) {
    if (startsWith(bytes, signature.bytes)) return signature.label;
  }
  return undefined;
}

/** Human-readable reason for a binary refusal (mirrored into the error message). */
function describeBinaryInput(bytes: Uint8Array): string {
  const signature = describeBinarySignature(bytes);
  if (signature !== undefined) return signature;
  if (isZipMagic(bytes)) return "ZIP archive that is not DOCX/PPTX/XLSX/EPUB";
  return "binary data (NUL or non-UTF-8 control bytes)";
}

/**
 * Classify a ZIP by its central directory (read from the END of the archive, so
 * a 100 MB DOCX whose `word/document.xml` sits past the first megabyte is still
 * recognised, and ZIP64 archives work too).
 */
function zipKind(bytes: Uint8Array): DocumentFormat | undefined {
  if (!isZipMagic(bytes)) return undefined;
  let names: string[];
  try {
    names = listZipEntryNames(bytes).map((name) => name.toLowerCase());
  } catch {
    return undefined;
  }
  if (names.includes("word/document.xml")) return "docx";
  if (names.some((name) => name.startsWith("ppt/slides/"))) return "pptx";
  if (names.includes("xl/workbook.xml") || names.some((name) => /^xl\/worksheets\/.*\.xml$/.test(name))) {
    return "xlsx";
  }
  if (names.includes("meta-inf/container.xml") || names.some((name) => name.endsWith(".opf"))) return "epub";
  return undefined;
}

/** HTML head sniff — only consulted when the head is *not* XML. */
function looksLikeHtmlHead(head: string): boolean {
  return /^<(?:!doctype\s+html\b|html[\s>]|head[\s>]|body[\s>]|meta[\s>]|title[\s>]|link[\s>]|script[\s>]|style[\s>]|div[\s>]|p[\s>]|a[\s>]|span[\s>]|table[\s>]|ul[\s>]|ol[\s>]|form[\s>]|h[1-6][\s>])/i.test(
    head,
  );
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
    // XML before HTML: an ERP/JATS/config export keeps its tags and attributes
    // only when it is routed to `xmlToMarkdown()`.
    if (looksLikeXml(head)) return "xml";
    if (looksLikeHtmlHead(head)) return "html";
    if (head.startsWith("{") || head.startsWith("[")) return "json";
  }
  return "text";
}

/** `AbortError` (never a generic `Error`) so callers can detect cancellation. */
function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

/** Read `signal.aborted` through a call so TypeScript's narrowing cannot leak. */
function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal !== undefined && signal.aborted;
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
 * string. Oversized text inputs are cut to `maxBytes` and reported in
 * `warnings`; oversized binary containers throw {@link PayloadTooLargeError}.
 * Binary bytes that no parser recognises throw {@link UnsupportedFormatError}
 * instead of being decoded as UTF-8 garbage.
 */
export async function parseDocument(
  input: Uint8Array | string,
  filename: string,
  options: ParseOptions = {},
): Promise<ParsedDocument> {
  if (isSignalAborted(options.signal)) throw abortError();
  const originalBytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const format = detectFormat(filename, originalBytes);
  const isBinaryFormat = BINARY_DOCUMENT_FORMATS.includes(format);

  const truncationWarnings: string[] = [];
  let bytes = originalBytes;
  if (originalBytes.byteLength > maxBytes) {
    if (isBinaryFormat) {
      // Slicing a ZIP destroys its central directory and slicing a PDF destroys
      // its xref trailer: refuse cleanly instead of returning garbage.
      throw new PayloadTooLargeError(
        `${filename} is ${originalBytes.byteLength} bytes, above the ${maxBytes}-byte limit; ` +
          `${format} is a binary container and cannot be truncated`,
        { maxBytes, actualBytes: originalBytes.byteLength, filename, format },
      );
    }
    bytes = originalBytes.subarray(0, maxBytes);
    truncationWarnings.push(`Input truncated from ${originalBytes.byteLength} to ${maxBytes} bytes`);
  }

  const isTextFormat =
    format === "markdown" ||
    format === "text" ||
    format === "html" ||
    format === "csv" ||
    format === "tsv" ||
    format === "json" ||
    format === "jsonl" ||
    format === "yaml" ||
    format === "xml";
  // A raw ZIP / OLE2 / NUL-heavy blob misnamed `.txt` or `.md` must be refused
  // instead of ingested as `PK\x03\x04…` garbage.
  if ((format === "text" || format === "markdown") && looksLikeBinary(originalBytes)) {
    const reason = describeBinaryInput(originalBytes);
    throw new UnsupportedFormatError(
      `${filename} looks like ${reason}, not UTF-8 text; ` +
        "rename it to a supported extension (.docx/.xlsx/.pptx/.epub/.pdf) or convert it first",
      { filename, reason },
    );
  }
  const text = isTextFormat ? decodeUtf8(bytes) : "";
  const zipLimits = { maxEntryBytes: options.maxZipEntryBytes, maxTotalBytes: options.maxZipTotalBytes };

  const MAX_STRUCTURED_EXTRACT_BYTES = 1_048_576;
  const structuredMetadata = (
    structuredFormat: "markdown" | "text" | "html",
    content: string,
    extraMetadata: Record<string, unknown> = {},
  ): Record<string, unknown> => {
    const revision = computeImmutableRevisionRecord({
      scopeId: "document",
      sourceId: "document",
      filename,
      bytes: originalBytes,
    });
    if (originalBytes.byteLength > MAX_STRUCTURED_EXTRACT_BYTES) {
      return {
        ...extraMetadata,
        revision: revision.contentDigest,
        revisionHash: revision.revisionHash,
        immutableRevision: revision,
        structuredExtractionSkippedReason: "exceeds_structured_byte_cap",
      };
    }
    const structuredDocument = extractStructuredDocument({
      format: structuredFormat,
      filename,
      content,
    });
    return {
      ...extraMetadata,
      structuredDocumentSchema: STRUCTURED_DOCUMENT_SCHEMA,
      structuredDocument,
      revision: revision.contentDigest,
      revisionHash: revision.revisionHash,
      immutableRevision: revision,
    };
  };

  switch (format) {
    case "markdown":
    case "text": {
      const title = titleFromMarkdown(text, filename);
      return finalize(
        format,
        {
          title,
          markdown: text,
          warnings: truncationWarnings,
          metadata: structuredMetadata(format, text, { characters: text.length }),
        },
        filename,
        originalBytes,
      );
    }
    case "html": {
      const parsed = htmlToMarkdown(text);
      return finalize(
        "html",
        {
          title: parsed.title,
          markdown: parsed.markdown,
          warnings: [...truncationWarnings, ...parsed.warnings],
          metadata: structuredMetadata("html", text),
        },
        filename,
        originalBytes,
      );
    }
    case "xml": {
      const parsed = xmlToMarkdown(text, filename, {
        maxDepth: options.maxXmlDepth,
        maxNodes: options.maxXmlNodes,
      });
      return finalize(
        "xml",
        {
          title: parsed.title,
          markdown: parsed.markdown,
          warnings: [...truncationWarnings, ...parsed.warnings],
          metadata: {
            rootTag: parsed.metadata.rootTag,
            elements: parsed.metadata.elements,
            attributes: parsed.metadata.attributes,
            truncated: parsed.metadata.truncated,
          },
        },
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
    case "xlsx": {
      const parsed = xlsxToMarkdown(bytes, {
        ...zipLimits,
        maxRowsPerTable: options.maxRowsPerTable,
        maxCells: options.maxXlsxCells,
      });
      return finalize("xlsx", { ...parsed, warnings: [...truncationWarnings, ...parsed.warnings] }, filename, originalBytes);
    }
    case "epub": {
      const parsed = epubToMarkdown(bytes, zipLimits);
      return finalize("epub", { ...parsed, warnings: [...truncationWarnings, ...parsed.warnings] }, filename, originalBytes);
    }
    case "pdf": {
      // `PdfParseOptions` extends `ParseOptions`, so the poppler (`pdftotext`)
      // and opt-in local OCR flags ride along unchanged.
      const parsed = await pdfToMarkdown(bytes, filename, {
        ...options,
        ...(options.allowLocalOcr === undefined ? {} : { allowLocalOcr: options.allowLocalOcr }),
      });
      if (isSignalAborted(options.signal)) throw abortError();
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
