/**
 * PDF → Markdown.
 *
 * A fast, pure-JavaScript extractor for text-based PDFs: it inflates
 * `FlateDecode` content streams and reads the `BT … ET` text operators
 * (`Tj`, `TJ`, `'`, `"`, including literal, hex and UTF-16BE strings).
 *
 * Extraction is poppler-first, because hand-written content-stream readers are
 * the *last* resort for real-world CID/Identity-H fonts:
 *
 *  1. Docling (`doclingUrl` / `DOCLING_SERVICE_URL`) — unchanged first choice.
 *  2. `pdftotext -layout` (poppler-utils, optional) — runs BEFORE any stream
 *     inflation, so a 1 MB CID-font PDF yields 52 KB of clean text instead of
 *     488 chunks of `a\n\na\n\nÞÞ\n\na7ÞÞ` noise.
 *  3. Pure-JS `ToUnicode` CMap decoding via {@link assessPdfTextQuality}.
 *  4. Optional bounded local OCR (`allowLocalOcr`, `pdftoppm` + `tesseract`).
 *
 * Every layer is gated by a real multi-signal text-quality oracle, so garbled
 * text is never returned as Markdown: an unreadable PDF fails closed with
 * `markdown: ""`, `metadata.noExtractableText` and a machine-readable
 * `errorCode` instead of poisoning the index with glyph noise.
 *
 * When a Docling service is configured the original bytes are posted there
 * FIRST — before any inflation or latin1 conversion — so OCR of a 100 MB scan
 * never allocates hundreds of megabytes of JS strings. Both the official
 * `docling-serve` (`POST /v1/convert/file`, multipart field `files`) and custom
 * sidecars (multipart field `file`) are supported.
 */

import { spawn } from "node:child_process";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync, inflateSync } from "node:zlib";

import { createOcrClient, type OcrClient } from "./ocr-client.ts";
import { resolveOcrConfig } from "./ocr-config.ts";
import {
  createEmptyOcrStats,
  hasEmbeddedImageObject,
  runExternalPdfOcr,
  runLocalPdfOcrPages,
  type OcrRunStats,
  type PdfPageRenderer,
} from "./ocr-render.ts";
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
  /** Set to `false` to disable the optional local `pdftotext` extractor. */
  allowLocalPdfToText?: boolean;
  /**
   * Set to `true` to enable the bounded local OCR fallback
   * (`pdftoppm -png -r 200` + `tesseract -l deu+eng`). Default `false`:
   * CPU OCR is slow, so it only runs when a caller opts in.
   */
  allowLocalOcr?: boolean;
  /** Injectable `pdftotext` runner (tests, custom sandboxes). */
  pdfToTextRunner?: PdfToTextRunner;
  /** Injectable local OCR runner (tests, custom sandboxes). */
  pdfOcrRunner?: PdfOcrRunner;
  /** Injectable page renderer for external/local page OCR (hermetic tests). */
  pdfPageRenderer?: PdfPageRenderer;
  /**
   * Set to `false` to disable the page-level mixed-PDF OCR rescue. Defaults
   * to enabled whenever `allowLocalOcr === true`.
   */
  allowMixedPageOcr?: boolean;
}

