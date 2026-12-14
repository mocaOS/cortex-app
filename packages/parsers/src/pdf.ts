/**
 * PDF → Markdown.
 *
 * A fast, pure-JavaScript extractor for text-based PDFs: it inflates
 * `FlateDecode` content streams and reads the `BT … ET` text operators
 * (`Tj`, `TJ`, `'`, `"`, including literal, hex and UTF-16BE strings).
 *
 * Real-world PDFs frequently use CID-encoded fonts, so two zero-dependency
 * layers keep their text readable: a pure-JS `ToUnicode` CMap decoder (Office,
 * LaTeX and German umlaut documents stop being gibberish) and an optional local
 * `pdftotext` (poppler-utils) fallback that is only consulted when the pure-JS
 * result is thin or garbled and nothing better is configured.
 *
 * When a Docling service is configured (`doclingUrl` or `DOCLING_SERVICE_URL`)
 * the original bytes are posted there FIRST — before any inflation or latin1
 * conversion — so OCR of a 90 MB scan never allocates hundreds of megabytes of
 * JS strings. Both the official `docling-serve` (`POST /v1/convert/file`,
 * multipart field `files`) and custom sidecars (multipart field `file`) are
 * supported.
 */

import { spawn } from "node:child_process";
import { inflateRawSync, inflateSync } from "node:zlib";

import type { ParseOptions } from "./types.ts";

export interface PdfResult {
  title: string;
  markdown: string;
  warnings: string[];
  metadata: Record<string, unknown>;
}

/**
 * PDF parsing options. Extends the shared `ParseOptions` (Wave 2a lifts the
 * shared fields), and stays fully optional so every existing caller compiles
 * unchanged.
 */
export interface PdfParseOptions extends ParseOptions {
  /** Caller cancellation; aborts an in-flight Docling request or `pdftotext` child. */
  signal?: AbortSignal;
  /** Set to `false` to disable the optional local `pdftotext` fallback. */
  allowLocalPdfToText?: boolean;
  /** Injectable `pdftotext` runner (tests, custom sandboxes). */
  pdfToTextRunner?: PdfToTextRunner;
}

