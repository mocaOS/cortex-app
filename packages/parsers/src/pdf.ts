/**
 * PDF → Markdown.
 *
 * A fast, pure-JavaScript extractor for text-based PDFs: it inflates
 * `FlateDecode` content streams and reads the `BT … ET` text operators
 * (`Tj`, `TJ`, `'`, `"`, including literal, hex and UTF-16BE strings).
 *
 * The pure-JS extractor cannot resolve CID-encoded fonts without ToUnicode
 * CMaps, so real-world PDFs often yield gibberish. When a Docling service is
 * configured (`doclingUrl` or `DOCLING_SERVICE_URL`) the original bytes are
 * posted there first, and the returned Markdown is used instead. Both the
 * official `docling-serve` (`POST /v1/convert/file`, multipart field `files`)
 * and custom sidecars (multipart field `file`) are supported.
 */

import { inflateRawSync, inflateSync } from "node:zlib";

import type { ParseOptions } from "./types.ts";

export interface PdfResult {
  title: string;
  markdown: string;
  warnings: string[];
  metadata: Record<string, unknown>;
}

const MIN_TEXT_LENGTH = 24;
const DEFAULT_DOCLING_TIMEOUT_MS = 120_000;

/**
 * Heuristic for CID-encoded / garbled PDF extraction: long enough to be real
 * text, but with too few actual letters to be readable prose.
 */
export function looksGarbledPdfText(text: string): boolean {
  const compact = text.replace(/\s+/g, "");
  if (compact.length < 40) return false;
  const letters = compact.match(/\p{L}/gu)?.length ?? 0;
  return letters / compact.length < 0.35;
}

const CP1252_HIGH: Record<number, string> = {
  0x80: "€",
  0x82: "‚",
  0x83: "ƒ",
  0x84: "„",
  0x85: "…",
  0x86: "†",
  0x87: "‡",
  0x88: "ˆ",
  0x89: "‰",
  0x8a: "Š",
  0x8b: "‹",
  0x8c: "Œ",
  0x8e: "Ž",
  0x91: "‘",
  0x92: "’",
  0x93: "“",
  0x94: "”",
  0x95: "•",
  0x96: "–",
  0x97: "—",
  0x98: "˜",
  0x99: "™",
  0x9a: "š",
  0x9b: "›",
  0x9c: "œ",
  0x9e: "ž",
  0x9f: "Ÿ",
};

function decodePdfBytes(bytes: number[]): string {
  let out = "";
  for (const byte of bytes) {
    if (byte >= 0x20 && byte <= 0x7e) out += String.fromCharCode(byte);
    else if (byte === 0x0a || byte === 0x0d || byte === 0x09) out += String.fromCharCode(byte);
    else if (byte >= 0xa0) out += String.fromCharCode(byte);
    else if (CP1252_HIGH[byte] !== undefined) out += CP1252_HIGH[byte] as string;
  }
  return out;
}

/** Decode a PDF literal string beginning just after `(`. */
function decodeLiteralString(content: string, start: number): { text: string; end: number } {
  const bytes: number[] = [];
  let depth = 1;
  let index = start;
  while (index < content.length) {
    const char = content[index] as string;
    if (char === "\\") {
      const next = content[index + 1];
      if (next === undefined) break;
      if (next === "n") {
        bytes.push(0x0a);
        index += 2;
      } else if (next === "r") {
        bytes.push(0x0d);
        index += 2;
      } else if (next === "t") {
        bytes.push(0x09);
        index += 2;
      } else if (next === "b") {
        bytes.push(0x08);
        index += 2;
      } else if (next === "f") {
        bytes.push(0x0c);
        index += 2;
      } else if (next === "(" || next === ")" || next === "\\") {
        bytes.push(next.charCodeAt(0));
        index += 2;
      } else if (next === "\n") {
        index += 2;
      } else if (next === "\r") {
        index += content[index + 2] === "\n" ? 3 : 2;
      } else if (/[0-7]/.test(next)) {
        let octal = next;
        let cursor = index + 2;
        while (octal.length < 3 && cursor < content.length && /[0-7]/.test(content[cursor] as string)) {
          octal += content[cursor] as string;
          cursor += 1;
        }
        bytes.push(Number.parseInt(octal, 8) & 0xff);
        index = cursor;
      } else {
        bytes.push(next.charCodeAt(0));
        index += 2;
      }
      continue;
    }
    if (char === "(") {
      depth += 1;
      bytes.push(0x28);
      index += 1;
      continue;
    }
    if (char === ")") {
      depth -= 1;
      if (depth === 0) return { text: decodePdfBytes(bytes), end: index + 1 };
      bytes.push(0x29);
      index += 1;
      continue;
    }
    bytes.push(char.charCodeAt(0) & 0xff);
    index += 1;
  }
  return { text: decodePdfBytes(bytes), end: index };
}