/** Pluggable local text extractor; must never be required for parsing to work. */
export type PdfToTextRunner = (
  bytes: Uint8Array,
  options: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<string | null>;

/** Pluggable local OCR extractor; `null` means "no OCR available/possible". */
export type PdfOcrRunner = (
  bytes: Uint8Array,
  options: { timeoutMs?: number; signal?: AbortSignal },
) => Promise<string | null>;

const MIN_TEXT_LENGTH = 24;
/** 149-page CPU-OCR scans easily exceed two minutes. */
const DEFAULT_DOCLING_TIMEOUT_MS = 300_000;
const DEFAULT_PDFTOTEXT_TIMEOUT_MS = 30_000;
/** CPU OCR is slow: one bounded budget for the whole run (149 scans > 5 min). */
const DEFAULT_OCR_TIMEOUT_MS = 600_000;
/** Highest page number rendered for local OCR (`pdftoppm -l`). */
const DEFAULT_OCR_MAX_PAGES = 200;
/**
 * Pages rendered per `pdftoppm` batch. Each batch's PNGs are deleted as soon
 * as `tesseract` finishes them, so peak temp disk stays bounded (<= 10 pages)
 * even for a 149-page scanned PDF on a tmpfs `/tmp`.
 */
const OCR_PAGE_BATCH_SIZE = 10;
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
const PDFTOTEXT_GARBLED_HINT = "pdftotext output appears CID-encoded/garbled; discarded instead of indexing it";
const DOCLING_GARBLED_HINT = "Docling returned garbled Markdown; discarded instead of indexing it";

/** Below this many non-whitespace characters a text is never judged garbled. */
const MIN_QUALITY_LENGTH = 40;
/** Short texts are still checked for hard CID rattles from this length on. */
const MIN_SHORT_QUALITY_LENGTH = 8;

/**
 * Multi-signal verdict on one extracted text.
 *
 * `garbled` is the fail-closed gate: a garbled text is never turned into
 * Markdown (never indexed), and `reasons` names every signal that fired so an
 * operator can see *why* a PDF was refused.
 */
export interface PdfTextQuality {
  /** True when the text is usable prose (non-empty, no garble signal). */
  readable: boolean;
  /** True when at least one garble signal fired. */
  garbled: boolean;
  /** Stable machine-readable signal names, e.g. `low_char_entropy`. */
  reasons: string[];
  /** `\p{L}` characters / non-whitespace characters. */
  letterRatio: number;
  /** Characters of clean (>= 3 letter) words / non-whitespace characters. */
  wordCharRatio: number;
  /** Fraction of non-empty lines shorter than 5 characters. */
  shortLineRatio: number;
  /** CID-collision glyphs and Latin-1 symbol noise / non-whitespace characters. */
  suspiciousGlyphRatio: number;
  /** Shannon entropy in bits per non-whitespace character. */
  entropyBits: number;
}

/**
 * Glyphs that a decoded-as-Latin-1 Identity-H / Type0 stream produces: `ÞþÐð`
 * (`0xDE 0xFE 0xD0 0xF0`), soft hyphens, replacement characters and C0
 * controls.
 *
 * `Æ æ Ø ø` are deliberately absent: they are ordinary Danish/Norwegian
 * letters, and flagging them turned clean Nordic prose into "garbled".
 */
function isCidNoiseGlyph(code: number): boolean {
  return (
    code === 0xde || // Þ
    code === 0xfe || // þ
    code === 0xd0 || // Ð
    code === 0xf0 || // ð
    code === 0xad || // soft hyphen
    code === 0xfffd || // replacement character
    code <= 0x08 ||
    (code >= 0x0e && code <= 0x1f)
  );
}

/**
 * Latin-1 punctuation/symbol noise (`¤¦¨ª¬¯±²³µ¶·¸¹º¼½¾`, `×÷`).
 *
 * These also occur legitimately — a single `±2 mm` or `120 × 80 cm` in a spec
 * sheet is ~0.2 % of the text, far below the 8 % threshold — so the ratio, not
 * the presence, decides. German `äöüßÄÖÜ`, Polish `ąćęłńóśźż` and Danish/
 * Norwegian `ÆæØø` live outside this set and are never suspicious.
 */
function isSymbolNoiseGlyph(code: number): boolean {
  if (code >= 0xa1 && code <= 0xbf) return true;
  return code === 0xd7 || code === 0xf7;
}

/** Hard CID artefacts: thorn/eth collisions, soft hyphen, replacement, controls. */
const HARD_CID_CHAR_RE = /[ÞþÐð\u00AD\uFFFD\u0000-\u0008\u000E-\u001F]/;
/** Two or more adjacent thorn/eth/soft-hyphen glyphs: a glyph rattle. */
const CID_DOUBLETON_RE = /[ÞþÐð\u00AD]{2,}/;
const ASCII_ALNUM_RE = /[A-Za-z0-9]/;
/** ASCII digits and punctuation/symbols (`a7ÞÞ`, `a*ÞÞ`). */
const ASCII_DIGIT_OR_SYMBOL_RE = /[0-9\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e]/;
/** A pure number token: `1001`, `19,90`, `1.234,80`, `12.5%`, `€19,90`. */
const NUMERIC_TOKEN_RE = /^(?:CHF)?[€$£¥]?\d+(?:[.,:/'-]\d+)*[%€$£¥]?$/;
/** Trailing punctuation that does not disqualify a clean prose word. */
const TRAILING_PUNCTUATION_RE = /[.,;:!?)"'\]]+$/;
const LETTER_RE = /\p{L}/gu;
const NUMBER_RE = /\p{N}/gu;

/**
 * Count characters that belong to *clean* words: whitespace-delimited tokens
 * made purely of normal prose letters (>= 3 of them), with no hard CID noise
 * and at most one trailing punctuation mark. `a`, `ÞÞ`, `a7ÞÞ` and `a­íą`
 * contribute nothing, while `Bürodrehstühle`, `krzeseł`, `Ændringerne` and
 * `文章です。` do.
 */
function countCleanWordChars(text: string): number {
  let total = 0;
  for (const raw of text.split(/\s+/)) {
    if (raw.length === 0) continue;
    if (HARD_CID_CHAR_RE.test(raw)) continue;
    const token = raw.replace(TRAILING_PUNCTUATION_RE, "");
    if (token.length < 3) continue;
    const letters = token.match(LETTER_RE)?.length ?? 0;
    if (letters < 3) continue;
    // CJK/Thai tokens keep their script punctuation; 0.75 tolerates `。` and `、`.
    if (letters / token.length < 0.75) continue;
    total += letters;
  }
  return total;
}

/** A token of real letters only (`Þórður`, `Ærlig`, `Bürodrehstühle`). */
function isPureLetterWord(token: string): boolean {
  const stripped = token.replace(TRAILING_PUNCTUATION_RE, "");
  if (stripped.length < 3) return false;
  const letters = stripped.match(LETTER_RE)?.length ?? 0;
  return letters === stripped.length;
}

/**
 * A plausible real word: >= 4 letters of one script, at least 75 % of the
 * token, with no soft hyphen / control / U+FFFD artefact and no `ÞÞ` rattle.
 * `Þórður` and `Ærlig` qualify; `ÞÞ`, `a­íą` and `a7ÞÞ` do not.
 */
function isRealProseWord(token: string): boolean {
  const stripped = token.replace(TRAILING_PUNCTUATION_RE, "");
  if (stripped.length < 4) return false;
  const letters = stripped.match(LETTER_RE)?.length ?? 0;
  if (letters / stripped.length < 0.75) return false;
  if (/[\u00AD\uFFFD\u0000-\u0008\u000E-\u001F]/.test(stripped)) return false;
  return !CID_DOUBLETON_RE.test(stripped);
}

/**
 * A token that tangles ASCII letters/digits with a hard CID glyph: `a7ÞÞ`,
 * `a*ÞÞ`, `a­íą`, `ÞÞ`. Normal Icelandic words (`Þórður`) never qualify.
 */
function isMixedGlyphToken(token: string): boolean {
  if (!HARD_CID_CHAR_RE.test(token)) return false;
  if (CID_DOUBLETON_RE.test(token)) return true;
  if (!ASCII_ALNUM_RE.test(token)) return false;
  return ASCII_DIGIT_OR_SYMBOL_RE.test(token) || token.includes("\u00AD");
}

/** Shannon entropy in bits per non-whitespace character (sampled when huge). */
function shannonEntropy(text: string): number {
  if (text.length === 0) return 0;
  const sample = text.length > 200_000 ? text.slice(0, 200_000) : text;
  const counts = new Map<string, number>();
  let total = 0;
  for (const char of sample) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
    total += 1;
  }
  if (total === 0) return 0;
  let bits = 0;
  for (const count of counts.values()) {
    const probability = count / total;
    bits -= probability * Math.log2(probability);
  }
  return bits;
}

/**
 * Judge one extracted text on multiple independent signals.
 *
 * A single ratio is not enough: `a\n\na\n\nÞÞ\n\na7ÞÞ` is 85 % `\p{L}` letters
 * (`a` and `Þ` are both letters), so the historical letter-ratio test alone
 * called live CID garbage "clean". This oracle also measures CID glyph noise,
 * clean-word coverage, line fragmentation and character entropy, which catches
 * every observed failure class while leaving real German/Polish/English/CJK/
 * Cyrillic/Nordic prose and numeric invoice/spec tables untouched.
 */
export function assessPdfTextQuality(text: string): PdfTextQuality {
  const compact = text.replace(/\s+/g, "");
  const length = compact.length;
  const letters = compact.match(LETTER_RE)?.length ?? 0;
  const letterRatio = length === 0 ? 0 : letters / length;

  const lines = text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const shortLines = lines.filter((line) => line.length <= 4).length;
  const shortLineRatio = lines.length === 0 ? 0 : shortLines / lines.length;

  let suspicious = 0;
  let hardCidChars = 0;
  for (const token of text.split(/\s+/)) {
    if (token.length === 0) continue;
    // `Þ`/`ð` inside a real word are Icelandic letters, not CID collisions:
    // `Þórður`, `Guðrún` and `veður` count as prose, `ÞÞ`/`a7ÞÞ` as noise.
    const proseWord = isPureLetterWord(token);
    for (const char of token) {
      const code = char.codePointAt(0) ?? 0;
      // Soft hyphen (0xAD) sits inside the Latin-1 symbol range too, so it
      // must be classified as a hard CID glyph first.
      if (isCidNoiseGlyph(code)) {
        hardCidChars += 1;
        if (!proseWord) suspicious += 1;
        continue;
      }
      if (isSymbolNoiseGlyph(code)) suspicious += 1;
    }
  }
  const suspiciousGlyphRatio = length === 0 ? 0 : suspicious / length;

  const cleanWordChars = countCleanWordChars(text);
  const wordCharRatio = length === 0 ? 0 : Math.min(1, cleanWordChars / length);

  const tokens = text.split(/\s+/).filter((token) => token.length > 0);
  let mixedTokens = 0;
  for (const token of tokens) {
    if (isMixedGlyphToken(token)) mixedTokens += 1;
  }
  const mixedTokenRatio = tokens.length === 0 ? 0 : mixedTokens / tokens.length;

  // A clean invoice/price/spec table is letters+digits and real numbers, not
  // punctuation soup: `Artikel Menge … 1001 12 19,90` must never be "garbled".
  // LaTeX tabular rasters carry structural directives (`\begin{tabular}{ll}`,
  // `\hline`, `\\`, `&`) that are not prose: clean them ONLY for the table
  // shape checks, never for glyph/CID checks.
  const tableMetricsText = text.includes("\\begin{tabular}")
    ? text
        .replace(/\\begin\{tabular\}\{[^}]*\}/g, " ")
        .replace(/\\end\{tabular\}/g, " ")
        .replace(/\\cline\{[^}]*\}/g, " ")
        .replace(/\\(?:hline|toprule|midrule|bottomrule)\b/g, " ")
        .replace(/\\\\/g, " ")
        .replace(/&/g, " ")
    : text;
  const tableCompact = tableMetricsText.replace(/\s+/g, "");
  const tableLength = tableCompact.length;
  const tableLetters = tableCompact.match(LETTER_RE)?.length ?? 0;
  const tableDigits = tableCompact.match(NUMBER_RE)?.length ?? 0;
  const tableLetterRatio = tableLength === 0 ? 0 : tableLetters / tableLength;
  const tableAlnumRatio = tableLength === 0 ? 0 : (tableLetters + tableDigits) / tableLength;
  const tableLines = tableMetricsText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const tableShortLines = tableLines.filter((line) => line.length <= 4).length;
  const tableShortLineRatio = tableLines.length === 0 ? 0 : tableShortLines / tableLines.length;
  const tableCleanWordChars = countCleanWordChars(tableMetricsText);
  const tableWordCharRatio =
    tableLength === 0 ? 0 : Math.min(1, tableCleanWordChars / tableLength);
  const tableTokens = tableMetricsText.split(/\s+/).filter((token) => token.length > 0);
  const tableNumericTokens = tableTokens.filter((token) => NUMERIC_TOKEN_RE.test(token)).length;
  const tableLike =
    tableAlnumRatio >= 0.55 && (tableCleanWordChars >= 12 || tableNumericTokens >= 3);

  const entropyBits = shannonEntropy(compact);

  const reasons: string[] = [];
  if (length >= MIN_QUALITY_LENGTH) {
    if (tableLetterRatio < 0.35 && !tableLike) reasons.push("low_letter_ratio");
    if (suspiciousGlyphRatio >= 0.08) reasons.push("suspicious_glyphs");
    if (tokens.length >= 6 && mixedTokenRatio >= 0.1) reasons.push("mixed_glyph_tokens");
    if (tableLines.length >= 8 && tableShortLineRatio >= 0.65 && tableWordCharRatio < 0.4) {
      reasons.push("fragmented_short_lines");
    }
    if (length >= 80 && wordCharRatio < 0.25 && letterRatio >= 0.35 && !tableLike) {
      reasons.push("low_word_ratio");
    }
    if (length >= 100 && entropyBits < 2.2) reasons.push("low_char_entropy");
  } else if (length >= MIN_SHORT_QUALITY_LENGTH) {
    // Short snippets are not judged on ratios (a 12-character invoice cell or
    // `"Lokaler Text"` is legitimately tiny), but the exact production rattle
    // `a a ÞÞ a7ÞÞ a*ÞÞ` must still be caught — as long as no real word exists.
    const hasRealWord = tokens.some(isRealProseWord);
    const shortCidTokens = tokens.filter(isShortCidToken).length;
    if (!hasRealWord && hardCidChars >= 2 && (shortCidTokens > 0 || CID_DOUBLETON_RE.test(compact))) {
      reasons.push("short_cid_garbage");
    }
  }

  const garbled = reasons.length > 0;
  return {
    readable: !garbled && length > 0,
    garbled,
    reasons,
    letterRatio,
    wordCharRatio,
    shortLineRatio,
    suspiciousGlyphRatio,
    entropyBits,
  };
}

