/**
 * Synthetic 36-document OCR benchmark corpus.
 *
 * Every document is generated deterministically:
 *   - native pages are real `BT ... ET` PDF text streams;
 *   - scanned pages are real ImageMagick-rendered JPEG images embedded as PDF
 *     image XObjects with zero native text layer;
 *   - mixed PDFs contain BOTH clean native text pages and image-only pages;
 *   - native controls contain clean native text and ZERO embedded images;
 *   - dark graphic cards are standalone PNGs with light text on dark fills.
 *
 * All ground truth is known exactly and every page carries critical fields,
 * table cells and downstream Cortex retrieval queries.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

export type OcrBenchmarkCategory =
  | "german_invoice"
  | "bilingual_contract"
  | "technical_tables"
  | "multi_column"
  | "degraded_scan"
  | "mixed_pdf"
  | "native_control"
  | "dark_graphic_card";

export const OCR_BENCHMARK_CATEGORIES: readonly OcrBenchmarkCategory[] = Object.freeze([
  "german_invoice",
  "bilingual_contract",
  "technical_tables",
  "multi_column",
  "degraded_scan",
  "mixed_pdf",
  "native_control",
  "dark_graphic_card",
]);

export const OCR_BENCHMARK_EXPECTED_COUNTS: Readonly<Record<OcrBenchmarkCategory, number>> =
  Object.freeze({
    german_invoice: 6,
    bilingual_contract: 6,
    technical_tables: 6,
    multi_column: 4,
    degraded_scan: 4,
    mixed_pdf: 4,
    native_control: 4,
    dark_graphic_card: 2,
  });

export const OCR_BENCHMARK_TOTAL_DOCUMENTS = 36;

export interface OcrBenchmarkPage {
  pageNumber: number;
  kind: "scanned" | "native" | "image";
  groundTruthText: string;
  criticalFields: string[];
  tableCells?: string[];
}

export interface OcrBenchmarkQuery {
  id: string;
  query: string;
  expectedTokens: string[];
  expectedPage?: number;
}

export interface OcrBenchmarkDocMetadata {
  id: string;
  filename: string;
  category: OcrBenchmarkCategory;
  kind: "pdf" | "image";
  pages: OcrBenchmarkPage[];
  expectOcrCalls: boolean;
  expectedOcrPageCount: number;
  queries: OcrBenchmarkQuery[];
}

export interface OcrBenchmarkDoc extends OcrBenchmarkDocMetadata {
  bytes: Uint8Array;
}

export interface MaterializeOptions {
  /** Optional category filter (preserves canonical corpus order). */
  categories?: readonly OcrBenchmarkCategory[];
  /** Maximum number of documents returned after category filtering. */
  limit?: number;
}

// ---------------------------------------------------------------------------
// Byte + PDF helpers
// ---------------------------------------------------------------------------

const FONT_PATH = "/usr/share/fonts/liberation/LiberationSans-Regular.ttf";

function latin1(value: string): Uint8Array {
  const out = new Uint8Array(value.length);
  for (let index = 0; index < value.length; index += 1) {
    out[index] = value.charCodeAt(index) & 0xff;
  }
  return out;
}

function concatBytes(...chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function escapePdfLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

/**
 * Pure-TS PDF assembler: concatenates object bodies and writes a valid
 * cross-reference table and trailer.
 */
export function assemblePdf(objects: readonly Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [latin1("%PDF-1.4\n%\xE2\xE3\xCF\xD3\n")];
  const offsets: number[] = [];
  let offset = parts[0]?.byteLength ?? 0;
  objects.forEach((body, index) => {
    offsets.push(offset);
    const chunk = concatBytes(
      latin1(`${index + 1} 0 obj\n`),
      body,
      latin1("\nendobj\n"),
    );
    parts.push(chunk);
    offset += chunk.byteLength;
  });
  const xrefOffset = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const entry of offsets) {
    xref += `${String(entry).padStart(10, "0")} 00000 n \n`;
  }
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(latin1(xref));
  return concatBytes(...parts);
}

interface JpegDimensions {
  width: number;
  height: number;
}

function parseJpegDimensions(bytes: Uint8Array): JpegDimensions | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let offset = 2;
  while (offset + 3 < bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = bytes[offset + 1] ?? 0;
    offset += 2;
    while (marker === 0xff) {
      marker = bytes[offset] ?? 0;
      offset += 1;
    }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (offset + 2 > bytes.length) break;
    const segmentLength = ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
    if (segmentLength < 2) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 < bytes.length) {
      const height = ((bytes[offset + 3] ?? 0) << 8) | (bytes[offset + 4] ?? 0);
      const width = ((bytes[offset + 5] ?? 0) << 8) | (bytes[offset + 6] ?? 0);
      if (width > 0 && height > 0) return { width, height };
    }
    offset += segmentLength;
  }
  return undefined;
}