/** Pluggable local text extractor; must never be required for parsing to work. */
export type PdfToTextRunner = (
  bytes: Uint8Array,
  options: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<string | null>;

const MIN_TEXT_LENGTH = 24;
/** 149-page CPU-OCR scans easily exceed two minutes. */
const DEFAULT_DOCLING_TIMEOUT_MS = 300_000;
const DEFAULT_PDFTOTEXT_TIMEOUT_MS = 30_000;
/** Above this size Docling results short-circuit local extraction entirely. */
const LARGE_PDF_BYTES = 2 * 1024 * 1024;
/** Hard ceiling for one inflated content stream. */
const MAX_INFLATED_STREAM_BYTES = 32 * 1024 * 1024;
/** Hard ceiling for all inflated content streams of one PDF. */
const MAX_TOTAL_INFLATED_STREAM_BYTES = 128 * 1024 * 1024;
/** Hard ceiling for glyph→text entries recorded from CMaps of one PDF. */
const MAX_CMAP_ENTRIES = 65_536;
/** Hard ceiling for `bfchar`/`bfrange` iterations across all CMaps of one PDF. */
const MAX_CMAP_ITERATIONS = 65_536;
/** Hard ceiling for `pdftotext` stdout kept in memory. */
const MAX_PDFTOTEXT_STDOUT_BYTES = 16 * 1024 * 1024;

const SCANNED_HINT = "PDF appears to be scanned; set doclingUrl or DOCLING_SERVICE_URL for OCR";
const INFLATION_BUDGET_HINT = `PDF content streams exceed the ${MAX_TOTAL_INFLATED_STREAM_BYTES / (1024 * 1024)} MiB extraction budget; remaining streams skipped`;
const THIN_TEXT_HINT = "PDF has little or no extractable text (possibly scanned)";
const GARBLED_HINT = "PDF text appears CID-encoded/garbled; configure DOCLING_SERVICE_URL for accurate extraction";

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
function decodeHexString(
  content: string,
  start: number,
  unicodeMap?: ReadonlyMap<number, string>,
): { text: string; end: number } {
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
  if (unicodeMap !== undefined && unicodeMap.size > 0) {
    const wide = decodeWideCodesWithMap(bytes, unicodeMap);
    if (wide !== undefined) return { text: wide, end: index + 1 };
    const narrow = decodeNarrowCodesWithMap(bytes, unicodeMap);
    if (narrow !== undefined) return { text: narrow, end: index + 1 };
  }
  return { text: decodePdfBytes(bytes), end: index + 1 };
}

/** Decode 2-byte glyph codes through a `ToUnicode` table; `undefined` when nothing matched. */
function decodeWideCodesWithMap(
  bytes: number[],
  unicodeMap: ReadonlyMap<number, string>,
): string | undefined {
  if (bytes.length < 2) return undefined;
  let text = "";
  let hits = 0;
  let cursor = 0;
  for (; cursor + 1 < bytes.length; cursor += 2) {
    const high = bytes[cursor] as number;
    const low = bytes[cursor + 1] as number;
    const mapped = unicodeMap.get((high << 8) | low);
    if (mapped !== undefined) {
      text += mapped;
      hits += 1;
      continue;
    }
    text += decodePdfBytes([high, low]);
  }
  if (cursor < bytes.length) text += decodePdfBytes([bytes[cursor] as number]);
  return hits > 0 ? text : undefined;
}

/** Decode 1-byte glyph codes through a `ToUnicode` table; `undefined` when nothing matched. */
function decodeNarrowCodesWithMap(
  bytes: number[],
  unicodeMap: ReadonlyMap<number, string>,
): string | undefined {
  let text = "";
  let hits = 0;
  for (const byte of bytes) {
    const mapped = unicodeMap.get(byte);
    if (mapped !== undefined) {
      text += mapped;
      hits += 1;
      continue;
    }
    text += decodePdfBytes([byte]);
  }
  return hits > 0 ? text : undefined;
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
export function extractTextFromContentStream(
  content: string,
  unicodeMap?: ReadonlyMap<number, string>,
): string {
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
      const decoded = decodeHexString(content, index + 1, unicodeMap);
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

// ---------------------------------------------------------------------------
// ToUnicode CMaps (pure JS)
// ---------------------------------------------------------------------------

function cleanHex(value: string): string {
  return value.replace(/[^0-9a-fA-F]/g, "").toLowerCase();
}

function hexToBytes(value: string): number[] {
  const clean = cleanHex(value);
  const bytes: number[] = [];
  for (let index = 0; index + 1 < clean.length; index += 2) {
    bytes.push(Number.parseInt(clean.slice(index, index + 2), 16));
  }
  if (clean.length % 2 === 1) {
    const last = clean.slice(-1);
    if (last.length === 1) bytes.push(Number.parseInt(`${last}0`, 16));
  }
  return bytes;
}

/** Decode a CMap destination as UTF-16BE (a trailing single byte becomes one code point). */
function decodeCMapBytes(bytes: number[]): string {
  let text = "";
  let index = 0;
  while (index + 1 < bytes.length) {
    text += String.fromCharCode(((bytes[index] as number) << 8) | (bytes[index + 1] as number));
    index += 2;
  }
  if (index < bytes.length) text += String.fromCharCode(bytes[index] as number);
  return text;
}

/** Add `delta` to a big-endian byte sequence in place (range destinations). */
function incrementCMapBytes(bytes: number[], delta: number): void {
  let carry = delta;
  for (let index = bytes.length - 1; index >= 0 && carry > 0; index -= 1) {
    const sum = (bytes[index] as number) + carry;
    bytes[index] = sum & 0xff;
    carry = sum >>> 8;
  }
}

/** Tokenize a `bfchar`/`bfrange` body into hex strings and bracketed arrays. */
function tokenizeCMapSection(body: string, limit: number): Array<string | string[]> {
  const tokens: Array<string | string[]> = [];
  let index = 0;
  while (index < body.length && tokens.length < limit) {
    const char = body[index];
    if (char === "<") {
      const end = body.indexOf(">", index + 1);
      if (end < 0) break;
      tokens.push(cleanHex(body.slice(index + 1, end)));
      index = end + 1;
      continue;
    }
    if (char === "[") {
      const end = body.indexOf("]", index + 1);
      const inner = end < 0 ? body.slice(index + 1) : body.slice(index + 1, end);
      const items: string[] = [];
      for (const match of inner.matchAll(/<([0-9a-fA-F\s]*)>/g)) items.push(cleanHex(match[1] ?? ""));
      tokens.push(items);
      index = end < 0 ? body.length : end + 1;
      continue;
    }
    index += 1;
  }
  return tokens;
}

/** Work budget shared by every CMap of one PDF, so merging cannot blow up. */
interface CMapBudget {
  /** Glyph codes recorded so far. */
  entries: number;
  /** `bfchar` pairs / `bfrange` offsets processed so far. */
  iterations: number;
}

function createCMapBudget(): CMapBudget {
  return { entries: 0, iterations: 0 };
}

function cmapBudgetExhausted(budget: CMapBudget): boolean {
  return budget.entries >= MAX_CMAP_ENTRIES || budget.iterations >= MAX_CMAP_ITERATIONS;
}

function recordCMapEntry(map: Map<number, string>, budget: CMapBudget, code: number, text: string): void {
  if (text.length === 0) return;
  if (!map.has(code)) budget.entries += 1;
  map.set(code, text);
}

function applyCMapBfChar(
  tokens: Array<string | string[]>,
  map: Map<number, string>,
  budget: CMapBudget,
): void {
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    if (cmapBudgetExhausted(budget)) return;
    const source = tokens[index];
    const target = tokens[index + 1];
    if (typeof source !== "string" || typeof target !== "string") continue;
    const code = Number.parseInt(source, 16);
    if (!Number.isFinite(code)) continue;
    budget.iterations += 1;
    recordCMapEntry(map, budget, code, decodeCMapBytes(hexToBytes(target)));
  }
}

function applyCMapBfRange(
  tokens: Array<string | string[]>,
  map: Map<number, string>,
  budget: CMapBudget,
): void {
  for (let index = 0; index + 2 < tokens.length; index += 3) {
    if (cmapBudgetExhausted(budget)) return;
    const start = tokens[index];
    const end = tokens[index + 1];
    const target = tokens[index + 2];
    if (typeof start !== "string" || typeof end !== "string" || target === undefined) break;
    const startCode = Number.parseInt(start, 16);
    const endCode = Number.parseInt(end, 16);
    if (!Number.isFinite(startCode) || !Number.isFinite(endCode) || endCode < startCode) continue;
    const span = Math.min(endCode - startCode, 0xffff);
    if (Array.isArray(target)) {
      for (let offset = 0; offset <= span; offset += 1) {
        if (cmapBudgetExhausted(budget)) return;
        const item = target[offset];
        if (typeof item !== "string") break;
        budget.iterations += 1;
        recordCMapEntry(map, budget, startCode + offset, decodeCMapBytes(hexToBytes(item)));
      }
      continue;
    }
    const current = hexToBytes(target);
    for (let offset = 0; offset <= span; offset += 1) {
      if (cmapBudgetExhausted(budget)) return;
      budget.iterations += 1;
      recordCMapEntry(map, budget, startCode + offset, decodeCMapBytes(current));
      incrementCMapBytes(current, 1);
    }
  }
}

/**
 * Merge one CMap stream into `map` under a shared hard budget.
 *
 * The scanner is strictly linear — `indexOf` always resumes after the previous
 * block — so a CMap with a missing `endbfchar`/`endbfrange` stops immediately
 * instead of rescanning the tail once per block (no quadratic blowup). Both the
 * entry count and the iteration count are capped globally, so hostile CMaps
 * finish in milliseconds instead of seconds.
 */
function parseCMapInto(stream: string, map: Map<number, string>, budget: CMapBudget): void {
  const sections = [
    { begin: "beginbfchar", end: "endbfchar", range: false },
    { begin: "beginbfrange", end: "endbfrange", range: true },
  ] as const;
  for (const section of sections) {
    let cursor = 0;
    while (!cmapBudgetExhausted(budget)) {
      const start = stream.indexOf(section.begin, cursor);
      if (start < 0) break;
      const bodyStart = start + section.begin.length;
      const end = stream.indexOf(section.end, bodyStart);
      if (end < 0) break;
      const remaining = MAX_CMAP_ITERATIONS - budget.iterations;
      const tokens = tokenizeCMapSection(stream.slice(bodyStart, end), Math.max(3, remaining * 3 + 3));
      if (section.range) applyCMapBfRange(tokens, map, budget);
      else applyCMapBfChar(tokens, map, budget);
      cursor = end + section.end.length;
    }
    if (cmapBudgetExhausted(budget)) break;
  }
}

/**
 * Parse a PDF `ToUnicode` CMap into a glyph-code → Unicode string table.
 *
 * Supports the standard `beginbfchar`/`endbfchar` pairs and both
 * `beginbfrange`/`endbfrange` forms (`<start> <end> <dstStart>` and
 * `<start> <end> [<dst1> <dst2> …]`), 1- and 2-byte source codes, and
 * UTF-16BE destinations (including German umlauts and `€`).
 *
 * Bounded per parse: at most `MAX_CMAP_ENTRIES` entries and
 * `MAX_CMAP_ITERATIONS` iterations, so a hostile CMap cannot stall ingestion.
 */
export function parseToUnicodeCMap(stream: string): Map<number, string> {
  const map = new Map<number, string>();
  if (stream.length > 0) parseCMapInto(stream, map, createCMapBudget());
  return map;
}

// ---------------------------------------------------------------------------
// Stream inflation (bounded)
// ---------------------------------------------------------------------------

interface PdfStreamsResult {
  streams: string[];
  unicodeMap: Map<number, string>;
  warnings: string[];
}

function isType0CMapStream(text: string): boolean {
  return (
    text.includes("begincmap") && (text.includes("beginbfchar") || text.includes("beginbfrange"))
  );
}

function extractContentStreams(bytes: Uint8Array): PdfStreamsResult {
  const warnings: string[] = [];
  const raw = Buffer.from(bytes).toString("latin1");
  const streams: string[] = [];
  const unicodeMap = new Map<number, string>();
  // One budget for every CMap of this PDF: merging cannot blow up either.
  const cmapBudget = createCMapBudget();
  let inflatedBytes = 0;
  let budgetExhausted = false;

  const pushStream = (text: string): void => {
    // ToUnicode CMaps are lookup data, not visible text.
    if (isType0CMapStream(text)) {
      if (!cmapBudgetExhausted(cmapBudget)) parseCMapInto(text, unicodeMap, cmapBudget);
      return;
    }
    streams.push(text);
  };

  const chargeBudget = (size: number): boolean => {
    if (inflatedBytes + size > MAX_TOTAL_INFLATED_STREAM_BYTES) return false;
    inflatedBytes += size;
    return true;
  };

  const marker = "stream";
  let searchFrom = 0;
  while (searchFrom < raw.length) {
    if (budgetExhausted) break;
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
      let text: string | undefined;
      try {
        text = inflateSync(data, { maxOutputLength: MAX_INFLATED_STREAM_BYTES }).toString("latin1");
      } catch {
        try {
          text = inflateRawSync(data, { maxOutputLength: MAX_INFLATED_STREAM_BYTES }).toString("latin1");
        } catch {
          warnings.push("Failed to inflate a PDF content stream");
        }
      }
      if (text !== undefined) {
        if (!chargeBudget(text.length)) {
          budgetExhausted = true;
          warnings.push(INFLATION_BUDGET_HINT);
          break;
        }
        pushStream(text);
      }
    } else if (!/\/Filter\b/.test(dict)) {
      const text = data.toString("latin1");
      if (!chargeBudget(text.length)) {
        budgetExhausted = true;
        warnings.push(INFLATION_BUDGET_HINT);
        break;
      }
      pushStream(text);
    }
  }
  return { streams, unicodeMap, warnings };
}

// ---------------------------------------------------------------------------
// Cheap structural probes (no full-buffer latin1 conversion)
// ---------------------------------------------------------------------------

function matchesAscii(bytes: Uint8Array, start: number, literal: string): boolean {
  if (start + literal.length > bytes.length) return false;
  for (let index = 0; index < literal.length; index += 1) {
    if (bytes[start + index] !== literal.charCodeAt(index)) return false;
  }
  return true;
}

function isPdfWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09 || byte === 0x0c || byte === 0x00;
}