/** Short-token CID evidence: ASCII tangled with a hard glyph, no real word. */
function isShortCidToken(token: string): boolean {
  if (!HARD_CID_CHAR_RE.test(token)) return false;
  if (isRealProseWord(token)) return false;
  if (CID_DOUBLETON_RE.test(token)) return true;
  if (!ASCII_ALNUM_RE.test(token)) return false;
  return ASCII_DIGIT_OR_SYMBOL_RE.test(token) || token.includes("\u00AD");
}

/**
 * Heuristic for CID-encoded / garbled PDF extraction.
 *
 * Delegates to {@link assessPdfTextQuality} so every caller (including the
 * `pdftotext` fast path) shares one verdict.
 */
export function looksGarbledPdfText(text: string): boolean {
  return assessPdfTextQuality(text).garbled;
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
export const MAX_DOCLING_RESPONSE_BYTES = 64 * 1024 * 1024;

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    try {
      await response.body?.cancel();
    } catch {
      /* best effort */
    }
    throw new Error(`response exceeded ${maxBytes} byte ceiling (Content-Length: ${declared})`);
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`response exceeded ${maxBytes} byte ceiling`);
    }
    return { text, truncated: false };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      if (chunk.byteLength === 0) continue;
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`response exceeded ${maxBytes} byte ceiling`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = Buffer.concat(chunks);
  return { text: combined.toString("utf8"), truncated: false };
}