/** Decode a PDF hex string beginning just after `<`. */
function decodeHexString(content: string, start: number): { text: string; end: number } {
  let hex = "";
  let index = start;
  while (index < content.length && content[index] !== ">") {
    const char = content[index] as string;
    if (/[0-9a-fA-F]/.test(char)) hex += char;
    index += 1;
  }
  if (hex.length % 2 === 1) hex += "0";
  const bytes: number[] = [];
  for (let cursor = 0; cursor < hex.length; cursor += 2) {
    bytes.push(Number.parseInt(hex.slice(cursor, cursor + 2), 16));
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    let text = "";
    for (let cursor = 2; cursor + 1 < bytes.length; cursor += 2) {
      const code = ((bytes[cursor] as number) << 8) | (bytes[cursor + 1] as number);
      text += String.fromCharCode(code);
    }
    return { text, end: index + 1 };
  }
  return { text: decodePdfBytes(bytes), end: index + 1 };
}

function isDelimiter(char: string): boolean {
  return /[\s()<>[\]{}/%]/.test(char);
}

function readOperator(content: string, start: number): { operator: string; end: number } {
  let index = start;
  while (index < content.length && !isDelimiter(content[index] as string)) index += 1;
  return { operator: content.slice(start, index), end: index };
}

/** Extract visible text from one decoded PDF content stream. */
export function extractTextFromContentStream(content: string): string {
  const pieces: string[] = [];
  const strings: string[] = [];
  let index = 0;
  while (index < content.length) {
    const char = content[index] as string;
    if (char === "(") {
      const decoded = decodeLiteralString(content, index + 1);
      strings.push(decoded.text);
      index = decoded.end;
      continue;
    }
    if (char === "<" && content[index + 1] !== "<") {
      const decoded = decodeHexString(content, index + 1);
      strings.push(decoded.text);
      index = decoded.end;
      continue;
    }
    if (char === "/") {
      const token = readOperator(content, index + 1);
      index = token.end;
      continue;
    }
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (!isDelimiter(char)) {
      const token = readOperator(content, index);
      const operator = token.operator;
      if (operator === "Tj" || operator === "tj") {
        const text = strings.pop();
        if (text !== undefined) pieces.push(text);
      } else if (operator === "'" || operator === '"') {
        const text = strings.pop();
        if (text !== undefined) pieces.push(`\n${text}`);
      } else if (operator === "TJ") {
        pieces.push(strings.join(" "));
        strings.length = 0;
      } else if (operator === "Td" || operator === "TD" || operator === "T*" || operator === "Tm") {
        pieces.push("\n");
      } else if (operator === "ET" || operator === "BT") {
        pieces.push("\n");
      }
      index = token.end;
      continue;
    }
    index += 1;
  }
  // Whitespace-only operators (Td etc.) also flush an unfinished TJ array.
  if (strings.length > 0) pieces.push(strings.join(" "));

  let text = pieces.join("");
  text = text.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ");
  text = text.replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n");
  return text.trim();
}

interface PdfStreamsResult {
  streams: string[];
  warnings: string[];
}