/** Count `/Type /Page` objects directly on the raw bytes (large-PDF path). */
function countPagesFromBytes(bytes: Uint8Array): number {
  let count = 0;
  let index = 0;
  while (index < bytes.length) {
    if (bytes[index] !== 0x2f) {
      index += 1;
      continue;
    }
    if (!matchesAscii(bytes, index, "/Type")) {
      index += 1;
      continue;
    }
    let cursor = index + 5;
    while (cursor < bytes.length && isPdfWhitespace(bytes[cursor] as number)) cursor += 1;
    if (matchesAscii(bytes, cursor, "/Page") && bytes[cursor + 5] !== 0x73) count += 1;
    index = cursor + 5;
  }
  return count;
}

/** Look for `/Title (…)` only in the head and trailer windows (large-PDF path). */
function metadataTitleFromBytes(bytes: Uint8Array): string {
  const windowSize = 128 * 1024;
  const tailStart = Math.max(0, bytes.length - windowSize);
  const tailTitle = pdfMetadataTitle(Buffer.from(bytes.subarray(tailStart)).toString("latin1"));
  if (tailTitle.length > 0) return tailTitle;
  if (tailStart === 0) return "";
  return pdfMetadataTitle(Buffer.from(bytes.subarray(0, windowSize)).toString("latin1"));
}