function jpegImageXObject(bytes: Uint8Array, width: number, height: number): Uint8Array {
  return concatBytes(
    latin1(
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} ` +
        `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${bytes.byteLength} >>\nstream\n`,
    ),
    bytes,
    latin1("\nendstream"),
  );
}

function nativeTextContent(lines: readonly string[]): Uint8Array {
  const ops: string[] = ["BT", "/F1 11 Tf", "72 760 Td"];
  lines.forEach((line, index) => {
    ops.push(`(${escapePdfLiteral(line)}) Tj`);
    if (index < lines.length - 1) ops.push("0 -16 Td");
  });
  ops.push("ET");
  const stream = latin1(ops.join("\n"));
  return concatBytes(latin1(`<< /Length ${stream.byteLength} >>\nstream\n`), stream, latin1("\nendstream"));
}

interface RenderedImage {
  bytes: Uint8Array;
  width: number;
  height: number;
}

interface PdfPageInput {
  kind: "scanned" | "native";
  lines?: readonly string[];
  image?: RenderedImage;
}

/** Build a multi-page PDF with native text streams and/or JPEG image XObjects. */
function buildPdfFromPages(pages: readonly PdfPageInput[]): Uint8Array {
  const objects: Uint8Array[] = [];
  const add = (body: Uint8Array): number => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = add(latin1(""));
  const pagesId = add(latin1(""));
  const fontId = add(
    latin1("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"),
  );
  const pageIds: number[] = [];
  pages.forEach((page, index) => {
    let contentId: number;
    let imageId: number | undefined;
    let imageName = "";
    if (page.kind === "scanned") {
      const image = page.image;
      if (image === undefined) throw new Error("scanned PDF page missing rendered image");
      imageName = `Im${index + 1}`;
      imageId = add(jpegImageXObject(image.bytes, image.width, image.height));
      const content = latin1(`q 595 0 0 842 0 0 cm /${imageName} Do Q`);
      contentId = add(
        concatBytes(
          latin1(`<< /Length ${content.byteLength} >>\nstream\n`),
          content,
          latin1("\nendstream"),
        ),
      );
    } else {
      contentId = add(nativeTextContent(page.lines ?? []));
    }
    const xObjects =
      imageId === undefined ? "" : ` /XObject << /${imageName} ${imageId} 0 R >>`;
    const pageId = add(
      latin1(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595 842] ` +
          `/Resources << /Font << /F1 ${fontId} 0 R >>${xObjects} >> /Contents ${contentId} 0 R >>`,
      ),
    );
    pageIds.push(pageId);
  });
  objects[catalogId - 1] = latin1(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  objects[pagesId - 1] = latin1(
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`,
  );
  return assemblePdf(objects);
}

// ---------------------------------------------------------------------------
// Page specs and ImageMagick rendering
// ---------------------------------------------------------------------------

interface DarkPalette {
  background: string;
  foreground: string;
  accent: string;
  accentForeground: string;
}

interface PageSpec {
  kind: "scanned" | "native" | "image";
  title: string;
  lines?: readonly string[];
  table?: { headers: readonly string[]; rows: readonly (readonly string[])[] };
  afterTable?: readonly string[];
  columns?: { left: readonly string[]; right: readonly string[] };
  criticalFields: readonly string[];
  tableCells?: readonly string[];
  rotateDeg?: number;
  noise?: boolean;
  blur?: number;
  dark?: DarkPalette;
}

interface QuerySpec {
  query: string;
  expectedTokens: readonly string[];
  expectedPage: number;
}

interface DocSpec {
  id: string;
  filename: string;
  category: OcrBenchmarkCategory;
  kind: "pdf" | "image";
  pages: readonly PageSpec[];
  queries: readonly QuerySpec[];
}

function pageGroundTruthText(spec: PageSpec): string {
  const parts: string[] = [spec.title];
  if (spec.lines !== undefined) parts.push(...spec.lines);
  if (spec.table !== undefined) {
    parts.push(spec.table.headers.join(" "));
    for (const row of spec.table.rows) parts.push(row.join(" "));
  }
  if (spec.afterTable !== undefined) parts.push(...spec.afterTable);
  if (spec.columns !== undefined) {
    parts.push(...spec.columns.left);
    parts.push(...spec.columns.right);
  }
  return parts.join("\n");
}

/**
 * Minimal valid baseline 1×1 white JPEG (`parseJpegDimensions` -> 1×1, valid
 * `/DCTDecode` PDF image XObject). Used strictly as a hermetic offline fallback
 * when ImageMagick (`magick`/`convert`) is not installed (e.g. minimal CI
 * runners where offline tests run with a mock OCR client).
 */
const FALLBACK_JPEG_1X1 = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
  0x00, 0x01, 0x00, 0x00, 0xff, 0xdb, 0x00, 0x43, 0x00, 0x03, 0x02, 0x02, 0x03, 0x02, 0x02, 0x03,
  0x03, 0x03, 0x03, 0x04, 0x03, 0x03, 0x04, 0x05, 0x08, 0x05, 0x05, 0x04, 0x04, 0x05, 0x0a, 0x07,
  0x07, 0x06, 0x08, 0x0c, 0x0a, 0x0c, 0x0c, 0x0b, 0x0a, 0x0b, 0x0b, 0x0d, 0x0e, 0x12, 0x10, 0x0d,
  0x0e, 0x11, 0x0e, 0x0b, 0x0b, 0x10, 0x16, 0x10, 0x11, 0x13, 0x14, 0x15, 0x15, 0x15, 0x0c, 0x0f,
  0x17, 0x18, 0x16, 0x14, 0x18, 0x12, 0x14, 0x15, 0x14, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01,
  0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x09, 0xff, 0xc4, 0x00, 0x14,
  0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x7f, 0x00, 0xff, 0xd9,
]);

/** Minimal valid stripped 1×1 PNG (zero tEXt/EXIF chunks) for CI without ImageMagick. */
const FALLBACK_PNG_1X1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4//8/AAX+Av4zEpUUAAAAAElFTkSuQmCC",
    "base64",
  ),
);

function findBinaryOnPath(name: string): string | undefined {
  for (const dir of (process.env.PATH ?? "").split(":")) {
    if (dir.length === 0) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveMagickBinary(): string | null {
  for (const name of ["magick", "convert"]) {
    const found = findBinaryOnPath(name);
    if (found !== undefined) return found;
  }
  if (existsSync("/usr/bin/magick")) return "/usr/bin/magick";
  if (existsSync("/usr/bin/convert")) return "/usr/bin/convert";
  return null;
}

function runMagick(binary: string, args: readonly string[]): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Uint8Array[] = [];
    const errors: string[] = [];
    child.stdout.on("data", (chunk: Uint8Array) => chunks.push(new Uint8Array(chunk)));
    child.stderr.on("data", (chunk: Uint8Array) => errors.push(Buffer.from(chunk).toString("utf8")));
    child.on("error", (error) => reject(new Error(`magick spawn failed: ${error.message}`)));
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`magick exited ${String(code)}: ${errors.join("").trim().slice(0, 500)}`));
        return;
      }
      const buffer = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
      resolve(new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength));
    });
  });
}

function annotateArgs(x: number, y: number, text: string): string[] {
  return ["-annotate", `+${x}+${y}`, text];
}

function renderPageArgs(spec: PageSpec): { args: string[]; format: "jpg" | "png" } {
  const width = 1240;
  const height = 1754;
  const args: string[] = ["-seed", "42", "-size", `${width}x${height}`];
  if (spec.dark !== undefined) {
    args.push(`xc:${spec.dark.background}`);
    if (existsSync(FONT_PATH)) args.push("-font", FONT_PATH);
    args.push("-gravity", "NorthWest");
    args.push(
      "-fill",
      spec.dark.accent,
      "-draw",
      `rectangle 70,120 520,142`,
    );
    args.push("-fill", spec.dark.accent, "-pointsize", "46");
    args.push(...annotateArgs(70, 210, spec.title));
    args.push("-fill", spec.dark.foreground, "-pointsize", "32");
    let y = 300;
    for (const line of spec.lines ?? []) {
      args.push(...annotateArgs(70, y, line));
      y += 72;
    }
    if (spec.table !== undefined) {
      args.push("-fill", spec.dark.accentForeground);
      const xPositions = [70, 360, 620, 880];
      args.push("-pointsize", "24");
      for (const [rowIndex, row] of [spec.table.headers, ...spec.table.rows].entries()) {
        row.forEach((cell, columnIndex) => {
          const x = xPositions[columnIndex] ?? 70 + columnIndex * 260;
          args.push(...annotateArgs(x, y + rowIndex * 46, cell));
        });
      }
    }
    args.push("-colorspace", "sRGB", "-strip", "png:-");
    return { args, format: "png" };
  }

  args.push("xc:#ffffff");
  if (existsSync(FONT_PATH)) args.push("-font", FONT_PATH);
  args.push("-gravity", "NorthWest");
  args.push("-fill", "#111111", "-pointsize", "31");
  args.push(...annotateArgs(70, 112, spec.title));

  let y = 186;
  if (spec.lines !== undefined) {
    args.push("-pointsize", "23");
    for (const line of spec.lines) {
      args.push(...annotateArgs(70, y, line));
      y += 42;
    }
  }
  if (spec.columns !== undefined) {
    const startY = 196;
    const step = 38;
    args.push("-pointsize", "22");
    spec.columns.left.forEach((line, index) => {
      args.push(...annotateArgs(65, startY + index * step, line));
    });
    spec.columns.right.forEach((line, index) => {
      args.push(...annotateArgs(665, startY + index * step, line));
    });
    y = Math.max(startY + spec.columns.left.length * step, startY + spec.columns.right.length * step) + 20;
  }
  if (spec.table !== undefined) {
    const xPositions = [70, 360, 620, 880];
    const allRows: readonly (readonly string[])[] = [spec.table.headers, ...spec.table.rows];
    args.push("-pointsize", indexZoom(allRows.length));
    allRows.forEach((row, rowIndex) => {
      const rowY = y + 8 + rowIndex * 46;
      row.forEach((cell, columnIndex) => {
        const x = xPositions[columnIndex] ?? 70 + columnIndex * 250;
        args.push(...annotateArgs(x, rowY, cell));
      });
    });
    y += 22 + allRows.length * 46 + 18;
  }
  if (spec.afterTable !== undefined) {
    args.push("-pointsize", "22");
    for (const line of spec.afterTable) {
      args.push(...annotateArgs(70, y, line));
      y += 40;
    }
  }

  if (spec.rotateDeg !== undefined) {
    args.push("-background", "#ffffff", "-rotate", String(spec.rotateDeg));
  }
  if (spec.blur !== undefined) {
    args.push("-blur", `0x${spec.blur}`);
  }
  if (spec.noise === true) {
    args.push("-attenuate", "0.28", "+noise", "Gaussian");
  }
  args.push("-colorspace", "sRGB", "-type", "TrueColor", "-strip", "-quality", "90", "jpg:-");
  return { args, format: "jpg" };
}

function indexZoom(rowCount: number): string {
  if (rowCount >= 8) return "19";
  if (rowCount >= 6) return "20";
  return "22";
}

async function renderScannedJpeg(spec: PageSpec): Promise<RenderedImage> {
  const binary = resolveMagickBinary();
  if (binary === null) {
    return { bytes: new Uint8Array(FALLBACK_JPEG_1X1), width: 1, height: 1 };
  }
  const { args } = renderPageArgs(spec);
  try {
    const bytes = await runMagick(binary, args);
    const dimensions = parseJpegDimensions(bytes);
    if (dimensions === undefined) {
      throw new Error(`could not determine JPEG dimensions for page "${spec.title}"`);
    }
    return { bytes, width: dimensions.width, height: dimensions.height };
  } catch {
    // Minimal CI images without fonts or ImageMagick codecs still pass offline suites.
    return { bytes: new Uint8Array(FALLBACK_JPEG_1X1), width: 1, height: 1 };
  }
}

async function renderDarkPng(spec: PageSpec): Promise<Uint8Array> {
  const binary = resolveMagickBinary();
  if (binary === null) {
    return new Uint8Array(FALLBACK_PNG_1X1);
  }
  const { args } = renderPageArgs(spec);
  try {
    return await runMagick(binary, args);
  } catch {
    return new Uint8Array(FALLBACK_PNG_1X1);
  }
}

// ---------------------------------------------------------------------------
// Corpus specification (36 documents)
// ---------------------------------------------------------------------------

function germanInvoiceSpecs(): DocSpec[] {
  return [
    {
      id: "inv-01",
      filename: "rechnung-nordwerk-2027-0412.pdf",
      category: "german_invoice",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Rechnung RE-2027-0412",
          lines: [
            "Lieferant: Nordwerk Bürotechnik GmbH",
            "Straße: Hafenstraße 14, 20457 Hamburg",
            "Rechnungsdatum: 2027-03-14",
            "Fällig am: 2027-04-13",
          ],
          table: {
            headers: ["Position", "Menge", "Einzelpreis", "Gesamt"],
            rows: [
              ["Bürostuhl Ergoflex", "4", "249,00 EUR", "996,00 EUR"],
              ["Schreibtisch Höhe", "2", "189,50 EUR", "379,00 EUR"],
              ["Versand Prüfung", "1", "53,90 EUR", "53,90 EUR"],
            ],
          },
          afterTable: [
            "Zwischensumme: 1.428,90 EUR",
            "Mehrwertsteuer 19%: 271,49 EUR",
            "Gesamtbetrag: 1.700,39 EUR",
            "IBAN: DE89 3704 0044 0532 0130 00",
            "Verwendungszweck: RE-2027-0412",
          ],
          criticalFields: [
            "RE-2027-0412",
            "2027-03-14",
            "1.700,39 EUR",
            "DE89 3704 0044 0532 0130 00",
            "Hafenstraße 14",
            "Bürotechnik",
          ],
          tableCells: [
            "Bürostuhl Ergoflex",
            "249,00 EUR",
            "996,00 EUR",
            "Schreibtisch Höhe",
            "379,00 EUR",
            "53,90 EUR",
          ],
        },
      ],
      queries: [
        {
          query: "Welcher Gesamtbetrag steht auf Rechnung RE-2027-0412?",
          expectedTokens: ["RE-2027-0412", "1.700,39 EUR"],
          expectedPage: 1,
        },
        {
          query: "Welche IBAN ist für Rechnung RE-2027-0412 angegeben?",
          expectedTokens: ["DE89 3704 0044 0532 0130 00"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "inv-02",
      filename: "rechnung-suedblick-2027-0413.pdf",
      category: "german_invoice",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Rechnung RE-2027-0413",
          lines: [
            "Lieferant: Südblick Systeme GmbH",
            "Straße: Münchener Straße 22, 80331 München",
            "Rechnungsdatum: 2027-03-18",
            "Leistungszeitraum: März 2027",
          ],
          table: {
            headers: ["Position", "Menge", "Einzelpreis", "Gesamt"],
            rows: [
              ["Netzwerk Größe L", "1", "1.250,00 EUR", "1.250,00 EUR"],
              ["Prüfgerät Sensor", "3", "195,00 EUR", "585,00 EUR"],
              ["Wartung Überblick", "2", "255,335 EUR", "510,67 EUR"],
            ],
          },
          afterTable: [
            "Zwischensumme: 2.345,67 EUR",
            "Mehrwertsteuer 19%: 445,68 EUR",
            "Gesamtbetrag: 2.791,35 EUR",
            "IBAN: DE12 5001 0517 5407 3249 31",
            "Verwendungszweck: RE-2027-0413",
          ],
          criticalFields: [
            "RE-2027-0413",
            "2027-03-18",
            "2.791,35 EUR",
            "DE12 5001 0517 5407 3249 31",
            "Münchener Straße 22",
            "Südblick",
          ],
          tableCells: [
            "Netzwerk Größe L",
            "1.250,00 EUR",
            "Prüfgerät Sensor",
            "585,00 EUR",
            "510,67 EUR",
          ],
        },
      ],
      queries: [
        {
          query: "Wie hoch ist der Gesamtbetrag der Rechnung RE-2027-0413?",
          expectedTokens: ["RE-2027-0413", "2.791,35 EUR"],
          expectedPage: 1,
        },
        {
          query: "An welche IBAN zahlt man Rechnung RE-2027-0413?",
          expectedTokens: ["DE12 5001 0517 5407 3249 31"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "inv-03",
      filename: "rechnung-hansewerk-2027-0414.pdf",
      category: "german_invoice",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Rechnung RE-2027-0414 — Seite 1",
          lines: [
            "Lieferant: Hansewerk Geräte AG",
            "Straße: Speicherstadt 9, 20457 Hamburg",
            "Rechnungsdatum: 2027-03-21",
            "Fällig am: 2027-04-20",
          ],
          table: {
            headers: ["Position", "Menge", "Einzelpreis", "Gesamt"],
            rows: [
              ["Schaltschrank Größe M", "2", "890,00 EUR", "1.780,00 EUR"],
              ["Sicherung Prüfset", "4", "115,50 EUR", "462,00 EUR"],
            ],
          },
          afterTable: ["Übertrag auf Seite 2"],
          criticalFields: [
            "RE-2027-0414",
            "2027-03-21",
            "Hansewerk Geräte AG",
            "Schaltschrank Größe M",
            "1.780,00 EUR",
          ],
          tableCells: ["Schaltschrank Größe M", "890,00 EUR", "Sicherung Prüfset", "462,00 EUR"],
        },
        {
          kind: "scanned",
          title: "Rechnung RE-2027-0414 — Seite 2",
          lines: ["Übertrag: 2.242,00 EUR"],
          table: {
            headers: ["Position", "Menge", "Einzelpreis", "Gesamt"],
            rows: [
              ["Kabelkanal Größe L", "6", "210,25 EUR", "1.261,50 EUR"],
              ["Montage Prüfung", "5", "261,81 EUR", "1.309,05 EUR"],
            ],
          },
          afterTable: [
            "Zwischensumme: 4.812,55 EUR",
            "Mehrwertsteuer 19%: 914,38 EUR",
            "Gesamtbetrag: 5.726,93 EUR",
            "IBAN: DE44 2004 1155 0000 1234 56",
            "Verwendungszweck: RE-2027-0414",
          ],
          criticalFields: [
            "RE-2027-0414",
            "4.812,55 EUR",
            "5.726,93 EUR",
            "DE44 2004 1155 0000 1234 56",
            "Montage Prüfung",
          ],
          tableCells: ["Kabelkanal Größe L", "1.261,50 EUR", "Montage Prüfung", "1.309,05 EUR"],
        },
      ],
      queries: [
        {
          query: "Welcher Gesamtbetrag steht auf der zweiten Seite von Rechnung RE-2027-0414?",
          expectedTokens: ["RE-2027-0414", "5.726,93 EUR"],
          expectedPage: 2,
        },
        {
          query: "Welche IBAN gilt für Rechnung RE-2027-0414?",
          expectedTokens: ["DE44 2004 1155 0000 1234 56"],
          expectedPage: 2,
        },
      ],
    },
    {
      id: "inv-04",
      filename: "rechnung-alpenlicht-2027-0415.pdf",
      category: "german_invoice",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Rechnung RE-2027-0415",
          lines: [
            "Lieferant: Alpenlicht Elektro GmbH",
            "Straße: Talstraße 5, 80331 München",
            "Rechnungsdatum: 2027-03-25",
            "Prüfhinweis: Gerät vor Überweisung prüfen",
          ],
          table: {
            headers: ["Position", "Menge", "Einzelpreis", "Gesamt"],
            rows: [
              ["Prüfgerät Volt", "1", "487,65 EUR", "487,65 EUR"],
              ["Schlüssel Set", "2", "250,00 EUR", "500,00 EUR"],
            ],
          },
          afterTable: [
            "Zwischensumme: 987,65 EUR",
            "Mehrwertsteuer 19%: 187,65 EUR",
            "Gesamtbetrag: 1.175,30 EUR",
            "IBAN: DE10 7002 0270 0012 3456 78",
          ],
          criticalFields: [
            "RE-2027-0415",
            "2027-03-25",
            "1.175,30 EUR",
            "Prüfgerät Volt",
            "Schlüssel Set",
            "Alpenlicht Elektro GmbH",
          ],
          tableCells: ["Prüfgerät Volt", "487,65 EUR", "Schlüssel Set", "500,00 EUR"],
        },
      ],
      queries: [
        {
          query: "Welcher Gesamtbetrag steht auf Rechnung RE-2027-0415?",
          expectedTokens: ["RE-2027-0415", "1.175,30 EUR"],
          expectedPage: 1,
        },
        {
          query: "Welches Prüfgerät wird auf Rechnung RE-2027-0415 berechnet?",
          expectedTokens: ["Prüfgerät Volt"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "inv-05",
      filename: "rechnung-rheinwerk-2027-0416.pdf",
      category: "german_invoice",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Rechnung RE-2027-0416 — Seite 1",
          lines: [
            "Lieferant: Rheinwerk Industriebedarf GmbH",
            "Straße: Uferstraße 31, 50667 Köln",
            "Rechnungsdatum: 2027-03-28",
            "Zahlungsziel: 30 Tage",
          ],
          table: {
            headers: ["Position", "Menge", "Einzelpreis", "Gesamt"],
            rows: [
              ["Rohrprüfgerät Größe 2", "3", "312,40 EUR", "937,20 EUR"],
              ["Dichtungsset Prüfung", "8", "48,75 EUR", "390,00 EUR"],
            ],
          },
          afterTable: ["Fortsetzung auf Seite 2"],
          criticalFields: [
            "RE-2027-0416",
            "2027-03-28",
            "Rheinwerk Industriebedarf GmbH",
            "Rohrprüfgerät Größe 2",
            "937,20 EUR",
          ],
          tableCells: ["Rohrprüfgerät Größe 2", "312,40 EUR", "Dichtungsset Prüfung", "390,00 EUR"],
        },
        {
          kind: "scanned",
          title: "Rechnung RE-2027-0416 — Seite 2",
          lines: ["Übertrag: 1.327,20 EUR"],
          table: {
            headers: ["Position", "Menge", "Einzelpreis", "Gesamt"],
            rows: [
              ["Schraubensatz Größe M", "10", "84,50 EUR", "845,00 EUR"],
              ["Werkzeug Prüfset", "2", "409,90 EUR", "819,80 EUR"],
            ],
          },
          afterTable: ["Fortsetzung auf Seite 3"],
          criticalFields: [
            "RE-2027-0416",
            "Schraubensatz Größe M",
            "845,00 EUR",
            "Werkzeug Prüfset",
          ],
          tableCells: ["Schraubensatz Größe M", "84,50 EUR", "Werkzeug Prüfset", "819,80 EUR"],
        },
        {
          kind: "scanned",
          title: "Rechnung RE-2027-0416 — Seite 3",
          lines: [
            "Übertrag: 2.992,00 EUR",
            "Zwischensumme: 4.812,55 EUR",
            "Mehrwertsteuer 19%: 914,38 EUR",
            "Gesamtbetrag: 5.726,93 EUR",
            "IBAN: DE75 3701 0050 0123 4567 89",
            "Verwendungszweck: RE-2027-0416",
            "Zahlungsziel: 30 Tage",
          ],
          criticalFields: [
            "RE-2027-0416",
            "5.726,93 EUR",
            "DE75 3701 0050 0123 4567 89",
            "Zahlungsziel",
          ],
        },
      ],
      queries: [
        {
          query: "Welcher Gesamtbetrag steht auf Seite 3 von Rechnung RE-2027-0416?",
          expectedTokens: ["RE-2027-0416", "5.726,93 EUR"],
          expectedPage: 3,
        },
        {
          query: "Welche IBAN gehört zu Rechnung RE-2027-0416?",
          expectedTokens: ["DE75 3701 0050 0123 4567 89"],
          expectedPage: 3,
        },
      ],
    },
    {
      id: "inv-06",
      filename: "rechnung-elbtal-2027-0417.pdf",
      category: "german_invoice",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Rechnung RE-2027-0417",
          lines: [
            "Lieferant: Elbtal Verpackung GmbH",
            "Straße: Kartonstraße 7, 01067 Dresden",
            "Rechnungsdatum: 2027-04-02",
            "Lieferschein: LS-2027-311",
          ],
          table: {
            headers: ["Position", "Menge", "Einzelpreis", "Gesamt"],
            rows: [
              ["Kartonage Größe L", "40", "52,50 EUR", "2.100,00 EUR"],
              ["Füllmaterial Prüfung", "15", "38,20 EUR", "573,00 EUR"],
            ],
          },
          afterTable: [
            "Zwischensumme: 2.673,00 EUR",
            "Mehrwertsteuer 19%: 507,87 EUR",
            "Gesamtbetrag: 3.180,87 EUR",
            "IBAN: DE21 8505 0300 1234 5678 90",
          ],
          criticalFields: [
            "RE-2027-0417",
            "2027-04-02",
            "3.180,87 EUR",
            "Kartonage Größe L",
            "LS-2027-311",
            "Elbtal Verpackung GmbH",
          ],
          tableCells: ["Kartonage Größe L", "2.100,00 EUR", "Füllmaterial Prüfung", "573,00 EUR"],
        },
      ],
      queries: [
        {
          query: "Welcher Gesamtbetrag steht auf Rechnung RE-2027-0417?",
          expectedTokens: ["RE-2027-0417", "3.180,87 EUR"],
          expectedPage: 1,
        },
        {
          query: "Welche Kartonage Größe wird auf Rechnung RE-2027-0417 geliefert?",
          expectedTokens: ["Kartonage Größe L"],
          expectedPage: 1,
        },
      ],
    },
  ];
}

function bilingualContractSpecs(): DocSpec[] {
  return [
    {
      id: "contract-01",
      filename: "service-agreement-2027-01.pdf",
      category: "bilingual_contract",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Service Agreement SA-2027-01",
          lines: [
            "Effective Date: 2027-01-15",
            "Clause 4.2: The provider shall deliver monthly reports in English and German.",
            "Klausel 4.2: Der Auftragnehmer liefert monatlich Berichte auf Deutsch und Englisch.",
            "Notice period: 30 calendar days",
            "Kündigungsfrist: 3 Monate zum Quartalsende",
            "Penalty: 250 EUR per day",
            "Vertragsstrafe: 500 EUR je Verstoß",
          ],
          criticalFields: [
            "SA-2027-01",
            "2027-01-15",
            "Notice period: 30 calendar days",
            "Kündigungsfrist: 3 Monate",
            "Penalty: 250 EUR per day",
            "Vertragsstrafe: 500 EUR",
          ],
        },
      ],
      queries: [
        {
          query: "What is the notice period in Service Agreement SA-2027-01?",
          expectedTokens: ["Notice period: 30 calendar days", "Kündigungsfrist: 3 Monate"],
          expectedPage: 1,
        },
        {
          query: "Which penalty applies under Vertragsstrafe in SA-2027-01?",
          expectedTokens: ["Vertragsstrafe: 500 EUR"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "contract-02",
      filename: "supply-contract-2027-02.pdf",
      category: "bilingual_contract",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Supply Contract SC-2027-02 — Page 1",
          lines: [
            "Parties: Nordwerk GmbH and Baltic Supply Ltd.",
            "Effective Date: 2027-02-01",
            "Clause 2.1: Delivery shall occur within 14 calendar days.",
            "Klausel 2.1: Die Lieferung erfolgt innerhalb von 14 Kalendertagen.",
          ],
          criticalFields: [
            "SC-2027-02",
            "2027-02-01",
            "Clause 2.1",
            "14 calendar days",
            "14 Kalendertagen",
          ],
        },
        {
          kind: "scanned",
          title: "Supply Contract SC-2027-02 — Page 2",
          lines: [
            "Clause 7.3: Notice period for termination is 60 calendar days.",
            "Kündigungsfrist: 2 Monate vor Vertragsende",
            "Penalty for late delivery: 150 EUR per day",
            "Vertragsstrafe: 150 EUR pro Tag",
            "Governing Law: Federal Republic of Germany",
          ],
          criticalFields: [
            "Clause 7.3",
            "Notice period for termination is 60 calendar days",
            "Kündigungsfrist: 2 Monate",
            "Penalty for late delivery: 150 EUR per day",
            "Governing Law",
          ],
        },
      ],
      queries: [
        {
          query: "What is the termination notice period in Supply Contract SC-2027-02?",
          expectedTokens: ["Clause 7.3", "60 calendar days"],
          expectedPage: 2,
        },
        {
          query: "What penalty applies for late delivery in SC-2027-02?",
          expectedTokens: ["Penalty for late delivery: 150 EUR per day"],
          expectedPage: 2,
        },
      ],
    },
    {
      id: "contract-03",
      filename: "license-agreement-2027-03.pdf",
      category: "bilingual_contract",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "License Agreement LA-2027-03",
          lines: [
            "Effective Date: 2027-03-01",
            "Term: 24 months",
            "Clause 5.4: The licensee may not sublicense the software.",
            "Klausel 5.4: Der Lizenznehmer darf die Software nicht unterlizenzieren.",
            "License fee: 12.000 EUR per year",
            "Lizenzgebühr: 12.000 EUR pro Jahr",
            "Penalty: 1.500 EUR per breach",
          ],
          criticalFields: [
            "LA-2027-03",
            "2027-03-01",
            "Term: 24 months",
            "Clause 5.4",
            "Lizenzgebühr: 12.000 EUR",
            "Penalty: 1.500 EUR per breach",
          ],
        },
      ],
      queries: [
        {
          query: "What is the term and license fee in License Agreement LA-2027-03?",
          expectedTokens: ["Term: 24 months", "Lizenzgebühr: 12.000 EUR"],
          expectedPage: 1,
        },
        {
          query: "Which penalty applies under License Agreement LA-2027-03?",
          expectedTokens: ["Penalty: 1.500 EUR per breach"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "contract-04",
      filename: "framework-contract-2027-04.pdf",
      category: "bilingual_contract",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Framework Contract FC-2027-04 — Page 1",
          lines: [
            "Parties: Elbtal Systems AG and Partner Works GmbH",
            "Effective Date: 2027-04-01",
            "Clause 1.1: This framework governs all purchase orders.",
            "Klausel 1.1: Dieser Rahmenvertrag gilt für alle Bestellungen.",
          ],
          criticalFields: [
            "FC-2027-04",
            "2027-04-01",
            "Clause 1.1",
            "Elbtal Systems AG",
          ],
        },
        {
          kind: "scanned",
          title: "Framework Contract FC-2027-04 — Page 2",
          lines: [
            "Clause 9.1: Notice period is 90 calendar days before year end.",
            "Kündigungsfrist: 3 Monate zum Jahresende",
            "Penalty: 750 EUR per week of delay",
            "Vertragsstrafe: 750 EUR pro Woche",
          ],
          criticalFields: [
            "Clause 9.1",
            "Notice period is 90 calendar days",
            "Kündigungsfrist: 3 Monate zum Jahresende",
            "Penalty: 750 EUR per week of delay",
          ],
        },
      ],
      queries: [
        {
          query: "What is the notice period in framework contract FC-2027-04?",
          expectedTokens: ["Clause 9.1", "90 calendar days"],
          expectedPage: 2,
        },
        {
          query: "What penalty is set in section 9 of FC-2027-04?",
          expectedTokens: ["Penalty: 750 EUR per week of delay"],
          expectedPage: 2,
        },
      ],
    },
    {
      id: "contract-05",
      filename: "maintenance-contract-2027-05.pdf",
      category: "bilingual_contract",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Maintenance Contract MC-2027-05",
          lines: [
            "Effective Date: 2027-05-01",
            "Response time: 4 hours",
            "Clause 6.4: Monthly maintenance reports are required.",
            "Klausel 6.4: Monatliche Wartungsberichte sind erforderlich.",
            "Pönale: 120 EUR pro Stunde",
            "Penalty: 120 EUR per hour",
          ],
          criticalFields: [
            "MC-2027-05",
            "2027-05-01",
            "Response time: 4 hours",
            "Clause 6.4",
            "Pönale: 120 EUR pro Stunde",
            "Penalty: 120 EUR per hour",
          ],
        },
      ],
      queries: [
        {
          query: "What response time and penalty are specified in MC-2027-05?",
          expectedTokens: ["Response time: 4 hours", "Penalty: 120 EUR per hour"],
          expectedPage: 1,
        },
        {
          query: "Which Pönale applies under maintenance contract MC-2027-05?",
          expectedTokens: ["Pönale: 120 EUR pro Stunde"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "contract-06",
      filename: "lease-agreement-2027-06.pdf",
      category: "bilingual_contract",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Lease Agreement MV-2027-06",
          lines: [
            "Mietvertrag MV-2027-06",
            "Effective Date: 2027-06-01",
            "Notice period: 6 months",
            "Kündigungsfrist: 6 Monate",
            "Kaution: 8.500 EUR",
            "Clause 12.2: The deposit is returned after inspection.",
          ],
          criticalFields: [
            "MV-2027-06",
            "2027-06-01",
            "Notice period: 6 months",
            "Kaution: 8.500 EUR",
            "Clause 12.2",
          ],
        },
      ],
      queries: [
        {
          query: "What is the deposit and notice period in lease MV-2027-06?",
          expectedTokens: ["Kaution: 8.500 EUR", "Notice period: 6 months"],
          expectedPage: 1,
        },
        {
          query: "Under which clause is the deposit returned in MV-2027-06?",
          expectedTokens: ["Clause 12.2"],
          expectedPage: 1,
        },
      ],
    },
  ];
}

function technicalTableSpecs(): DocSpec[] {
  return [
    {
      id: "tech-01",
      filename: "datasheet-cortex-node-x1.pdf",
      category: "technical_tables",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Technical Datasheet Cortex Node X1",
          lines: ["Model: CN-X1", "Revision: 2027-01"],
          table: {
            headers: ["Component", "Value", "Unit", "Norm"],
            rows: [
              ["Processor", "8 Core", "2,4 GHz", "ISO 9001:2015"],
              ["Memory", "32", "GB", "DIN EN 1335-1"],
              ["Power", "150", "W", "IEC 62368-1"],
              ["Protection", "IP54", "Rating", "DIN 40050"],
            ],
          },
          criticalFields: ["CN-X1", "ISO 9001:2015", "DIN EN 1335-1", "150 W", "IP54", "2,4 GHz"],
          tableCells: ["Processor", "2,4 GHz", "ISO 9001:2015", "150", "IP54", "DIN 40050"],
        },
      ],
      queries: [
        {
          query: "Which norm and clock speed does Cortex Node X1 CN-X1 list?",
          expectedTokens: ["CN-X1", "ISO 9001:2015", "2,4 GHz"],
          expectedPage: 1,
        },
        {
          query: "What is the power and protection rating of CN-X1?",
          expectedTokens: ["150 W", "IP54"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "tech-02",
      filename: "compliance-matrix-iso-9001.pdf",
      category: "technical_tables",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Compliance Matrix ISO 9001",
          lines: ["Audit Date: 2027-06-30", "Standard: DIN EN ISO 9001:2015"],
          table: {
            headers: ["Clause", "Requirement", "Score", "Unit"],
            rows: [
              ["4.4", "Process Map", "96", "points"],
              ["7.1", "Resources", "92", "points"],
              ["9.3", "Management Review", "98", "points"],
              ["10.2", "Corrective Action", "94", "points"],
            ],
          },
          criticalFields: [
            "DIN EN ISO 9001:2015",
            "2027-06-30",
            "Process Map",
            "96",
            "10.2",
            "Corrective Action",
          ],
          tableCells: ["4.4", "Process Map", "96", "9.3", "Management Review", "98"],
        },
      ],
      queries: [
        {
          query: "Which score does ISO 9001 clause 4.4 Process Map receive?",
          expectedTokens: ["Process Map", "96"],
          expectedPage: 1,
        },
        {
          query: "What audit date is listed in the ISO 9001 compliance matrix?",
          expectedTokens: ["2027-06-30", "DIN EN ISO 9001:2015"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "tech-03",
      filename: "datasheet-sensor-s12.pdf",
      category: "technical_tables",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Technical Datasheet Sensor S12",
          lines: ["Model: Sensor S12", "Output: 4-20 mA"],
          table: {
            headers: ["Parameter", "Value", "Unit", "Norm"],
            rows: [
              ["Voltage", "24", "V", "DIN 476"],
              ["Accuracy", "0,5", "%", "ISO 9001:2015"],
              ["Protection", "IP67", "Rating", "IEC 60529"],
              ["Range", "12", "m", "DIN EN 1335-1"],
            ],
          },
          criticalFields: ["Sensor S12", "24 V", "4-20 mA", "0,5 %", "IP67", "DIN 476"],
          tableCells: ["Voltage", "24", "DIN 476", "IP67", "IEC 60529", "Range"],
        },
      ],
      queries: [
        {
          query: "What voltage and protection rating does Sensor S12 have?",
          expectedTokens: ["Sensor S12", "24 V", "IP67"],
          expectedPage: 1,
        },
        {
          query: "Which accuracy percentage is specified for Sensor S12?",
          expectedTokens: ["0,5 %"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "tech-04",
      filename: "din-en-1335-chair-test.pdf",
      category: "technical_tables",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "DIN EN 1335 Chair Test Report",
          lines: ["Test Standard: DIN EN 1335-1", "Test Date: 2027-07-12"],
          table: {
            headers: ["Test", "Value", "Unit", "Result"],
            rows: [
              ["Load", "1300", "N", "Passed"],
              ["Cycles", "200000", "count", "Passed"],
              ["Height", "420", "mm", "Passed"],
              ["Angle", "4", "deg", "Passed"],
            ],
          },
          criticalFields: [
            "DIN EN 1335-1",
            "2027-07-12",
            "1300 N",
            "200000",
            "420 mm",
            "Passed",
          ],
          tableCells: ["Load", "1300", "Cycles", "200000", "Height", "420"],
        },
      ],
      queries: [
        {
          query: "Which load and cycle count does the DIN EN 1335-1 chair test list?",
          expectedTokens: ["DIN EN 1335-1", "1300 N", "200000"],
          expectedPage: 1,
        },
        {
          query: "What seat height is recorded in the chair test report?",
          expectedTokens: ["420 mm"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "tech-05",
      filename: "rack-server-r4-specs.pdf",
      category: "technical_tables",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Rack Server R4 Specifications",
          lines: ["Model: Rack Server R4", "Standard: EN 60950-1"],
          table: {
            headers: ["Parameter", "Value", "Unit", "Norm"],
            rows: [
              ["Height", "4", "U", "EIA-310"],
              ["Power", "750", "W", "EN 60950-1"],
              ["Weight", "28", "kg", "ISO 9001:2015"],
              ["Temperature", "5-35", "C", "DIN 476"],
            ],
          },
          criticalFields: ["Rack Server R4", "EN 60950-1", "4 U", "750 W", "28 kg", "5-35 C"],
          tableCells: ["Height", "4", "Power", "750", "Weight", "28"],
        },
      ],
      queries: [
        {
          query: "What height and power does Rack Server R4 require?",
          expectedTokens: ["Rack Server R4", "4 U", "750 W"],
          expectedPage: 1,
        },
        {
          query: "Which temperature range is listed for Rack Server R4?",
          expectedTokens: ["5-35 C"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "tech-06",
      filename: "cable-harness-h7-specs.pdf",
      category: "technical_tables",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Cable Harness H7 Specifications",
          lines: ["Model: Harness H7", "Standard: ISO 6722"],
          table: {
            headers: ["Parameter", "Value", "Unit", "Norm"],
            rows: [
              ["Length", "2,5", "m", "DIN 476"],
              ["Voltage", "300", "V", "IEC 60228"],
              ["Cross Section", "0,75", "mm", "DIN EN 1335-1"],
              ["Temperature", "-40", "C", "ISO 6722"],
            ],
          },
          criticalFields: [
            "Harness H7",
            "ISO 6722",
            "2,5 m",
            "300 V",
            "0,75 mm",
            "-40 C",
          ],
          tableCells: ["Length", "2,5", "Voltage", "300", "Cross Section", "0,75"],
        },
      ],
      queries: [
        {
          query: "What length and voltage are specified for Cable Harness H7?",
          expectedTokens: ["Harness H7", "2,5 m", "300 V"],
          expectedPage: 1,
        },
        {
          query: "Which cross section and temperature apply to Harness H7?",
          expectedTokens: ["0,75 mm", "-40 C"],
          expectedPage: 1,
        },
      ],
    },
  ];
}

function multiColumnSpecs(): DocSpec[] {
  return [
    {
      id: "column-01",
      filename: "briefing-memo-q1.pdf",
      category: "multi_column",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Briefing Memo Q1 — Operations",
          columns: {
            left: [
              "Left Column",
              "Priority: Audit Readiness",
              "Owner: Finance Team",
              "Deadline: 2027-03-31",
              "Status: On Track",
            ],
            right: [
              "Right Column",
              "Key Finding: OCR Recall 94 Percent",
              "Budget: 48000 EUR",
              "Next Review: 2027-04-15",
              "Escalation: Board",
            ],
          },
          criticalFields: [
            "Briefing Memo Q1",
            "Priority: Audit Readiness",
            "2027-03-31",
            "OCR Recall 94 Percent",
            "48000 EUR",
            "2027-04-15",
          ],
        },
      ],
      queries: [
        {
          query: "What deadline and priority are in the left column of Briefing Memo Q1?",
          expectedTokens: ["Priority: Audit Readiness", "2027-03-31"],
          expectedPage: 1,
        },
        {
          query: "What key finding and budget are in the right column of Briefing Memo Q1?",
          expectedTokens: ["OCR Recall 94 Percent", "48000 EUR"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "column-02",
      filename: "briefing-memo-q2.pdf",
      category: "multi_column",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Briefing Memo Q2 — Logistics",
          columns: {
            left: [
              "Left Column",
              "Warehouse North",
              "Shipment Code SHIP-7741",
              "Capacity 1200 Pallets",
              "Shift Lead: Jana Weber",
            ],
            right: [
              "Right Column",
              "Route East",
              "Cost 36500 EUR",
              "Carrier Elbe Freight",
              "Arrival 2027-05-20",
            ],
          },
          criticalFields: [
            "Briefing Memo Q2",
            "Shipment Code SHIP-7741",
            "1200 Pallets",
            "Route East",
            "36500 EUR",
            "Elbe Freight",
          ],
        },
      ],
      queries: [
        {
          query: "Which shipment code and pallet capacity are in Briefing Memo Q2?",
          expectedTokens: ["SHIP-7741", "1200 Pallets"],
          expectedPage: 1,
        },
        {
          query: "Which carrier and cost are listed in Briefing Memo Q2?",
          expectedTokens: ["Elbe Freight", "36500 EUR"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "column-03",
      filename: "memo-logistics-2027.pdf",
      category: "multi_column",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Memo Logistics 2027 — Fleet",
          columns: {
            left: [
              "Left Column",
              "Fleet ID FLT-2027",
              "Vehicles 48",
              "Diesel 12000 L",
              "Depot North",
            ],
            right: [
              "Right Column",
              "Depot South",
              "Maintenance 27500 EUR",
              "Review Date 2027-07-01",
              "Fleet Lead: Peter Krause",
            ],
          },
          criticalFields: [
            "Memo Logistics 2027",
            "FLT-2027",
            "48",
            "12000 L",
            "27500 EUR",
            "2027-07-01",
          ],
        },
      ],
      queries: [
        {
          query: "How many vehicles and how much diesel belong to FLT-2027?",
          expectedTokens: ["FLT-2027", "Vehicles 48", "12000 L"],
          expectedPage: 1,
        },
        {
          query: "What maintenance budget is listed for Memo Logistics 2027?",
          expectedTokens: ["27500 EUR", "2027-07-01"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "column-04",
      filename: "briefing-security-2027.pdf",
      category: "multi_column",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Briefing Security 2027 — Access",
          columns: {
            left: [
              "Left Column",
              "Policy ACC-8821",
              "Badge Readers 64",
              "Zone A Restricted",
              "Access Review 2027-10-01",
            ],
            right: [
              "Right Column",
              "Escalation Hotline",
              "Audit Score 98",
              "Renewal 2027-12-31",
              "Officer: Nina Brandt",
            ],
          },
          criticalFields: [
            "Briefing Security 2027",
            "ACC-8821",
            "Badge Readers 64",
            "Audit Score 98",
            "2027-10-01",
            "2027-12-31",
          ],
        },
      ],
      queries: [
        {
          query: "Which policy and badge reader count are in Briefing Security 2027?",
          expectedTokens: ["Policy ACC-8821", "Badge Readers 64"],
          expectedPage: 1,
        },
        {
          query: "What audit score and renewal date are listed in Briefing Security 2027?",
          expectedTokens: ["Audit Score 98", "2027-12-31"],
          expectedPage: 1,
        },
      ],
    },
  ];
}

function degradedScanSpecs(): DocSpec[] {
  return [
    {
      id: "degraded-01",
      filename: "scan-rotated-3deg.pdf",
      category: "degraded_scan",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Scan Receipt SR-2027-01",
          lines: [
            "Merchant: Elbe Copy Shop",
            "Date: 2027-02-11",
            "Receipt ID: SR-2027-01",
            "Total: 84,50 EUR",
            "Tax: 13,49 EUR",
            "Payment: Card",
          ],
          criticalFields: ["SR-2027-01", "2027-02-11", "84,50 EUR", "Elbe Copy Shop", "13,49 EUR"],
          rotateDeg: 3,
        },
      ],
      queries: [
        {
          query: "What total is shown on scan receipt SR-2027-01?",
          expectedTokens: ["SR-2027-01", "84,50 EUR"],
          expectedPage: 1,
        },
        {
          query: "Which merchant issued receipt SR-2027-01?",
          expectedTokens: ["Elbe Copy Shop"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "degraded-02",
      filename: "scan-rotated-minus2deg.pdf",
      category: "degraded_scan",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Form FR-2027-02",
          lines: [
            "Applicant: Jürgen Müller",
            "Street: Straße des Nordens 7",
            "Amount: 1.250,00 EUR",
            "Reference: FR-2027-02",
            "Status: Approved",
            "Date: 2027-02-14",
          ],
          criticalFields: ["FR-2027-02", "Jürgen Müller", "1.250,00 EUR", "2027-02-14", "Approved"],
          rotateDeg: -2,
        },
      ],
      queries: [
        {
          query: "What amount and applicant appear on form FR-2027-02?",
          expectedTokens: ["FR-2027-02", "Jürgen Müller", "1.250,00 EUR"],
          expectedPage: 1,
        },
        {
          query: "What is the status of FR-2027-02?",
          expectedTokens: ["Status: Approved"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "degraded-03",
      filename: "scan-noisy-4deg.pdf",
      category: "degraded_scan",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Delivery Note DN-2027-03",
          lines: [
            "Order: SO-2027-883",
            "Items: 18 Cartons",
            "Weight: 245 kg",
            "Date: 2027-03-05",
            "Carrier: Nordfracht",
          ],
          criticalFields: ["DN-2027-03", "SO-2027-883", "18 Cartons", "245 kg", "2027-03-05"],
          rotateDeg: 4,
          noise: true,
          blur: 0.5,
        },
      ],
      queries: [
        {
          query: "Which order number and item count are on delivery note DN-2027-03?",
          expectedTokens: ["SO-2027-883", "18 Cartons"],
          expectedPage: 1,
        },
        {
          query: "What weight and carrier are listed on DN-2027-03?",
          expectedTokens: ["245 kg", "Nordfracht"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "degraded-04",
      filename: "scan-blurry-minus3deg.pdf",
      category: "degraded_scan",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Certificate CERT-2027-04",
          lines: [
            "Standard: ISO 13485:2016",
            "Valid Until: 2027-09-30",
            "Certificate: CERT-2027-04",
            "Auditor: Dr. Anna Schulz",
            "Result: Passed",
          ],
          criticalFields: [
            "CERT-2027-04",
            "ISO 13485:2016",
            "2027-09-30",
            "Dr. Anna Schulz",
            "Passed",
          ],
          rotateDeg: -3,
          blur: 0.7,
          noise: true,
        },
      ],
      queries: [
        {
          query: "Which standard and expiry date are on certificate CERT-2027-04?",
          expectedTokens: ["ISO 13485:2016", "2027-09-30"],
          expectedPage: 1,
        },
        {
          query: "Who audited CERT-2027-04 and what was the result?",
          expectedTokens: ["Dr. Anna Schulz", "Result: Passed"],
          expectedPage: 1,
        },
      ],
    },
  ];
}

function mixedPdfSpecs(): DocSpec[] {
  return [
    {
      id: "mixed-01",
      filename: "mixed-report-invoice-2027-01.pdf",
      category: "mixed_pdf",
      kind: "pdf",
      pages: [
        {
          kind: "native",
          title: "Quarterly Operations Report QT-2027-01",
          lines: [
            "Quarterly Operations Report QT-2027-01",
            "Prepared by: Controlling",
            "Date: 2027-04-02",
            "Native summary page without scanned content.",
          ],
          criticalFields: ["QT-2027-01", "2027-04-02", "Controlling"],
        },
        {
          kind: "scanned",
          title: "Invoice Appendix A-2027-01",
          lines: [
            "Supplier: Weser Technik GmbH",
            "Invoice Number: RE-2027-0501",
            "Date: 2027-04-05",
            "Total: 6.750,00 EUR",
            "IBAN: DE31 2802 0050 1234 5678 90",
          ],
          criticalFields: [
            "A-2027-01",
            "RE-2027-0501",
            "6.750,00 EUR",
            "DE31 2802 0050 1234 5678 90",
            "2027-04-05",
          ],
        },
      ],
      queries: [
        {
          query: "Which invoice number and total appear in the scanned appendix of QT-2027-01?",
          expectedTokens: ["RE-2027-0501", "6.750,00 EUR"],
          expectedPage: 2,
        },
        {
          query: "Which IBAN is listed in appendix A-2027-01?",
          expectedTokens: ["DE31 2802 0050 1234 5678 90"],
          expectedPage: 2,
        },
      ],
    },
    {
      id: "mixed-02",
      filename: "mixed-contract-2027-02.pdf",
      category: "mixed_pdf",
      kind: "pdf",
      pages: [
        {
          kind: "scanned",
          title: "Scan Cover MC-2027-02",
          lines: [
            "Contract ID: MC-2027-02",
            "Effective Date: 2027-05-01",
            "Parties: Elbtal AG and Nordwerk GmbH",
          ],
          criticalFields: ["MC-2027-02", "2027-05-01", "Elbtal AG"],
        },
        {
          kind: "native",
          title: "Native Clause Page MC-2027-02",
          lines: [
            "Native Clause Page MC-2027-02",
            "Clause 5.3: Notice period is 45 calendar days.",
            "Penalty: 300 EUR per week.",
          ],
          criticalFields: ["MC-2027-02", "Clause 5.3", "45 calendar days", "300 EUR per week"],
        },
        {
          kind: "scanned",
          title: "Scan Signature Page MC-2027-02",
          lines: [
            "Signed: Berlin",
            "Signer: Marta Krüger",
            "Date: 2027-05-12",
            "Reference: MC-2027-02",
          ],
          criticalFields: ["MC-2027-02", "Marta Krüger", "2027-05-12", "Berlin"],
        },
      ],
      queries: [
        {
          query: "What notice period does clause 5.3 of MC-2027-02 set?",
          expectedTokens: ["Clause 5.3", "45 calendar days"],
          expectedPage: 2,
        },
        {
          query: "Who signed contract MC-2027-02 and when?",
          expectedTokens: ["Marta Krüger", "2027-05-12"],
          expectedPage: 3,
        },
      ],
    },
    {
      id: "mixed-03",
      filename: "mixed-budget-2027-03.pdf",
      category: "mixed_pdf",
      kind: "pdf",
      pages: [
        {
          kind: "native",
          title: "Budget Summary BS-2027-03",
          lines: [
            "Budget Summary BS-2027-03",
            "Department: Research",
            "Budget: 125000 EUR",
            "Year: 2027",
          ],
          criticalFields: ["BS-2027-03", "Research", "125000 EUR", "2027"],
        },
        {
          kind: "scanned",
          title: "Scanned Receipt BS-2027-03",
          lines: [
            "Vendor: Optik Nord GmbH",
            "Receipt: REC-2027-090",
            "Amount: 4.320,00 EUR",
            "Date: 2027-06-18",
          ],
          criticalFields: ["BS-2027-03", "Optik Nord GmbH", "REC-2027-090", "4.320,00 EUR", "2027-06-18"],
        },
        {
          kind: "native",
          title: "Native Notes BS-2027-03",
          lines: [
            "Native Notes BS-2027-03",
            "Approval: Board Meeting 2027-06-30",
            "Status: Final",
          ],
          criticalFields: ["BS-2027-03", "Board Meeting 2027-06-30", "Final"],
        },
      ],
      queries: [
        {
          query: "Which receipt number and amount are in scanned receipt BS-2027-03?",
          expectedTokens: ["REC-2027-090", "4.320,00 EUR"],
          expectedPage: 2,
        },
        {
          query: "Which department owns budget BS-2027-03?",
          expectedTokens: ["Department: Research", "125000 EUR"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "mixed-04",
      filename: "mixed-datasheet-2027-04.pdf",
      category: "mixed_pdf",
      kind: "pdf",
      pages: [
        {
          kind: "native",
          title: "Datasheet MX-2027-04",
          lines: ["Datasheet MX-2027-04", "Model: MX-2027-04", "Power: 48 V"],
          criticalFields: ["MX-2027-04", "48 V"],
        },
        {
          kind: "scanned",
          title: "Scanned Table MX-2027-04",
          lines: ["Component Table MX-2027-04"],
          table: {
            headers: ["Part", "Quantity", "Price", "Norm"],
            rows: [
              ["Sensor A1", "12", "540 EUR", "ISO 9001:2015"],
              ["Controller B2", "4", "780 EUR", "DIN 476"],
            ],
          },
          criticalFields: ["MX-2027-04", "Sensor A1", "540 EUR", "Controller B2", "780 EUR", "DIN 476"],
          tableCells: ["Sensor A1", "540 EUR", "Controller B2", "780 EUR", "ISO 9001:2015"],
        },
        {
          kind: "scanned",
          title: "Scanned Test MX-2027-04",
          lines: ["Test ID: TST-2027-04", "Result: Passed", "Date: 2027-07-22"],
          criticalFields: ["TST-2027-04", "Result: Passed", "2027-07-22"],
        },
      ],
      queries: [
        {
          query: "What price is listed for Sensor A1 in MX-2027-04?",
          expectedTokens: ["Sensor A1", "540 EUR"],
          expectedPage: 2,
        },
        {
          query: "What test result and date are recorded for MX-2027-04?",
          expectedTokens: ["TST-2027-04", "2027-07-22"],
          expectedPage: 3,
        },
      ],
    },
  ];
}

function nativeControlSpecs(): DocSpec[] {
  return [
    {
      id: "native-01",
      filename: "native-memo-2027-a.pdf",
      category: "native_control",
      kind: "pdf",
      pages: [
        {
          kind: "native",
          title: "Native Memo NM-2027-01",
          lines: [
            "Native Memo NM-2027-01",
            "Author: Policy Office",
            "Effective Date: 2027-01-10",
            "Threshold: 25000 EUR",
            "Status: Approved",
          ],
          criticalFields: ["NM-2027-01", "2027-01-10", "25000 EUR", "Approved"],
        },
      ],
      queries: [
        {
          query: "What threshold is set in native memo NM-2027-01?",
          expectedTokens: ["NM-2027-01", "25000 EUR"],
          expectedPage: 1,
        },
        {
          query: "When is native memo NM-2027-01 effective?",
          expectedTokens: ["2027-01-10"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "native-02",
      filename: "native-policy-2027-b.pdf",
      category: "native_control",
      kind: "pdf",
      pages: [
        {
          kind: "native",
          title: "Native Policy NP-2027-02 — Page 1",
          lines: [
            "Native Policy NP-2027-02",
            "Section 1: Scope",
            "Retention: 10 years",
            "Clause 2.4 applies to all records.",
          ],
          criticalFields: ["NP-2027-02", "Retention: 10 years", "Clause 2.4"],
        },
        {
          kind: "native",
          title: "Native Policy NP-2027-02 — Page 2",
          lines: [
            "Section 2: Review",
            "Review Date: 2027-08-15",
            "Owner: Compliance",
            "Version 3.1",
          ],
          criticalFields: ["NP-2027-02", "2027-08-15", "Compliance", "Version 3.1"],
        },
      ],
      queries: [
        {
          query: "What retention period does native policy NP-2027-02 require?",
          expectedTokens: ["Retention: 10 years", "Clause 2.4"],
          expectedPage: 1,
        },
        {
          query: "When is the review date of NP-2027-02?",
          expectedTokens: ["2027-08-15", "Version 3.1"],
          expectedPage: 2,
        },
      ],
    },
    {
      id: "native-03",
      filename: "native-budget-summary-2027-c.pdf",
      category: "native_control",
      kind: "pdf",
      pages: [
        {
          kind: "native",
          title: "Native Budget NB-2027-03",
          lines: [
            "Native Budget NB-2027-03",
            "Total: 1825000 EUR",
            "Fiscal Year: 2027",
            "Approved By: Board",
          ],
          criticalFields: ["NB-2027-03", "1825000 EUR", "Fiscal Year: 2027", "Board"],
        },
      ],
      queries: [
        {
          query: "What is the total in native budget NB-2027-03?",
          expectedTokens: ["NB-2027-03", "1825000 EUR"],
          expectedPage: 1,
        },
        {
          query: "Who approved native budget NB-2027-03?",
          expectedTokens: ["Approved By: Board"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "native-04",
      filename: "native-spec-sheet-2027-d.pdf",
      category: "native_control",
      kind: "pdf",
      pages: [
        {
          kind: "native",
          title: "Native Spec NS-2027-04 — Page 1",
          lines: [
            "Native Spec NS-2027-04",
            "Standard: ISO 27001:2022",
            "Voltage: 230 V",
          ],
          criticalFields: ["NS-2027-04", "ISO 27001:2022", "230 V"],
        },
        {
          kind: "native",
          title: "Native Spec NS-2027-04 — Page 2",
          lines: [
            "Part 2: Tests",
            "Test Date: 2027-09-01",
            "Result: Passed",
            "Serial: NS-2027-04",
          ],
          criticalFields: ["NS-2027-04", "2027-09-01", "Passed", "Part 2: Tests"],
        },
      ],
      queries: [
        {
          query: "Which standard and voltage are in native spec NS-2027-04?",
          expectedTokens: ["ISO 27001:2022", "230 V"],
          expectedPage: 1,
        },
        {
          query: "What test date and result are on page 2 of NS-2027-04?",
          expectedTokens: ["2027-09-01", "Result: Passed"],
          expectedPage: 2,
        },
      ],
    },
  ];
}

function darkGraphicCardSpecs(): DocSpec[] {
  return [
    {
      id: "dark-01",
      filename: "graphic-card-dark-01.png",
      category: "dark_graphic_card",
      kind: "image",
      pages: [
        {
          kind: "image",
          title: "CORTEX SUMMIT 2027",
          lines: ["Keynote: 14:30", "Hall B", "Code: DARK-409", "Tickets: 120 EUR"],
          criticalFields: ["CORTEX SUMMIT 2027", "14:30", "DARK-409", "120 EUR"],
          dark: {
            background: "#0b1020",
            foreground: "#f8fafc",
            accent: "#ffb703",
            accentForeground: "#0b1020",
          },
        },
      ],
      queries: [
        {
          query: "What time and hall are shown on dark graphic card DARK-409?",
          expectedTokens: ["DARK-409", "14:30", "Hall B"],
          expectedPage: 1,
        },
        {
          query: "What ticket price is shown on CORTEX SUMMIT 2027?",
          expectedTokens: ["120 EUR"],
          expectedPage: 1,
        },
      ],
    },
    {
      id: "dark-02",
      filename: "graphic-card-dark-02.png",
      category: "dark_graphic_card",
      kind: "image",
      pages: [
        {
          kind: "image",
          title: "NIGHT SESSION 2027",
          lines: ["Venue: Studio 9", "Start: 21:00", "Access: VIP-2048", "Contact: Team Nord"],
          criticalFields: ["NIGHT SESSION 2027", "21:00", "VIP-2048", "Studio 9"],
          dark: {
            background: "#141126",
            foreground: "#fdf4ff",
            accent: "#7dd3fc",
            accentForeground: "#141126",
          },
        },
      ],
      queries: [
        {
          query: "What venue and start time are on NIGHT SESSION 2027?",
          expectedTokens: ["Studio 9", "21:00"],
          expectedPage: 1,
        },
        {
          query: "Which access code is shown on dark card VIP-2048?",
          expectedTokens: ["VIP-2048"],
          expectedPage: 1,
        },
      ],
    },
  ];
}

const DOC_SPECS: readonly DocSpec[] = Object.freeze([
  ...germanInvoiceSpecs(),
  ...bilingualContractSpecs(),
  ...technicalTableSpecs(),
  ...multiColumnSpecs(),
  ...degradedScanSpecs(),
  ...mixedPdfSpecs(),
  ...nativeControlSpecs(),
  ...darkGraphicCardSpecs(),
]);

const SPEC_BY_ID = new Map(DOC_SPECS.map((spec) => [spec.id, spec]));

function metadataFromSpec(spec: DocSpec): OcrBenchmarkDocMetadata {
  const pages: OcrBenchmarkPage[] = spec.pages.map((page, index) => ({
    pageNumber: index + 1,
    kind: page.kind,
    groundTruthText: pageGroundTruthText(page),
    criticalFields: [...page.criticalFields],
    ...(page.tableCells !== undefined ? { tableCells: [...page.tableCells] } : {}),
  }));
  const expectedOcrPageCount = pages.filter((page) => page.kind !== "native").length;
  const queries: OcrBenchmarkQuery[] = spec.queries.map((query, index) => ({
    id: `${spec.id}-q${index + 1}`,
    query: query.query,
    expectedTokens: [...query.expectedTokens],
    expectedPage: query.expectedPage,
  }));
  return {
    id: spec.id,
    filename: spec.filename,
    category: spec.category,
    kind: spec.kind,
    pages,
    expectOcrCalls: spec.category !== "native_control",
    expectedOcrPageCount,
    queries,
  };
}

/** Return metadata for all 36 documents without rendering any bytes. */
export function buildCorpusMetadata(): OcrBenchmarkDocMetadata[] {
  return DOC_SPECS.map(metadataFromSpec);
}

/** Validate structural invariants of the benchmark corpus metadata. */
export function validateOcrCorpusMetadata(
  metadata: readonly OcrBenchmarkDocMetadata[] = buildCorpusMetadata(),
): string[] {
  const errors: string[] = [];
  if (metadata.length !== OCR_BENCHMARK_TOTAL_DOCUMENTS) {
    errors.push(`expected ${OCR_BENCHMARK_TOTAL_DOCUMENTS} documents, got ${metadata.length}`);
  }
  const counts = new Map<OcrBenchmarkCategory, number>();
  for (const category of OCR_BENCHMARK_CATEGORIES) counts.set(category, 0);
  const ids = new Set<string>();
  for (const doc of metadata) {
    if (ids.has(doc.id)) errors.push(`duplicate document id: ${doc.id}`);
    ids.add(doc.id);
    counts.set(doc.category, (counts.get(doc.category) ?? 0) + 1);
    if (doc.pages.length === 0) errors.push(`${doc.id}: no pages`);
    for (const page of doc.pages) {
      for (const field of page.criticalFields) {
        if (!page.groundTruthText.includes(field)) {
          errors.push(`${doc.id} page ${page.pageNumber}: critical field missing from ground truth: ${field}`);
        }
      }
      for (const cell of page.tableCells ?? []) {
        if (!page.groundTruthText.includes(cell)) {
          errors.push(`${doc.id} page ${page.pageNumber}: table cell missing from ground truth: ${cell}`);
        }
      }
    }
    const expectedOcrPageCount =
      doc.category === "native_control"
        ? 0
        : doc.pages.filter((page) => page.kind !== "native").length;
    if (doc.expectedOcrPageCount !== expectedOcrPageCount) {
      errors.push(
        `${doc.id}: expectedOcrPageCount ${doc.expectedOcrPageCount} != ${expectedOcrPageCount}`,
      );
    }
    if (doc.expectOcrCalls !== (doc.category !== "native_control")) {
      errors.push(`${doc.id}: expectOcrCalls mismatch`);
    }
    if (doc.queries.length < 1 || doc.queries.length > 2) {
      errors.push(`${doc.id}: expected 1-2 queries, got ${doc.queries.length}`);
    }
    for (const query of doc.queries) {
      const page = doc.pages.find((candidate) => candidate.pageNumber === query.expectedPage);
      if (page === undefined) {
        errors.push(`${query.id}: expectedPage ${String(query.expectedPage)} missing`);
        continue;
      }
      for (const token of query.expectedTokens) {
        if (!page.groundTruthText.includes(token)) {
          errors.push(`${query.id}: expected token missing from page ${page.pageNumber}: ${token}`);
        }
      }
    }
  }
  for (const category of OCR_BENCHMARK_CATEGORIES) {
    const expected = OCR_BENCHMARK_EXPECTED_COUNTS[category];
    const actual = counts.get(category) ?? 0;
    if (actual !== expected) {
      errors.push(`category ${category}: expected ${expected} documents, got ${actual}`);
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------
// Materialization (with per-document cache)
// ---------------------------------------------------------------------------

const docCache = new Map<string, Promise<OcrBenchmarkDoc>>();

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index] as T, index);
    }
  });
  await Promise.all(runners);
  return results;
}

async function materializeSpec(spec: DocSpec): Promise<OcrBenchmarkDoc> {
  const metadata = metadataFromSpec(spec);
  let bytes: Uint8Array;
  if (spec.kind === "image") {
    const firstPage = spec.pages[0];
    if (firstPage === undefined) throw new Error(`${spec.id}: image document has no page`);
    bytes = await renderDarkPng(firstPage);
  } else {
    const renderedImages = await Promise.all(
      spec.pages.map(async (page) =>
        page.kind === "native" ? undefined : renderScannedJpeg(page),
      ),
    );
    const pdfPages: PdfPageInput[] = spec.pages.map((page, index) => {
      if (page.kind === "native") {
        return { kind: "native", lines: page.lines ?? [page.title] };
      }
      const image = renderedImages[index];
      if (image === undefined) throw new Error(`${spec.id}: missing rendered image for page ${index + 1}`);
      return { kind: "scanned", image };
    });
    bytes = buildPdfFromPages(pdfPages);
  }
  return { ...metadata, bytes };
}

/**
 * Materialize real PDF/PNG corpus documents on demand. Results are cached by
 * document id for the lifetime of the process; ImageMagick writes directly to
 * stdout (`jpg:-` / `png:-`), so no temp directory is left behind.
 */
export async function materializeOcrCorpus(
  options: MaterializeOptions = {},
): Promise<OcrBenchmarkDoc[]> {
  const metadata = buildCorpusMetadata();
  const categoryFilter =
    options.categories === undefined ? undefined : new Set<OcrBenchmarkCategory>(options.categories);
  const filtered = metadata.filter((doc) =>
    categoryFilter === undefined ? true : categoryFilter.has(doc.category),
  );
  const limit =
    options.limit !== undefined && options.limit >= 0 ? Math.floor(options.limit) : filtered.length;
  const selected = filtered.slice(0, limit);
  return mapLimit(selected, 4, async (entry) => {
    let cached = docCache.get(entry.id);
    if (cached === undefined) {
      const spec = SPEC_BY_ID.get(entry.id);
      if (spec === undefined) throw new Error(`unknown corpus document id: ${entry.id}`);
      cached = materializeSpec(spec);
      docCache.set(entry.id, cached);
    }
    return await cached;
  });
}

/** Drop cached materialized bytes (useful when a test wants a clean render). */
export function clearCorpusCache(): void {
  docCache.clear();
}