async function doclingConvert(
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
    const { text: rawBody } = await readBoundedResponseText(response, MAX_DOCLING_RESPONSE_BYTES);
    if (!contentType.includes("json")) {
      return { markdown: rawBody.trim(), title: "", warnings: [] };
    }
    const payload = JSON.parse(rawBody) as Record<string, unknown>;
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
// Optional `pdftotext` (poppler-utils) — the primary local extractor
// ---------------------------------------------------------------------------

/** Internal outcome of one `pdftotext` attempt (never leaves this module). */
interface PdfToTextOutcome {
  /** Extracted text, or `null` when nothing usable was produced. */
  text: string | null;
  /** True for a non-`ENOENT` failure: crash, non-zero exit or timeout. */
  failed: boolean;
  /** Human-readable failure reason (`enoent`, `exit_3`, `timeout`, …). */
  reason?: string;
}

/**
 * Default `pdftotext` runner: pipes the bytes to `pdftotext -layout - -` and
 * reads UTF-8 stdout. Returns `null` — silently — when poppler is not
 * installed (`ENOENT`), the process fails, or the timeout expires. Wires
 * `signal` to `SIGKILL` so an aborted job stops the child immediately.
 *
 * A pre-aborted signal never spawns a child at all: spawning a missing binary
 * would emit an asynchronous `ENOENT` `error` event after the promise already
 * resolved, which crashes a runner without poppler-utils installed.
 */
export const defaultPdfToTextRunner: PdfToTextRunner = async (bytes, options) => {
  if (isAborted(options.signal)) return null;
  const outcome = await runDefaultPdfToText(bytes, options);
  return outcome.text;
};

/** `ENOENT`/"Executable not found" means the binary is absent, not broken. */
function isMissingBinaryError(error: unknown): boolean {
  if (typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === "ENOENT") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /ENOENT|not found|no such file/i.test(message);
}

/**
 * The same binary, but reporting *why* nothing came back.
 *
 * A missing binary (`ENOENT`) is a normal environment fact and maps to
 * `pdf.no_extractable_text`; a crash, non-zero exit or timeout means the
 * installed tool failed on this file and maps to `pdf.pdftotext_failed`.
 */
function runDefaultPdfToText(
  bytes: Uint8Array,
  options: { timeoutMs?: number; signal?: AbortSignal },
): Promise<PdfToTextOutcome> {
  const signal = options.signal;
  if (isAborted(signal)) return Promise.resolve({ text: null, failed: false, reason: "aborted" });
  return new Promise<PdfToTextOutcome>((resolve) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_PDFTOTEXT_TIMEOUT_MS;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let child: ReturnType<typeof spawn> | undefined;

    function finish(value: PdfToTextOutcome): void {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(value);
    }

    function onAbort(): void {
      child?.kill("SIGKILL");
      finish({ text: null, failed: false, reason: "aborted" });
    }

    try {
      child = spawn("pdftotext", ["-layout", "-", "-"], {
        stdio: ["pipe", "pipe", "ignore"],
        env: process.env,
      });
    } catch (error) {
      // Includes `ENOENT` for a runner without poppler-utils installed.
      finish({ text: null, failed: !isMissingBinaryError(error), reason: "spawn_error" });
      return;
    }
    // Attach the error handler immediately: a missing binary reports `ENOENT`
    // asynchronously, and an unhandled `error` event would crash the process.
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({ text: null, failed: !isMissingBinaryError(error), reason: error.code ?? "spawn_error" });
    });
    child.stdin?.on("error", () => {
      /* EPIPE after a kill: nothing to report. */
    });
    if (isAborted(signal)) {
      child.kill("SIGKILL");
      finish({ text: null, failed: false, reason: "aborted" });
      return;
    }
    timer = setTimeout(() => {
      child?.kill("SIGKILL");
      finish({ text: null, failed: true, reason: "timeout" });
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
      finish({ text: Buffer.concat(chunks).toString("utf8"), failed: false, reason: "stdout_limit" });
    });
    child.on("close", (code: number | null) => {
      if (code === 0) {
        finish({ text: Buffer.concat(chunks).toString("utf8"), failed: false });
        return;
      }
      finish({ text: null, failed: true, reason: `exit_${code ?? "null"}` });
    });
    // Zero-copy view over the caller's bytes: no full duplicate of a 100 MB PDF.
    child.stdin?.end(Buffer.from(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength));
  });
}

async function runPdfToText(bytes: Uint8Array, options: PdfParseOptions): Promise<PdfToTextOutcome> {
  const runnerOptions = {
    timeoutMs: DEFAULT_PDFTOTEXT_TIMEOUT_MS,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
  };
  if (options.pdfToTextRunner === undefined) {
    return runDefaultPdfToText(bytes, runnerOptions);
  }
  try {
    const text = await options.pdfToTextRunner(bytes, runnerOptions);
    return { text, failed: false };
  } catch (error) {
    if (isAborted(options.signal)) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    // An injected runner that throws is a crashed tool, not a missing one.
    return { text: null, failed: true, reason };
  }
}

// ---------------------------------------------------------------------------
// Optional bounded local OCR (opt-in: `allowLocalOcr`)
// ---------------------------------------------------------------------------

/** Run one child process with a bounded timeout and `AbortSignal` wiring. */
function runChildProcess(
  command: string,
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal },
): Promise<{ ok: boolean; stdout: string; reason?: string }> {
  const signal = options.signal;
  if (isAborted(signal)) return Promise.resolve({ ok: false, stdout: "", reason: "aborted" });
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let child: ReturnType<typeof spawn> | undefined;

    function finish(value: { ok: boolean; stdout: string; reason?: string }): void {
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
    } catch (error) {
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
    timer = setTimeout(() => {
      child?.kill("SIGKILL");
      finish({ ok: false, stdout: "", reason: "timeout" });
    }, options.timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutBytes + chunk.length > MAX_PDFTOTEXT_STDOUT_BYTES) {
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

/** Page index of a `page-<n>.png` render, for numeric ordering. */
function pageNumber(name: string): number {
  const match = /(\d+)\.png$/.exec(name);
  return match === null ? Number.MAX_SAFE_INTEGER : Number.parseInt(match[1] as string, 10);
}

/**
 * Default local OCR runner: renders at most {@link DEFAULT_OCR_MAX_PAGES}
 * pages with `pdftoppm -png -r 200` in bounded batches of
 * {@link OCR_PAGE_BATCH_SIZE}, reads each with `tesseract -l deu+eng` (falling
 * back to `-l eng` when `deu` traineddata is not installed), and returns
 * `## Page N` Markdown. Each PNG is deleted right after its `tesseract` call,
 * so peak temp disk is bounded; every temporary file lives in a private
 * directory that is removed in `finally`; a missing binary (`ENOENT`) returns
 * `null`.
 *
 * `options.timeoutMs` is a budget for the WHOLE run: rendering plus every page
 * shares one deadline, so a long scan can never exceed it.
 */
export const defaultPdfOcrRunner: PdfOcrRunner = async (bytes, options) => {
  const signal = options.signal;
  if (isAborted(signal)) return null;
  const deadline = Date.now() + (options.timeoutMs ?? DEFAULT_OCR_TIMEOUT_MS);
  const remainingMs = (): number => Math.max(1, deadline - Date.now());
  const childOptions = (): { timeoutMs: number; signal?: AbortSignal } => ({
    timeoutMs: remainingMs(),
    ...(signal !== undefined ? { signal } : {}),
  });
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), "cortex-pdf-ocr-"));
    const input = join(directory, "input.pdf");
    await writeFile(input, bytes);
    const pages: string[] = [];
    // Fall back to English-only if `deu` traineddata is not installed; latch
    // the attempt so a failing `-l eng` is not retried twice on every page.
    let tesseractLanguage = "deu+eng";
    let deuFallbackTried = false;
    for (let start = 1; start <= DEFAULT_OCR_MAX_PAGES; start += OCR_PAGE_BATCH_SIZE) {
      if (Date.now() >= deadline || isAborted(signal)) break;
      const end = Math.min(start + OCR_PAGE_BATCH_SIZE - 1, DEFAULT_OCR_MAX_PAGES);
      const rendered = await runChildProcess(
        "pdftoppm",
        ["-png", "-r", "200", "-f", String(start), "-l", String(end), input, join(directory, "page")],
        childOptions(),
      );
      if (!rendered.ok) {
        // A missing poppler binary is absence, not a partial OCR result.
        if (rendered.reason === "ENOENT") return null;
        break;
      }
      const names = (await readdir(directory))
        .filter((name) => /^page-\d+\.png$/.test(name))
        .filter((name) => {
          const number = pageNumber(name);
          return number >= start && number <= end;
        })
        .sort((left, right) => pageNumber(left) - pageNumber(right));
      if (names.length === 0) break;
      try {
        for (const name of names) {
          if (Date.now() >= deadline || isAborted(signal)) break;
          const pngPath = join(directory, name);
          try {
            let ocr = await runChildProcess(
              "tesseract",
              [pngPath, "stdout", "-l", tesseractLanguage],
              childOptions(),
            );
            if (!ocr.ok) {
              // A missing tesseract binary is absence: fail closed immediately
              // instead of spawning twice per page across the whole scan.
              if (ocr.reason === "ENOENT") return null;
              // Only a real tesseract exit status means the language failed.
              if (!deuFallbackTried && (ocr.reason ?? "").startsWith("exit_")) {
                deuFallbackTried = true;
                tesseractLanguage = "eng";
                const fallback = await runChildProcess(
                  "tesseract",
                  [pngPath, "stdout", "-l", "eng"],
                  childOptions(),
                );
                if (!fallback.ok && fallback.reason === "ENOENT") return null;
                ocr = fallback;
              }
            }
            if (!ocr.ok) continue;
            const pageText = ocr.stdout.trim();
            if (pageText.length > 0) pages.push(`## Page ${pageNumber(name)}\n\n${pageText}`);
          } finally {
            // Delete each PNG immediately: peak temp usage stays <= one batch.
            await rm(pngPath, { force: true }).catch(() => undefined);
          }
        }
      } finally {
        // Mop up any PNGs skipped by an abort/deadline mid-batch.
        await Promise.all(names.map((name) => rm(join(directory as string, name), { force: true }).catch(() => undefined)));
      }
      // Fewer pages than requested means we reached EOF: no extra pdftoppm call.
      if (names.length < end - start + 1) break;
    }
    return pages.length > 0 ? pages.join("\n\n") : null;
  } catch {
    return null;
  } finally {
    if (directory !== undefined) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
};