function pdfMetadataTitle(raw: string): string {
  const match = /\/Title\s*\(([^)]*)\)/.exec(raw);
  if (match === null) return "";
  const decoded = decodeLiteralString(match[1] as string, 0).text.trim();
  return decoded;
}

function pdfStructureInfo(bytes: Uint8Array, cheap: boolean): { pages: number; metadataTitle: string } {
  if (cheap) {
    return { pages: countPagesFromBytes(bytes), metadataTitle: metadataTitleFromBytes(bytes) };
  }
  const raw = Buffer.from(bytes).toString("latin1");
  return {
    pages: (raw.match(/\/Type\s*\/Page[^s]/g) ?? []).length,
    metadataTitle: pdfMetadataTitle(raw),
  };
}

// ---------------------------------------------------------------------------
// Docling
// ---------------------------------------------------------------------------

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

function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

/** Read `signal.aborted` without leaking TypeScript's control-flow narrowing. */
function isAborted(signal?: AbortSignal): boolean {
  return signal !== undefined && signal.aborted;
}

/**
 * Optional Docling conversion. POSTs the PDF as multipart/form-data and
 * accepts the official `docling-serve` shape (`{ document: { md_content } }`)
 * as well as `{ markdown }`, `{ md }`, `{ text }` or `{ content }` JSON from
 * custom sidecars, or a plain-text response.
 *
 * A caller `options.signal` abort is propagated as an `AbortError` so an
 * aborted ingest job stops immediately instead of silently degrading to the
 * pure-JS extractor; a timeout degrades to a warning.
 */