function extractContentStreams(bytes: Uint8Array): PdfStreamsResult {
  const warnings: string[] = [];
  const raw = Buffer.from(bytes).toString("latin1");
  const streams: string[] = [];
  const marker = "stream";
  let searchFrom = 0;
  while (searchFrom < raw.length) {
    const streamIndex = raw.indexOf(marker, searchFrom);
    if (streamIndex < 0) break;
    searchFrom = streamIndex + marker.length;
    // Ignore "endstream" and occurrences inside names such as /Stream.
    const before = raw[streamIndex - 1];
    if (before !== undefined && !/[\s>]/.test(before)) continue;
    const dictStart = Math.max(0, raw.lastIndexOf("<<", streamIndex));
    const dict = raw.slice(dictStart, streamIndex);
    if (/\/Subtype\s*\/Image/.test(dict)) continue;
    let dataStart = streamIndex + marker.length;
    if (raw[dataStart] === "\r") dataStart += 1;
    if (raw[dataStart] === "\n") dataStart += 1;
    const endStream = raw.indexOf("endstream", dataStart);
    if (endStream < 0) break;
    let dataEnd = endStream;
    if (raw[dataEnd - 1] === "\n") dataEnd -= 1;
    if (raw[dataEnd - 1] === "\r") dataEnd -= 1;
    if (dataEnd <= dataStart) continue;
    const data = Buffer.from(bytes.subarray(dataStart, dataEnd));
    const usesFlate = /\/FlateDecode/.test(dict);
    if (usesFlate) {
      try {
        streams.push(inflateSync(data).toString("latin1"));
      } catch {
        try {
          streams.push(inflateRawSync(data).toString("latin1"));
        } catch {
          warnings.push("Failed to inflate a PDF content stream");
        }
      }
    } else if (!/\/Filter\b/.test(dict)) {
      streams.push(data.toString("latin1"));
    }
  }
  return { streams, warnings };
}

function pdfMetadataTitle(raw: string): string {
  const match = /\/Title\s*\(([^)]*)\)/.exec(raw);
  if (match === null) return "";
  const decoded = decodeLiteralString(match[1] as string, 0).text.trim();
  return decoded;
}

interface DoclingTarget {
  /** URL the request is actually posted to. */
  endpoint: string;
  /** True for the official `docling-serve` API (`/v1/convert/file`). */
  official: boolean;
}

/**
 * Resolve the configured Docling URL into a concrete endpoint.
 *
 * - URLs whose path contains `/v1/convert` are treated as official
 *   `docling-serve` endpoints (a trailing `/file` is appended if missing).
 * - Bare origins and `:5001` services default to `/v1/convert/file`.
 * - Everything else is a custom sidecar and is posted to verbatim.
 */
function resolveDoclingTarget(url: string): DoclingTarget {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { endpoint: url, official: false };
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  if (path.includes("/v1/convert")) {
    const endpoint = path.endsWith("/file") ? `${parsed.origin}${path}` : `${parsed.origin}${path}/file`;
    return { endpoint, official: true };
  }
  if (path === "" || parsed.port === "5001") {
    return { endpoint: `${parsed.origin}/v1/convert/file`, official: true };
  }
  return { endpoint: url, official: false };
}

/**
 * Optional Docling conversion. POSTs the PDF as multipart/form-data and
 * accepts the official `docling-serve` shape (`{ document: { md_content } }`)
 * as well as `{ markdown }`, `{ md }`, `{ text }` or `{ content }` JSON from
 * custom sidecars, or a plain-text response.
 */