async function runPdfOcr(
  bytes: Uint8Array,
  options: PdfParseOptions,
): Promise<{ text: string | null; stats: OcrRunStats }> {
  const runner = options.pdfOcrRunner ?? defaultPdfOcrRunner;
  const started = Date.now();
  const stats = createEmptyOcrStats();
  let text: string | null = null;
  try {
    text = await runner(bytes, {
      timeoutMs: DEFAULT_OCR_TIMEOUT_MS,
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (isAborted(options.signal)) throw error;
    text = null;
  }
  stats.elapsedMs = Date.now() - started;
  const trimmed = text?.trim() ?? "";
  if (trimmed.length > 0) {
    const pageCount = trimmed.match(/^##\s+Page\s+\d+/gm)?.length ?? 0;
    const pages = Math.max(1, pageCount);
    stats.pagesRequested = pages;
    stats.pagesCompleted = pages;
  } else {
    stats.pagesRequested = 1;
    stats.pagesFailed = 1;
  }
  return { text, stats };
}

/**
 * Resolve the effective external OCR client for a PDF parse.
 *
 * Lazy by design: callers invoke this only when OCR is actually needed, so a
 * native-text PDF never resolves `CORTEX_OCR_*` and never opens a socket.
 */
function resolveEffectiveOcrClient(
  options: PdfParseOptions,
  warnings: string[],
): OcrClient | undefined {
  if (options.ocrConfig === false) return undefined;
  if (options.ocrClient !== undefined) return options.ocrClient;
  if (options.ocrConfig !== undefined) {
    return createOcrClient({ config: options.ocrConfig });
  }
  try {
    const resolved = resolveOcrConfig(process.env);
    return resolved === undefined ? undefined : createOcrClient({ config: resolved });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const warning = `External OCR configuration invalid: ${message}; continuing without external OCR`;
    if (!warnings.includes(warning)) warnings.push(warning);
    return undefined;
  }
}

interface PdfOcrAcceptedPage {
  page: number;
  source: "endpoint" | "local";
}

/**
 * Derive truthful OCR provenance from the pages whose text was actually
 * accepted. Local tesseract fallback is never attributed to the external
 * endpoint's model/profile; `ocrPageSources` carries per-page attribution.
 */
function buildPdfOcrProvenance(
  pages: readonly PdfOcrAcceptedPage[],
  ocrClient: OcrClient | undefined,
  options: { endpointDpi?: number; localDpi?: number; fallbackReason?: string } = {},
): Record<string, unknown> {
  const sorted = [...pages].sort((left, right) => left.page - right.page);
  const endpointPages = sorted.filter((entry) => entry.source === "endpoint").map((entry) => entry.page);
  const localPages = sorted.filter((entry) => entry.source === "local").map((entry) => entry.page);
  const hasEndpoint = endpointPages.length > 0;
  const hasLocal = localPages.length > 0;
  const ocrSource: "endpoint" | "local" | "mixed" = hasEndpoint && hasLocal
    ? "mixed"
    : hasEndpoint
      ? "endpoint"
      : "local";
  const endpointDpi = options.endpointDpi ?? ocrClient?.config.dpi;
  const localDpi = options.localDpi ?? 200;
  const dpi = !hasEndpoint
    ? localDpi
    : !hasLocal
      ? endpointDpi
      : endpointDpi === localDpi
        ? endpointDpi
        : undefined;
  const endpointModel = hasEndpoint && ocrClient !== undefined ? ocrClient.config.model : undefined;
  const endpointProfile = hasEndpoint && ocrClient !== undefined ? ocrClient.config.profile : undefined;
  const pageSources = sorted.map((entry) => ({
    page: entry.page,
    pageNumber: entry.page,
    source: entry.source,
    engine: entry.source === "endpoint" ? "external-endpoint" : "local-tesseract",
    model: entry.source === "endpoint" ? (endpointModel ?? null) : "tesseract",
    ...(entry.source === "endpoint" && endpointProfile !== undefined
      ? { profile: endpointProfile }
      : {}),
    dpi: entry.source === "endpoint" ? endpointDpi : localDpi,
  }));
  return {
    ocrSource,
    ocrEngine: hasEndpoint && hasLocal ? "mixed" : hasEndpoint ? "external-endpoint" : "local-tesseract",
    ocrPageSources: sorted.map((entry) => ({ page: entry.page, source: entry.source })),
    ocrEndpointPages: endpointPages,
    ocrLocalPages: localPages,
    ...(dpi !== undefined ? { ocrDpi: dpi } : {}),
    ...(hasEndpoint && ocrSource === "endpoint" && ocrClient !== undefined
      ? { ocrModel: ocrClient.config.model, ocrProfile: ocrClient.config.profile }
      : {}),
    ...(hasEndpoint && hasLocal && endpointModel !== undefined
      ? { ocrEndpointModel: endpointModel, ocrEndpointProfile: endpointProfile }
      : {}),
    ...(hasLocal
      ? { ocrLocalEngine: "tesseract", ocrLocalModel: "tesseract" }
      : {}),
    ...(options.fallbackReason !== undefined
      ? { ocrFallbackReason: options.fallbackReason }
      : {}),
    ocrProvenance: {
      version: 1,
      documentSource: ocrSource,
      pages: pageSources.map((entry) => ({
        pageNumber: entry.pageNumber,
        source: entry.source,
        engine: entry.engine,
        model: entry.model,
        ...(entry.source === "endpoint" && endpointProfile !== undefined
          ? { profile: endpointProfile }
          : {}),
        dpi: entry.dpi,
        ...(entry.source === "local" && options.fallbackReason !== undefined
          ? { fallback: { from: "endpoint", reason: options.fallbackReason } }
          : {}),
      })),
      localFallback: {
        used: hasLocal,
        pages: localPages,
        reasons: Object.fromEntries(
          localPages.map((page) => [page, options.fallbackReason ?? "local_only"]),
        ),
      },
    },
  };
}

/** Split `pdftotext -layout` output into raw page texts on form feeds. */
function splitPdfTextPages(text: string): string[] {
  const pages = text.split("\f");
  if (pages.length > 1 && /\f\s*$/u.test(text)) pages.pop();
  return pages;
}

/**
 * Mixed-PDF page-aware OCR rescue: when a document has both readable native
 * text pages and weak pages (blank or garbled), OCR only the weak pages and
 * merge every page back in strict ascending order.
 */
async function attemptMixedPdfOcr(
  bytes: Uint8Array,
  rawPages: string[],
  options: PdfParseOptions,
  warnings: string[],
  baseName: string,
): Promise<{ result: PdfResult | null; attempted: boolean }> {
  const readablePages = new Set<number>();
  const weakPageNumbers: number[] = [];
  for (let index = 0; index < rawPages.length; index += 1) {
    const pageNumber = index + 1;
    const trimmed = (rawPages[index] ?? "").trim();
    const pageQuality = assessPdfTextQuality(trimmed);
    const needsOcr =
      trimmed.length === 0 ||
      pageQuality.garbled ||
      (trimmed.replace(/\s/g, "").length < MIN_TEXT_LENGTH && !hasPlausibleWord(trimmed));
    if (needsOcr) weakPageNumbers.push(pageNumber);
    else readablePages.add(pageNumber);
  }
  if (readablePages.size === 0 || weakPageNumbers.length === 0) {
    return { result: null, attempted: false };
  }

  const ocrClient = resolveEffectiveOcrClient(options, warnings);
  const ocrTextByPage = new Map<number, string>();
  const acceptedPages: PdfOcrAcceptedPage[] = [];
  let provenance: Record<string, unknown>;

  if (ocrClient !== undefined) {
    const result = await runExternalPdfOcr(bytes, ocrClient, {
      pageNumbers: weakPageNumbers,
      dpi: ocrClient.config.dpi,
      maxPages: ocrClient.config.maxPages,
      timeoutMs: DEFAULT_OCR_TIMEOUT_MS,
      signal: options.signal,
      pageRenderer: options.pdfPageRenderer,
      allowLocalFallback: true,
      qualityCheck: assessPdfTextQuality,
    });
    if (isAborted(options.signal)) throw abortError();
    if (result.stats.pagesRequested > 0) options.onOcrStats?.(result.stats);
    warnings.push(...result.warnings);
    for (const outcome of result.pages) {
      if (outcome.source === "failed") continue;
      const text = outcome.markdown.trim();
      if (text.length === 0) continue;
      const quality = assessPdfTextQuality(text);
      if (quality.readable && !quality.garbled) {
        ocrTextByPage.set(outcome.pageNumber, text);
        acceptedPages.push({ page: outcome.pageNumber, source: outcome.source });
      }
    }
    const usedLocal = acceptedPages.some((entry) => entry.source === "local");
    provenance = buildPdfOcrProvenance(acceptedPages, ocrClient, {
      endpointDpi: ocrClient.config.dpi,
      localDpi: 200,
      ...(usedLocal ? { fallbackReason: "endpoint_error" } : {}),
    });
  } else {
    const localResult = await runLocalPdfOcrPages(bytes, {
      pageNumbers: weakPageNumbers,
      dpi: 200,
      maxPages: DEFAULT_OCR_MAX_PAGES,
      timeoutMs: DEFAULT_OCR_TIMEOUT_MS,
      signal: options.signal,
      pageRenderer: options.pdfPageRenderer,
    });
    if (isAborted(options.signal)) throw abortError();
    if (localResult.stats.pagesRequested > 0) options.onOcrStats?.(localResult.stats);
    for (const page of localResult.pages) {
      const text = page.text.trim();
      if (text.length === 0) continue;
      const quality = assessPdfTextQuality(text);
      if (quality.readable && !quality.garbled) {
        ocrTextByPage.set(page.pageNumber, text);
        acceptedPages.push({ page: page.pageNumber, source: "local" });
      }
    }
    provenance = buildPdfOcrProvenance(acceptedPages, undefined, {
      localDpi: 200,
      fallbackReason: "local_only",
    });
    if (localResult.missingBinary) {
      warnings.push("Local OCR unavailable for mixed-PDF rescue (missing pdftoppm or tesseract)");
    } else {
      for (const pageNumber of weakPageNumbers) {
        if (!ocrTextByPage.has(pageNumber)) {
          warnings.push(`Local OCR produced no usable text for page ${pageNumber}`);
        }
      }
    }
  }
  const ocrSource = String(provenance["ocrSource"] ?? "local");

  const rescuedCount = weakPageNumbers.filter((pageNumber) => ocrTextByPage.has(pageNumber)).length;
  if (rescuedCount === 0) return { result: null, attempted: true };

  const sections: string[] = [];
  for (let index = 0; index < rawPages.length; index += 1) {
    const pageNumber = index + 1;
    const content = readablePages.has(pageNumber)
      ? (rawPages[index] ?? "").trim()
      : ocrTextByPage.get(pageNumber);
    if (content !== undefined && content.length > 0) {
      sections.push(`## Page ${pageNumber}\n\n${content}`);
    }
  }
  const mergedBody = sections.join("\n\n");
  if (mergedBody.length === 0) return { result: null, attempted: true };

  const { pages, metadataTitle } = pdfStructureInfo(bytes, true);
  const title = metadataTitle || firstContentLine(mergedBody) || baseName;
  return {
    attempted: true,
    result: {
      title,
      markdown: `# ${title}\n\n${mergedBody}`.trim(),
      warnings,
      metadata: {
        pages: Math.max(pages, rawPages.length),
        scanned: false,
        mixed: true,
        docling: false,
        pdftotext: true,
        ocr: true,
        ocrSource,
        ...provenance,
        ocrPages: rescuedCount,
        nativeTextPages: readablePages.size,
        streams: 0,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// PDF → Markdown
// ---------------------------------------------------------------------------

/**
 * Inflate the content streams and decode them with the `ToUnicode` CMap.
 *
 * Shared by the pure-JS path and by the Docling path, which still needs the
 * `thinText`/`streams` structure probe for small PDFs.
 */
function extractPureJsText(bytes: Uint8Array): { streams: string[]; text: string; warnings: string[] } {
  const { streams, unicodeMap, warnings } = extractContentStreams(bytes);
  let text = "";
  for (const stream of streams) {
    const extracted = extractTextFromContentStream(stream, unicodeMap);
    if (extracted.length > 0) text += `${extracted}\n\n`;
  }
  return { streams, text: text.trim(), warnings };
}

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

/** True when a short text contains at least one plausible prose word. */
function hasPlausibleWord(text: string): boolean {
  return text.split(/\s+/).some((token) => token.length > 0 && isRealProseWord(token));
}

/** Extract a PDF into Markdown: Docling, then poppler, then pure JS, then OCR. */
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

  // 1. Docling-first and Docling-decides: a configured Docling result always
  //    precedes (and wins over) any local extractor, on small PDFs too. Garbled
  //    Docling Markdown is rejected instead of being indexed.
  let docling: { markdown: string; title: string; warnings: string[] } | undefined;
  if (doclingConfigured) {
    docling = await doclingConvert(bytes, filename, options);
    warnings.push(...docling.warnings);
    if (docling.markdown.length > 0 && assessPdfTextQuality(docling.markdown).garbled) {
      warnings.push(DOCLING_GARBLED_HINT);
      docling = { markdown: "", title: docling.title, warnings: [] };
    }
    if (docling.markdown.length > 0 && largePdf) {
      const pages = countPagesFromBytes(bytes);
      return doclingOutcome(docling, metadataTitleFromBytes(bytes), baseName, warnings, {
        pages,
        scanned: false,
        docling: true,
        streams: 0,
      });
    }
    if (docling.markdown.length > 0) {
      // Small PDF: keep the structure metadata exactly as before, but never
      // consult `pdftotext` or override Docling's Markdown with local noise.
      const pure = extractPureJsText(bytes);
      warnings.push(...pure.warnings);
      const { pages, metadataTitle } = pdfStructureInfo(bytes, false);
      const thinText = pure.text.replace(/\s/g, "").length < MIN_TEXT_LENGTH;
      if (thinText) warnings.push(THIN_TEXT_HINT);
      return doclingOutcome(docling, metadataTitle, baseName, warnings, {
        pages,
        scanned: thinText,
        docling: true,
        streams: pure.streams.length,
      });
    }
  }

  // 2. Poppler-first: `pdftotext -layout` is both faster and more faithful than
  //    our content-stream reader, so it runs BEFORE any inflation or latin1
  //    copy. On a >2 MiB PDF this also skips ~180 MB of string allocation.
  let pdftotextOutcome: PdfToTextOutcome | undefined;
  let pdftotextCandidate = "";
  let mixedOcrAttempted = false;
  if (options.allowLocalPdfToText !== false) {
    pdftotextOutcome = await runPdfToText(bytes, options);
    if (isAborted(signal)) throw abortError();
    const rawText = pdftotextOutcome.text ?? "";
    const rawPages = splitPdfTextPages(rawText);
    if (
      rawPages.length >= 2 &&
      options.allowLocalOcr === true &&
      options.allowMixedPageOcr !== false &&
      hasEmbeddedImageObject(bytes)
    ) {
      const mixed = await attemptMixedPdfOcr(bytes, rawPages, options, warnings, baseName);
      if (isAborted(signal)) throw abortError();
      mixedOcrAttempted = mixed.attempted;
      if (mixed.result !== null) return mixed.result;
    }
    const candidate = pdftotextOutcome.text?.trim() ?? "";
    if (candidate.length > 0) {
      const candidateQuality = assessPdfTextQuality(candidate);
      if (candidateQuality.garbled) {
        if (mixedOcrAttempted) {
          // Weak pages could not be rescued, but readable native pages must
          // still survive without a second whole-document OCR pass.
          const nativeOnly = rawPages
            .map((page) => page.trim())
            .filter((page) => page.length > 0 && !assessPdfTextQuality(page).garbled)
            .join("\n\n")
            .trim();
          if (
            nativeOnly.length > 0 &&
            nativeOnly.replace(/\s/g, "").length >= MIN_TEXT_LENGTH
          ) {
            const { pages, metadataTitle } = pdfStructureInfo(bytes, true);
            const title = metadataTitle || firstLineOfText(nativeOnly) || baseName;
            return {
              title,
              markdown: `# ${title}\n\n${nativeOnly}`.trim(),
              warnings,
              metadata: { pages, scanned: false, docling: false, pdftotext: true, streams: 0 },
            };
          }
        }
        // A corrupt text layer is never indexed, not even from poppler.
        warnings.push(PDFTOTEXT_GARBLED_HINT);
      } else if (candidate.replace(/\s/g, "").length >= MIN_TEXT_LENGTH) {
        const { pages, metadataTitle } = pdfStructureInfo(bytes, true);
        const title = metadataTitle || firstLineOfText(candidate) || baseName;
        return {
          title,
          markdown: `# ${title}\n\n${candidate}`.trim(),
          warnings,
          metadata: { pages, scanned: false, docling: false, pdftotext: true, streams: 0 },
        };
      } else {
        // Clean but thin: keep it as a fallback behind the pure-JS extractor.
        pdftotextCandidate = candidate;
      }
    }
  }

  // 3. Pure-JS fallback: inflate content streams and decode ToUnicode CMaps.
  const pure = extractPureJsText(bytes);
  warnings.push(...pure.warnings);
  const { streams, text } = pure;
  const { pages, metadataTitle } = pdfStructureInfo(bytes, largePdf);

  const thinText = text.replace(/\s/g, "").length < MIN_TEXT_LENGTH;
  const quality = assessPdfTextQuality(text);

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

  // 3a. Readable pure-JS text — thin is fine, garbled never is.
  if (text.length > 0 && !quality.garbled) {
    const title = metadataTitle || firstLineOfText(text) || baseName;
    return {
      title,
      markdown: `# ${title}\n\n${text}`.trim(),
      warnings,
      metadata: { pages, scanned: thinText, docling: false, streams: streams.length },
    };
  }

  // 3b. A clean but short `pdftotext` result still beats empty output — but
  //     only when it holds a real word, so glyph noise like `a› a12` fails closed.
  if (pdftotextCandidate.length > 0 && hasPlausibleWord(pdftotextCandidate)) {
    const title = metadataTitle || firstLineOfText(pdftotextCandidate) || baseName;
    return {
      title,
      markdown: `# ${title}\n\n${pdftotextCandidate}`.trim(),
      warnings,
      metadata: { pages, scanned: true, docling: false, pdftotext: true, streams: streams.length },
    };
  }

  // 4. Optional bounded OCR — opt-in only, never a silent CPU sink. An
  //    external OcrClient (explicit or env-configured) is preferred; local
  //    `pdfOcrRunner` / `pdftoppm` + `tesseract` stays the deterministic fallback.
  if (options.allowLocalOcr === true && !mixedOcrAttempted) {
    const ocrClient = resolveEffectiveOcrClient(options, warnings);
    let runLocalFallback = true;
    if (ocrClient !== undefined) {
      const ext = await runExternalPdfOcr(bytes, ocrClient, {
        dpi: ocrClient.config.dpi,
        maxPages: ocrClient.config.maxPages,
        timeoutMs: DEFAULT_OCR_TIMEOUT_MS,
        signal,
        pageRenderer: options.pdfPageRenderer,
        // When a caller injects `pdfOcrRunner`, let the whole-document fallback
        // below invoke it instead of spawning per-page tesseract here.
        allowLocalFallback: options.pdfOcrRunner === undefined,
        qualityCheck: assessPdfTextQuality,
      });
      if (isAborted(signal)) throw abortError();
      if (ext.stats.pagesRequested > 0) options.onOcrStats?.(ext.stats);
      warnings.push(...ext.warnings);
      const extText = ext.markdown.trim();
      const acceptedPages: PdfOcrAcceptedPage[] = [];
      for (const outcome of ext.pages) {
        if (outcome.source !== "endpoint" && outcome.source !== "local") continue;
        const text = outcome.markdown.trim();
        if (text.length === 0) continue;
        const quality = assessPdfTextQuality(text);
        if (quality.readable && !quality.garbled) {
          acceptedPages.push({ page: outcome.pageNumber, source: outcome.source });
        }
      }
      const usedLocal = acceptedPages.some((entry) => entry.source === "local");
      const extProvenance = buildPdfOcrProvenance(acceptedPages, ocrClient, {
        endpointDpi: ocrClient.config.dpi,
        localDpi: 200,
        ...(usedLocal ? { fallbackReason: "endpoint_error" } : {}),
      });
      if (extText.length > 0 && acceptedPages.length > 0) {
        const extQuality = assessPdfTextQuality(extText);
        if (!extQuality.garbled && extText.replace(/\s/g, "").length >= MIN_TEXT_LENGTH) {
          const title = metadataTitle || firstContentLine(extText) || baseName;
          return {
            title,
            markdown: `# ${title}\n\n${extText}`.trim(),
            warnings,
            metadata: {
              pages: Math.max(pages, ext.pages.length),
              scanned: true,
              docling: false,
              ocr: true,
              ...extProvenance,
              ocrPages: acceptedPages.length,
              nativeTextPages: 0,
              streams: streams.length,
            },
          };
        }
        if (extQuality.garbled) warnings.push(GARBLED_HINT);
      }
      // Avoid running `pdftoppm` + `tesseract` a second time when the external
      // orchestrator already tried local fallback on every rendered page.
      const localAlreadyAttempted = ext.pages.some((page) => page.source === "local");
      runLocalFallback =
        acceptedPages.length === 0 &&
        !localAlreadyAttempted &&
        (options.pdfOcrRunner !== undefined || ext.pages.length === 0);
    }
    if (runLocalFallback) {
      const localOcr = await runPdfOcr(bytes, options);
      if (isAborted(signal)) throw abortError();
      if (localOcr.stats.pagesRequested > 0) options.onOcrStats?.(localOcr.stats);
      const ocrText = localOcr.text?.trim() ?? "";
      if (ocrText.length > 0) {
        const ocrQuality = assessPdfTextQuality(ocrText);
        if (ocrQuality.garbled) {
          warnings.push(GARBLED_HINT);
        } else if (ocrText.replace(/\s/g, "").length >= MIN_TEXT_LENGTH) {
          const body = /^##\s+Page\s+\d+/m.test(ocrText) ? ocrText : `## Page 1\n\n${ocrText}`;
          const ocrPages = body.match(/^##\s+Page\s+\d+/gm)?.length ?? 0;
          const title = metadataTitle || firstContentLine(ocrText) || baseName;
          const localPageNumbers: number[] = [];
          for (const match of body.matchAll(/^##\s+Page\s+(\d+)/gm)) {
            const pageNumber = Number(match[1]);
            if (Number.isFinite(pageNumber) && pageNumber > 0) localPageNumbers.push(pageNumber);
          }
          const acceptedLocalPages = (localPageNumbers.length > 0 ? [...new Set(localPageNumbers)] : [1])
            .map((pageNumber) => ({ page: pageNumber, source: "local" as const }));
          const localProvenance = buildPdfOcrProvenance(acceptedLocalPages, undefined, {
            localDpi: 200,
            fallbackReason: ocrClient !== undefined ? "endpoint_error" : "local_only",
          });
          return {
            title,
            markdown: `# ${title}\n\n${body}`.trim(),
            warnings,
            metadata: {
              pages,
              scanned: true,
              docling: false,
              ocr: true,
              ...localProvenance,
              ocrPages,
              nativeTextPages: 0,
              streams: streams.length,
            },
          };
        }
      }
    }
  }

  // 5. Fail closed: never index gibberish, never a `_No extractable text._`
  //    placeholder. The ingest layer rejects empty Markdown itself.
  if (quality.garbled && !warnings.includes(GARBLED_HINT)) warnings.push(GARBLED_HINT);
  if (thinText && !doclingConfigured && !warnings.includes(SCANNED_HINT)) warnings.push(SCANNED_HINT);

  return {
    title: metadataTitle || baseName,
    markdown: "",
    warnings,
    metadata: {
      pages,
      scanned: thinText,
      garbled: quality.garbled,
      docling: false,
      noExtractableText: true,
      errorCode: pdftotextOutcome?.failed === true ? "pdf.pdftotext_failed" : "pdf.no_extractable_text",
      ...(quality.reasons.length > 0 ? { qualityReasons: quality.reasons } : {}),
      streams: streams.length,
    },
  };
}

function firstLineOfText(text: string): string {
  return (text.split("\n").find((line) => line.trim().length > 0) ?? "").trim().slice(0, 120);
}

/**
 * First prose line: skips empty lines and `## Page N` heading markers, and
 * strips Markdown heading hashes so `### Rechnung 2026-0042` becomes the title.
 */
function firstContentLine(text: string): string {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    if (/^##\s+Page\s+\d+\b/i.test(trimmed)) continue;
    return trimmed.replace(/^#{1,6}\s+/, "").slice(0, 120);
  }
  return "";
}

function firstLineTitle(markdown: string): string {
  const heading = /^#\s+(.+)$/m.exec(markdown);
  if (heading !== null) return (heading[1] as string).trim();
  return (markdown.split("\n").find((line) => line.trim().length > 0) ?? "").trim().slice(0, 120);
}