export async function doclingConvert(
  bytes: Uint8Array,
  filename: string,
  options: PdfParseOptions,
): Promise<{ markdown: string; title: string; warnings: string[] }> {
  const callerSignal = options.signal;
  if (isAborted(callerSignal)) throw abortError();
  const url = (options.doclingUrl ?? process.env.DOCLING_SERVICE_URL)?.trim();
  if (url === undefined || url.length === 0) {
    return { markdown: "", title: "", warnings: [SCANNED_HINT] };
  }
  const target = resolveDoclingTarget(url);
  const timeoutMs = options.doclingTimeoutMs ?? DEFAULT_DOCLING_TIMEOUT_MS;
  const controller = new AbortController();
  const forwardAbort = () => controller.abort();
  callerSignal?.addEventListener("abort", forwardAbort, { once: true });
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
    if (isAborted(callerSignal)) throw abortError();
    if (controller.signal.aborted) {
      return {
        markdown: "",
        title: "",
        warnings: [`Docling sidecar request timed out after ${timeoutMs}ms`],
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      markdown: "",
      title: "",
      warnings: [`Docling sidecar request failed: ${message}`],
    };
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", forwardAbort);
  }
}

// ---------------------------------------------------------------------------
// Optional `pdftotext` (poppler-utils) fallback
// ---------------------------------------------------------------------------