export async function doclingConvert(
  bytes: Uint8Array,
  filename: string,
  options: ParseOptions,
): Promise<{ markdown: string; title: string; warnings: string[] }> {
  const url = (options.doclingUrl ?? process.env.DOCLING_SERVICE_URL)?.trim();
  if (url === undefined || url.length === 0) {
    return {
      markdown: "",
      title: "",
      warnings: ["PDF appears to be scanned; set doclingUrl or DOCLING_SERVICE_URL for OCR"],
    };
  }
  const target = resolveDoclingTarget(url);
  const timeoutMs = options.doclingTimeoutMs ?? DEFAULT_DOCLING_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const form = new FormData();
    form.append(target.official ? "files" : "file", new Blob([bytes], { type: "application/pdf" }), filename);
    if (target.official) form.append("to_formats", "md");
    const response = await fetch(target.endpoint, { method: "POST", body: form, signal: controller.signal });
    if (!response.ok) {
      return {
        markdown: "",
        title: "",
        warnings: [`Docling sidecar returned HTTP ${response.status}`],
      };
    }
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("json")) {
      const text = await response.text();
      return { markdown: text.trim(), title: "", warnings: [] };
    }
    const payload = (await response.json()) as Record<string, unknown>;
    const document = payload.document;
    const officialDocument =
      typeof document === "object" && document !== null ? (document as Record<string, unknown>) : undefined;
    const markdownCandidate =
      officialDocument?.md_content ?? payload.markdown ?? payload.md ?? payload.text ?? payload.content;
    const markdown = typeof markdownCandidate === "string" ? markdownCandidate.trim() : "";
    const title = typeof payload.title === "string" ? payload.title.trim() : "";
    if (markdown.length === 0) {
      return { markdown: "", title, warnings: ["Docling sidecar returned no Markdown"] };
    }
    return { markdown, title, warnings: [] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      markdown: "",
      title: "",
      warnings: [`Docling sidecar request failed: ${message}`],
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Extract a PDF into Markdown, preferring Docling when it is configured. */
export async function pdfToMarkdown(
  bytes: Uint8Array,
  filename: string,
  options: ParseOptions = {},
): Promise<PdfResult> {
  const { streams, warnings } = extractContentStreams(bytes);
  const raw = Buffer.from(bytes).toString("latin1");
  const pages = (raw.match(/\/Type\s*\/Page[^s]/g) ?? []).length;
  const metadataTitle = pdfMetadataTitle(raw);

  let text = "";
  for (const stream of streams) {
    const extracted = extractTextFromContentStream(stream);
    if (extracted.length > 0) text += `${extracted}\n\n`;
  }
  text = text.trim();

  const sourceWarnings = [...warnings];
  const thinText = text.replace(/\s/g, "").length < MIN_TEXT_LENGTH;
  const configuredDoclingUrl = (options.doclingUrl ?? process.env.DOCLING_SERVICE_URL)?.trim() ?? "";

  // Docling runs FIRST whenever it is configured: pure-JS extraction can
  // silently produce CID-encoded gibberish that is longer than MIN_TEXT_LENGTH.
  if (configuredDoclingUrl.length > 0) {
    if (thinText) sourceWarnings.push("PDF has little or no extractable text (possibly scanned)");
    const docling = await doclingConvert(bytes, filename, options);
    sourceWarnings.push(...docling.warnings);
    if (docling.markdown.length > 0) {
      const title = docling.title || metadataTitle || firstLineTitle(docling.markdown) || filename.replace(/\.[^.]+$/, "");
      const markdown = `# ${title}\n\n${docling.markdown}`.trim();
      return {
        title,
        markdown,
        warnings: sourceWarnings,
        metadata: { pages, scanned: thinText, docling: true, streams: streams.length },
      };
    }
  } else if (thinText) {
    sourceWarnings.push("PDF has little or no extractable text (possibly scanned)");
    const docling = await doclingConvert(bytes, filename, options);
    sourceWarnings.push(...docling.warnings);
    if (docling.markdown.length > 0) {
      const title = docling.title || metadataTitle || firstLineTitle(docling.markdown) || filename.replace(/\.[^.]+$/, "");
      const markdown = `# ${title}\n\n${docling.markdown}`.trim();
      return {
        title,
        markdown,
        warnings: sourceWarnings,
        metadata: { pages, scanned: true, docling: true, streams: streams.length },
      };
    }
  }

  if (looksGarbledPdfText(text)) {
    sourceWarnings.push("PDF text appears CID-encoded/garbled; configure DOCLING_SERVICE_URL for accurate extraction");
  }

  const firstLine = text.split("\n").find((line) => line.trim().length > 0) ?? "";
  const title = metadataTitle || firstLine.trim().slice(0, 120) || filename.replace(/\.[^.]+$/, "") || "Untitled PDF";
  const body = text.length > 0 ? text : "_No extractable text._";
  return {
    title,
    markdown: `# ${title}\n\n${body}`.trim(),
    warnings: sourceWarnings,
    metadata: { pages, scanned: thinText, docling: false, streams: streams.length },
  };
}

function firstLineTitle(markdown: string): string {
  const heading = /^#\s+(.+)$/m.exec(markdown);
  if (heading !== null) return (heading[1] as string).trim();
  return (markdown.split("\n").find((line) => line.trim().length > 0) ?? "").trim().slice(0, 120);
}