/**
 * Default `pdftotext` runner: pipes the bytes to `pdftotext -layout - -` and
 * reads UTF-8 stdout. Returns `null` — silently — when poppler is not
 * installed (`ENOENT`), the process fails, or the timeout expires. Wires
 * `signal` to `SIGKILL` so an aborted job stops the child immediately.
 */
export const defaultPdfToTextRunner: PdfToTextRunner = (bytes, options) =>
  new Promise<string | null>((resolve) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PDFTOTEXT_TIMEOUT_MS;
    const signal = options.signal;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let child: ReturnType<typeof spawn> | undefined;

    function finish(value: string | null): void {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    }

    function onAbort(): void {
      child?.kill("SIGKILL");
      finish(null);
    }

    try {
      child = spawn("pdftotext", ["-layout", "-", "-"], { stdio: ["pipe", "pipe", "ignore"] });
    } catch {
      finish(null);
      return;
    }
    if (isAborted(signal)) {
      child.kill("SIGKILL");
      finish(null);
      return;
    }
    timer = setTimeout(() => {
      child?.kill("SIGKILL");
      finish(null);
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      const remaining = MAX_PDFTOTEXT_STDOUT_BYTES - stdoutBytes;
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        stdoutBytes += chunk.length;
        return;
      }
      // Stop accumulating (and stop the child) instead of buffering forever.
      if (remaining > 0) {
        chunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
      }
      child?.kill("SIGTERM");
      finish(Buffer.concat(chunks).toString("utf8"));
    });
    child.on("error", () => finish(null));
    child.on("close", (code: number | null) => {
      finish(code === 0 ? Buffer.concat(chunks).toString("utf8") : null);
    });
    child.stdin?.on("error", () => {
      /* EPIPE after a kill: nothing to report. */
    });
    // Zero-copy view over the caller's bytes: no full duplicate of a 90 MB PDF.
    child.stdin?.end(Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength));
  });

async function runPdfToText(bytes: Uint8Array, options: PdfParseOptions): Promise<string | null> {
  const runner = options.pdfToTextRunner ?? defaultPdfToTextRunner;
  try {
    return await runner(bytes, {
      timeoutMs: DEFAULT_PDFTOTEXT_TIMEOUT_MS,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (isAborted(options.signal)) throw error;
    return null;
  }
}

// ---------------------------------------------------------------------------
// PDF → Markdown
// ---------------------------------------------------------------------------

function doclingOutcome(
  docling: { markdown: string; title: string },
  metadataTitle: string,
  baseName: string,
  warnings: string[],
  metadata: Record<string, unknown>,
): PdfResult {
  const title = docling.title || metadataTitle || firstLineTitle(docling.markdown) || baseName;
  return {
    title,
    markdown: `# ${title}\n\n${docling.markdown}`.trim(),
    warnings,
    metadata,
  };
}

/** Extract a PDF into Markdown, preferring Docling when it is configured. */
export async function pdfToMarkdown(
  bytes: Uint8Array,
  filename: string,
  options: PdfParseOptions = {},
): Promise<PdfResult> {
  const signal = options.signal;
  if (isAborted(signal)) throw abortError();

  const baseName = filename.replace(/\.[^.]+$/, "") || "Untitled PDF";
  const configuredDoclingUrl = (options.doclingUrl ?? process.env.DOCLING_SERVICE_URL)?.trim() ?? "";
  const doclingConfigured = configuredDoclingUrl.length > 0;
  const largePdf = bytes.byteLength > LARGE_PDF_BYTES;
  const warnings: string[] = [];

  // 1. Docling-first: never inflate streams or latin1-copy the whole buffer
  // before the configured OCR service had its chance.
  let docling: { markdown: string; title: string; warnings: string[] } | undefined;
  if (doclingConfigured) {
    docling = await doclingConvert(bytes, filename, options);
    warnings.push(...docling.warnings);
    if (docling.markdown.length > 0 && largePdf) {
      const pages = countPagesFromBytes(bytes);
      return doclingOutcome(docling, metadataTitleFromBytes(bytes), baseName, warnings, {
        pages,
        scanned: false,
        docling: true,
        streams: 0,
      });
    }
  }

  // 2. Local pure-JS extraction (skipped only for large PDFs Docling converted).
  const { streams, unicodeMap, warnings: streamWarnings } = extractContentStreams(bytes);
  warnings.push(...streamWarnings);
  const { pages, metadataTitle } = pdfStructureInfo(bytes, largePdf);

  let text = "";
  for (const stream of streams) {
    const extracted = extractTextFromContentStream(stream, unicodeMap);
    if (extracted.length > 0) text += `${extracted}\n\n`;
  }
  text = text.trim();

  const thinText = text.replace(/\s/g, "").length < MIN_TEXT_LENGTH;
  const garbledText = looksGarbledPdfText(text);

  if (docling !== undefined && docling.markdown.length > 0) {
    if (thinText) warnings.push(THIN_TEXT_HINT);
    return doclingOutcome(docling, metadataTitle, baseName, warnings, {
      pages,
      scanned: thinText,
      docling: true,
      streams: streams.length,
    });
  }

  if (thinText) warnings.push(THIN_TEXT_HINT);
  if (!doclingConfigured && thinText) {
    // No URL configured: this only materialises the actionable scanned warning.
    const fallbackDocling = await doclingConvert(bytes, filename, options);
    warnings.push(...fallbackDocling.warnings);
    if (fallbackDocling.markdown.length > 0) {
      return doclingOutcome(fallbackDocling, metadataTitle, baseName, warnings, {
        pages,
        scanned: thinText,
        docling: true,
        streams: streams.length,
      });
    }
  }

  // 3. Optional local `pdftotext` rescue for thin or garbled pure-JS text.
  if (thinText || garbledText) {
    if (options.allowLocalPdfToText !== false) {
      const pdftotext = await runPdfToText(bytes, options);
      if (isAborted(signal)) throw abortError();
      if (
        pdftotext !== null &&
        pdftotext.replace(/\s/g, "").length >= MIN_TEXT_LENGTH &&
        !looksGarbledPdfText(pdftotext)
      ) {
        text = pdftotext.trim();
        const title = metadataTitle || firstLineOfText(text) || baseName;
        return {
          title,
          markdown: `# ${title}\n\n${text}`.trim(),
          warnings,
          metadata: { pages, scanned: false, docling: false, pdftotext: true, streams: streams.length },
        };
      }
    }
  }

  if (text.length === 0) {
    // Honest empty output: the ingest layer rejects `markdown.trim().length === 0`
    // instead of indexing a fake `_No extractable text._` placeholder.
    return {
      title: metadataTitle || baseName,
      markdown: "",
      warnings,
      metadata: { pages, scanned: true, docling: false, noExtractableText: true, streams: streams.length },
    };
  }

  if (garbledText) warnings.push(GARBLED_HINT);

  const title = metadataTitle || firstLineOfText(text) || baseName;
  return {
    title,
    markdown: `# ${title}\n\n${text}`.trim(),
    warnings,
    metadata: { pages, scanned: thinText, docling: false, streams: streams.length },
  };
}

function firstLineOfText(text: string): string {
  return (text.split("\n").find((line) => line.trim().length > 0) ?? "").trim().slice(0, 120);
}

function firstLineTitle(markdown: string): string {
  const heading = /^#\s+(.+)$/m.exec(markdown);
  if (heading !== null) return (heading[1] as string).trim();
  return (markdown.split("\n").find((line) => line.trim().length > 0) ?? "").trim().slice(0, 120);
}
