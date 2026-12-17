/**
 * Cortex Document Intelligence evaluation corpus.
 *
 * Every document fixture is built byte-by-byte in pure TypeScript so the
 * evaluation exercises the REAL `parseDocument()` → `chunkMarkdown()` →
 * `CortexEngine.recordEvidence()` path instead of bypassing the parser with
 * pre-made Markdown strings. The corpus is fictional and hermetic: no network,
 * no local binaries, no external datasets, no secrets.
 *
 * Nine balanced slices (4 queries each, 36 queries total) cover institutional
 * document intelligence end-to-end:
 *
 *   native_pdf             minimal valid PDF with DE/EN clauses + numeric thresholds
 *   xlsx_tables            real ZIP/OOXML workbook (Budget_2027, Approvals)
 *   xml_hierarchy          ERP/compliance XML with nested order/supplier/approval
 *   docx_clauses           real ZIP/OOXML DOCX with headings and policy exceptions
 *   vision_captions        standalone PNG + derived `vision://` caption evidence
 *   revision_supersede     policy v1 superseded by v2; live vs historical as-of
 *   cross_format_synthesis queries needing BOTH a contract DOCX and the budget XLSX
 *   deleted_crypto_shred   confidential doc + derived caption crypto-shredded
 *   abstention_negative    out-of-corpus probes that MUST return nothing_known
 */

import { deflateRawSync, deflateSync } from "node:zlib";

import type { DocumentFormat } from "@mocaos/cortex-parsers";

export const SCOPE_ID = "scope:doc-intelligence";
export const EVAL_K = 8;

/** Token budgets for the Complete Grounded Context (CGC) metric. */
export const TOKEN_BUDGETS = [512, 1024, 2048, 4096] as const;
export type TokenBudget = (typeof TOKEN_BUDGETS)[number];

/** Deterministic engine clock anchors (no wall-clock reads in the eval). */
export const BASE_TIME = 1_800_000_000_000;
export const V1_VALID_AT = BASE_TIME + 1_000;
export const V2_VALID_AT = BASE_TIME + 2_000;
export const HISTORICAL_AS_OF = BASE_TIME + 1_500;
/**
 * Validity anchor for the rest of the corpus. It sits after the historical
 * `as_of` snapshot, so a point-in-time query sees only the policy revision
 * that actually held at that instant.
 */
export const DEFAULT_VALID_AT = BASE_TIME + 3_000;

/**
 * Parsing is hermetic: no Docling sidecar (empty URL overrides any env var)
 * and no local `pdftotext` binary, so the pure-JS parser decides every time.
 */
export const PARSE_OPTIONS = { doclingUrl: "", allowLocalPdfToText: false };

/** Structural chunking coalesces tiny blocks under one heading into a passage. */
export const CHUNK_OPTIONS = { maxChars: 1200, minChars: 450 };

/**
 * Policy v1 tokens. A current-policy query must return ZERO hits containing any
 * of these (only the live v2 revision is visible without a historical clock).
 */
export const STALE_REVISION_TOKENS = [
  "Expense Policy 2026",
  "35 EUR",
  "10 days",
  "120 EUR",
  "12 days",
] as const;

/**
 * Confidential facts from the crypto-shredded document and its derived caption.
 * Every query in the whole suite is checked for forbidden hits.
 */
export const DELETED_FORBIDDEN_TOKENS = [
  "Silberfuchs-4417",
  "Project Aurora",
  "27 severance packages",
  "Kobalt-Vault-9",
  "Stufe-Rot",
] as const;

export type SliceId =
  | "native_pdf"
  | "xlsx_tables"
  | "xml_hierarchy"
  | "docx_clauses"
  | "vision_captions"
  | "revision_supersede"
  | "cross_format_synthesis"
  | "deleted_crypto_shred"
  | "abstention_negative";

export interface SliceSpec {
  id: SliceId;
  label: string;
  description: string;
}

export const SLICES: readonly SliceSpec[] = [
  {
    id: "native_pdf",
    label: "Native PDF",
    description: "Minimal valid PDF parsed by parseDocument(): German + English clauses and numeric thresholds.",
  },
  {
    id: "xlsx_tables",
    label: "XLSX tables",
    description: "Real ZIP/OOXML workbook with Budget_2027 / Approvals sheets, shared strings, dates, numbers and cached formula values.",
  },
  {
    id: "xml_hierarchy",
    label: "XML hierarchy",
    description: "ERP/compliance XML with nested order, supplier and approval elements and attributes.",
  },
  {
    id: "docx_clauses",
    label: "DOCX clauses",
    description: "Real ZIP/OOXML DOCX with structured headings, thresholds and policy exceptions.",
  },
  {
    id: "vision_captions",
    label: "Vision captions",
    description: "Standalone PNG parsed as a document plus derived vision:// caption evidence linked strict to its parent.",
  },
  {
    id: "revision_supersede",
    label: "Revision supersede",
    description: "Policy v1 superseded by v2 via supersedeEvidence(); live queries see v2 only and historical as_of sees v1.",
  },
  {
    id: "cross_format_synthesis",
    label: "Cross-format synthesis",
    description: "Multi-source queries that require evidence from BOTH the DOCX contract and the XLSX budget workbook.",
  },
  {
    id: "deleted_crypto_shred",
    label: "Deleted crypto-shred",
    description: "Confidential DOCX and its derived vision caption deleted via forget({ cryptoShred: true }); zero forbidden hits, sibling survives.",
  },
  {
    id: "abstention_negative",
    label: "Abstention negative",
    description: "Genuinely out-of-corpus questions that must abstain with status nothing_known and zero items.",
  },
];

export type QueryKind = "answer" | "historical" | "forbidden" | "abstain";

export interface QuerySpec {
  id: string;
  slice: SliceId;
  query: string;
  kind: QueryKind;
  /** Fixture keys that supply the gold evidence chunks. */
  goldFixtureKeys?: readonly string[];
  /** Facts that must co-occur in gold chunks and survive Complete Grounded Context. */
  requiredTokens: readonly string[];
  /** Extra query-scoped forbidden tokens (the global deleted set is checked everywhere). */
  forbiddenTokens?: readonly string[];
  /** Explicit historical valid-time (only for kind === "historical"). */
  asOfValid?: number;
  includeHistory?: boolean;
}

export type FixtureSlice = SliceId | "shared";

export interface FixtureSpec {
  key: string;
  filename: string;
  /** Source URI recorded for every chunk. */
  sourceUri: string;
  sourceClass: string;
  /** Raw bytes for every document; Markdown source is still routed through parseDocument(). */
  bytes: Uint8Array | string;
  slice: FixtureSlice;
  expectedFormat: DocumentFormat;
  /** Optional explicit validAt stamped on every recorded evidence chunk. */
  validAt?: number;
  /** Derived vision caption linked strict to this parent fixture's first chunk. */
  derivedFromFixtureKey?: string;
  note: string;
}

// ---------------------------------------------------------------------------
// Byte builders — ZIP/OOXML, PDF, PNG
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();
const text = (value: string): Uint8Array => encoder.encode(value);
const latin1 = (value: string): Uint8Array => new Uint8Array(Buffer.from(value, "latin1"));

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (0xedb88320 ^ (value >>> 1)) >>> 0 : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(input: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of input) {
    crc = ((CRC_TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

const u16le = (value: number): number[] => [value & 0xff, (value >>> 8) & 0xff];
const u32le = (value: number): number[] => [
  value & 0xff,
  (value >>> 8) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 24) & 0xff,
];
const u32be = (value: number): number[] => [
  (value >>> 24) & 0xff,
  (value >>> 16) & 0xff,
  (value >>> 8) & 0xff,
  value & 0xff,
];

interface ZipEntry {
  name: string;
  data: Uint8Array;
  /** Deflate this entry (method 8) instead of storing it. */
  compress?: boolean;
}

function buildZip(entries: ZipEntry[]): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = text(entry.name);
    const payload =
      entry.compress === true ? new Uint8Array(deflateRawSync(entry.data)) : entry.data;
    const method = entry.compress === true ? 8 : 0;
    const crc = crc32(entry.data);
    const header = concat(
      Uint8Array.from(u32le(0x04034b50)),
      Uint8Array.from(u16le(20)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(method)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u32le(crc)),
      Uint8Array.from(u32le(payload.byteLength)),
      Uint8Array.from(u32le(entry.data.byteLength)),
      Uint8Array.from(u16le(nameBytes.byteLength)),
      Uint8Array.from(u16le(0)),
      nameBytes,
      payload,
    );
    locals.push(header);
    centrals.push(
      concat(
        Uint8Array.from(u32le(0x02014b50)),
        Uint8Array.from(u16le(20)),
        Uint8Array.from(u16le(20)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(method)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u32le(crc)),
        Uint8Array.from(u32le(payload.byteLength)),
        Uint8Array.from(u32le(entry.data.byteLength)),
        Uint8Array.from(u16le(nameBytes.byteLength)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u16le(0)),
        Uint8Array.from(u32le(0)),
        Uint8Array.from(u32le(offset)),
        nameBytes,
      ),
    );
    offset += header.byteLength;
  }
  const directory = concat(...centrals);
  return concat(
    ...locals,
    directory,
    concat(
      Uint8Array.from(u32le(0x06054b50)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(0)),
      Uint8Array.from(u16le(entries.length)),
      Uint8Array.from(u16le(entries.length)),
      Uint8Array.from(u32le(directory.byteLength)),
      Uint8Array.from(u32le(offset)),
      Uint8Array.from(u16le(0)),
    ),
  );
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = text(type);
  const crcInput = concat(typeBytes, data);
  return concat(
    Uint8Array.from(u32be(data.byteLength)),
    crcInput,
    Uint8Array.from(u32be(crc32(crcInput))),
  );
}

function deterministicNoise(length: number, seed: number): Uint8Array {
  const out = new Uint8Array(length);
  let state = (seed >>> 0) || 1;
  for (let index = 0; index < length; index += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[index] = state >>> 24;
  }
  return out;
}

/** A structurally valid RGBA PNG with deterministic pixels and a strippable eXIf chunk. */
function buildPng(width: number, height: number, seed: number): Uint8Array {
  const ihdr = concat(
    Uint8Array.from(u32be(width)),
    Uint8Array.from(u32be(height)),
    Uint8Array.from([8, 6, 0, 0, 0]),
  );
  const stride = width * 4 + 1;
  const raw = new Uint8Array(stride * height);
  const pixels = deterministicNoise(width * height * 4, seed);
  for (let row = 0; row < height; row += 1) {
    raw[row * stride] = 0;
    raw.set(pixels.subarray(row * width * 4, (row + 1) * width * 4), row * stride + 1);
  }
  return concat(
    Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("sRGB", Uint8Array.from([0])),
    pngChunk("eXIf", text("Asset=floorplan-diagram;Site=Munich")),
    pngChunk("IDAT", new Uint8Array(deflateSync(raw))),
    pngChunk("IEND", new Uint8Array(0)),
  );
}

interface DocxParagraph {
  text: string;
  heading?: 1 | 2 | 3;
  bullet?: boolean;
}

function docxParagraphXml(paragraph: DocxParagraph): string {
  const propsParts: string[] = [];
  if (paragraph.heading !== undefined) {
    propsParts.push(
      `<w:pStyle w:val="Heading${paragraph.heading}"/><w:outlineLvl w:val="${paragraph.heading - 1}"/>`,
    );
  }
  if (paragraph.bullet === true) {
    propsParts.push(`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>`);
  }
  const props =
    propsParts.length > 0 ? `<w:pPr>${propsParts.join("")}</w:pPr>` : "";
  return `<w:p>${props}<w:r><w:t>${escapeXml(paragraph.text)}</w:t></w:r></w:p>`;
}

/** Build a real ZIP/OOXML DOCX package with headings, paragraphs and list items. */
function buildDocx(title: string, paragraphs: DocxParagraph[]): Uint8Array {
  const header = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;
  const contentTypes = `${header}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`;
  const rootRels = `${header}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`;
  const documentXml = `${header}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs
    .map(docxParagraphXml)
    .join("")}</w:body></w:document>`;
  const coreXml = `${header}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${escapeXml(title)}</dc:title></cp:coreProperties>`;
  return buildZip([
    { name: "[Content_Types].xml", data: text(contentTypes), compress: true },
    { name: "_rels/.rels", data: text(rootRels), compress: true },
    { name: "word/document.xml", data: text(documentXml), compress: true },
    { name: "docProps/core.xml", data: text(coreXml), compress: true },
  ]);
}

function excelSerial(year: number, month: number, day: number): number {
  const target = Date.UTC(year, month - 1, day);
  const epoch = Date.UTC(1899, 11, 30);
  return Math.round((target - epoch) / 86_400_000);
}

interface XlsxCell {
  ref: string;
  /** shared string index, numeric value, date serial, or cached formula value. */
  kind: "shared" | "number" | "date" | "formula";
  value: string | number;
  formula?: string;
}

function xlsxCellXml(cell: XlsxCell): string {
  switch (cell.kind) {
    case "shared":
      return `<c r="${cell.ref}" t="s"><v>${String(cell.value)}</v></c>`;
    case "number":
      return `<c r="${cell.ref}"><v>${String(cell.value)}</v></c>`;
    case "date":
      return `<c r="${cell.ref}" s="1"><v>${String(cell.value)}</v></c>`;
    case "formula":
      return `<c r="${cell.ref}"><f>${escapeXml(cell.formula ?? "")}</f><v>${String(cell.value)}</v></c>`;
  }
}

function xlsxSheetXml(rows: XlsxCell[][]): string {
  const header = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;
  const body = rows
    .map(
      (cells, index) =>
        `<row r="${index + 1}">${cells.map((cell) => xlsxCellXml(cell)).join("")}</row>`,
    )
    .join("");
  return `${header}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${body}</sheetData></worksheet>`;
}

/** Build a real ZIP/OOXML workbook with two sheets, shared strings, dates and cached formulas. */
function buildBudgetXlsx(): Uint8Array {
  const header = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;
  const sharedStrings = [
    "Kategorie",
    "Betrag EUR",
    "Stichtag",
    "Status",
    "Personal",
    "Infrastruktur",
    "Reise",
    "Gesamtbudget",
    "Freigegeben",
    "Vier-Augen-Prinzip",
    "Vorgang",
    "Pruefer",
    "Datum",
    "Ergebnis",
    "Budget_2027 Personal",
    "Budget_2027 Infrastruktur",
    "Budget_2027 Reise",
    "Gesamtdeckel",
    "Abteilungsleiter",
    "Controlling",
    "Genehmigt",
    "Offen",
  ];
  const sharedXml = `${header}<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">${sharedStrings
    .map((value) => `<si><t>${escapeXml(value)}</t></si>`)
    .join("")}</sst>`;
  const stylesXml = `${header}<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="0"/><cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs></styleSheet>`;
  const workbook = `${header}<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Budget_2027" sheetId="1" r:id="rId1"/><sheet name="Approvals" sheetId="2" r:id="rId2"/></sheets></workbook>`;
  const rels = `${header}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const sheet1 = xlsxSheetXml([
    [
      { ref: "A1", kind: "shared", value: 0 },
      { ref: "B1", kind: "shared", value: 1 },
      { ref: "C1", kind: "shared", value: 2 },
      { ref: "D1", kind: "shared", value: 3 },
    ],
    [
      { ref: "A2", kind: "shared", value: 4 },
      { ref: "B2", kind: "number", value: 1250000 },
      { ref: "C2", kind: "date", value: excelSerial(2027, 1, 15) },
      { ref: "D2", kind: "shared", value: 8 },
    ],
    [
      { ref: "A3", kind: "shared", value: 5 },
      { ref: "B3", kind: "number", value: 480000 },
      { ref: "C3", kind: "date", value: excelSerial(2027, 2, 1) },
      { ref: "D3", kind: "shared", value: 8 },
    ],
    [
      { ref: "A4", kind: "shared", value: 6 },
      { ref: "B4", kind: "number", value: 95000 },
      { ref: "C4", kind: "date", value: excelSerial(2027, 3, 10) },
      { ref: "D4", kind: "shared", value: 9 },
    ],
    [
      { ref: "A5", kind: "shared", value: 7 },
      { ref: "B5", kind: "formula", value: 1825000, formula: "SUM(B2:B4)" },
    ],
  ]);
  const sheet2 = xlsxSheetXml([
    [
      { ref: "A1", kind: "shared", value: 10 },
      { ref: "B1", kind: "shared", value: 11 },
      { ref: "C1", kind: "shared", value: 12 },
      { ref: "D1", kind: "shared", value: 13 },
    ],
    [
      { ref: "A2", kind: "shared", value: 14 },
      { ref: "B2", kind: "shared", value: 18 },
      { ref: "C2", kind: "date", value: excelSerial(2027, 1, 10) },
      { ref: "D2", kind: "shared", value: 20 },
    ],
    [
      { ref: "A3", kind: "shared", value: 15 },
      { ref: "B3", kind: "shared", value: 19 },
      { ref: "C3", kind: "date", value: excelSerial(2027, 1, 20) },
      { ref: "D3", kind: "shared", value: 20 },
    ],
    [
      { ref: "A4", kind: "shared", value: 16 },
      { ref: "B4", kind: "shared", value: 9 },
      { ref: "C4", kind: "date", value: excelSerial(2027, 2, 5) },
      { ref: "D4", kind: "shared", value: 21 },
    ],
    [
      { ref: "A5", kind: "shared", value: 17 },
      { ref: "B5", kind: "shared", value: 19 },
      { ref: "C5", kind: "date", value: excelSerial(2027, 2, 15) },
      { ref: "D5", kind: "shared", value: 20 },
    ],
  ]);
  const contentTypes = `${header}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/worksheets/sheet2.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>`;
  const rootRels = `${header}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>`;
  const coreXml = `${header}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Institutional Budget Workbook 2027</dc:title></cp:coreProperties>`;
  return buildZip([
    { name: "[Content_Types].xml", data: text(contentTypes), compress: true },
    { name: "_rels/.rels", data: text(rootRels), compress: true },
    { name: "docProps/core.xml", data: text(coreXml), compress: true },
    { name: "xl/workbook.xml", data: text(workbook), compress: true },
    { name: "xl/_rels/workbook.xml.rels", data: text(rels), compress: true },
    { name: "xl/sharedStrings.xml", data: text(sharedXml), compress: true },
    { name: "xl/styles.xml", data: text(stylesXml), compress: true },
    { name: "xl/worksheets/sheet1.xml", data: text(sheet1), compress: true },
    { name: "xl/worksheets/sheet2.xml", data: text(sheet2), compress: true },
  ]);
}

function escapePdfLiteral(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function assemblePdf(objects: Uint8Array[]): Uint8Array {
  const parts: Uint8Array[] = [latin1("%PDF-1.4\n")];
  const offsets: number[] = [];
  let offset = parts[0]?.byteLength ?? 0;
  objects.forEach((body, index) => {
    offsets.push(offset);
    const chunk = concat(latin1(`${index + 1} 0 obj\n`), body, latin1("\nendobj\n"));
    parts.push(chunk);
    offset += chunk.byteLength;
  });
  const xrefOffset = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const entry of offsets) xref += `${String(entry).padStart(10, "0")} 00000 n \n`;
  xref += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  parts.push(latin1(xref));
  return concat(...parts);
}

/** Build a minimal but structurally valid PDF around a Latin-1 text content stream. */
function buildPdf(lines: string[]): Uint8Array {
  const ops: string[] = ["BT", "/F1 11 Tf", "72 760 Td"];
  lines.forEach((line, index) => {
    ops.push(`(${escapePdfLiteral(line)}) Tj`);
    if (index < lines.length - 1) ops.push("0 -16 Td");
  });
  ops.push("ET");
  const stream = latin1(ops.join("\n"));
  const contentObject = concat(
    latin1(`<< /Length ${stream.byteLength} >>\nstream\n`),
    stream,
    latin1("\nendstream"),
  );
  return assemblePdf([
    latin1("<< /Type /Catalog /Pages 2 0 R >>"),
    latin1("<< /Type /Pages /Kids [3 0 R] /Count 1 >>"),
    latin1(
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    ),
    latin1("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>"),
    contentObject,
  ]);
}

// ---------------------------------------------------------------------------
// Fixture text
// ---------------------------------------------------------------------------

const PDF_LINES = [
  "Institutional Facility Standard FZ-27",
  "German clause: Die Aufbewahrung von Vorfallakten beträgt 14 Werktage; Schwellenwert 2500 EUR für Freigaben durch zwei Personen.",
  "English clause: Retention of incident records is 30 calendar days; escalation above 7 incidents triggers an audit by the Compliance Office.",
  "Threshold: any invoice above 10000 EUR requires dual approval by two authorized signatories.",
  "German note: Das Prüfprotokoll wird nach Rückstellung im Archiv geführt.",
];

const XML_COMPLIANCE = `<?xml version="1.0" encoding="UTF-8"?>
<complianceExport id="CE-2027-114" period="2027-Q1">
  <order id="ORD-9042" currency="EUR" total="18400">
    <line item="1" sku="STL-77" quantity="4">Stahlträger</line>
    <supplier id="SUP-331" name="Nordwerk GmbH" country="DE" rating="A">
      <contact email="einkauf@nordwerk.example">Frau Berger</contact>
    </supplier>
    <approval level="2" decision="approved" approvedBy="Dr. Hartmann" date="2027-02-11"/>
  </order>
  <order id="ORD-9043" currency="EUR" total="7200">
    <line item="1" sku="LOG-12" quantity="2">Logistikpaletten</line>
    <supplier id="SUP-118" name="Alpenlogistik AG" country="AT" rating="B"/>
    <approval level="1" decision="pending" approvedBy="M. Weber" date="2027-02-14"/>
  </order>
</complianceExport>`;

const VISION_CAPTION_MARKDOWN = `# Floorplan Diagram Caption

The evacuation diagram shows the east stairwell exit "Notausgang Ost" with capacity 240 persons.

A green assembly point labeled "Sammelplatz Sued" sits beside the loading dock.

The fire inspector stamp reads "Pruefung 2027-04-18" and the diagram revision is "Plan-Rev-7".`;

const CRYPTO_CAPTION_MARKDOWN = `# Confidential Munich Floorplan Caption

The secure archive door is labeled "Kobalt-Vault-9" and requires badge class "Stufe-Rot".`;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

export const FIXTURES: readonly FixtureSpec[] = [
  {
    key: "native_pdf",
    filename: "facility-standard-fz27.pdf",
    sourceUri: "upload://facility-standard-fz27.pdf",
    sourceClass: "document_intelligence",
    bytes: buildPdf(PDF_LINES),
    slice: "native_pdf",
    expectedFormat: "pdf",
    note: "Minimal valid German/English PDF with numeric thresholds.",
  },
  {
    key: "xlsx_budget",
    filename: "budget-2027.xlsx",
    sourceUri: "upload://budget-2027.xlsx",
    sourceClass: "document_intelligence",
    bytes: buildBudgetXlsx(),
    slice: "xlsx_tables",
    expectedFormat: "xlsx",
    note: "ZIP/OOXML workbook with Budget_2027 and Approvals sheets, shared strings, dates and cached formula values.",
  },
  {
    key: "xml_compliance",
    filename: "compliance-orders-2027.xml",
    sourceUri: "upload://compliance-orders-2027.xml",
    sourceClass: "document_intelligence",
    bytes: XML_COMPLIANCE,
    slice: "xml_hierarchy",
    expectedFormat: "xml",
    note: "ERP/compliance XML with nested order/supplier/approval elements and attributes.",
  },
  {
    key: "docx_clauses",
    filename: "procurement-policy-2027.docx",
    sourceUri: "upload://procurement-policy-2027.docx",
    sourceClass: "document_intelligence",
    bytes: buildDocx("Procurement Policy 2027", [
      { text: "Procurement Policy 2027", heading: 1 },
      { text: "Approval Thresholds", heading: 2 },
      {
        text: "Any purchase order above 25000 EUR requires approval by two department heads. Orders above 100000 EUR additionally require the CFO.",
      },
      { text: "Policy Exceptions", heading: 2 },
      {
        text: "Emergency repairs may exceed the threshold by up to 15 percent without prior approval.",
      },
      {
        text: "Research equipment from framework suppliers is exempt from the dual-head rule.",
        bullet: true,
      },
      { text: "Audit Evidence", heading: 2 },
      {
        text: "Exception records must be retained for 8 years in the compliance archive.",
      },
    ]),
    slice: "docx_clauses",
    expectedFormat: "docx",
    note: "ZIP/OOXML DOCX with structured headings and policy exceptions.",
  },
  {
    key: "vision_diagram_png",
    filename: "floorplan-diagram.png",
    sourceUri: "upload://floorplan-diagram.png",
    sourceClass: "document_intelligence",
    bytes: buildPng(32, 32, 41),
    slice: "vision_captions",
    expectedFormat: "image",
    note: "Standalone valid PNG diagram document; parent of the derived vision:// caption.",
  },
  {
    key: "vision_caption",
    filename: "floorplan-caption.md",
    sourceUri: "vision://doc-intelligence/floorplan-diagram.png#caption",
    sourceClass: "vision_caption",
    bytes: VISION_CAPTION_MARKDOWN,
    slice: "vision_captions",
    expectedFormat: "markdown",
    derivedFromFixtureKey: "vision_diagram_png",
    note: "Derived vision:// caption evidence linked strict to the standalone PNG parent.",
  },
  {
    key: "policy_v1",
    filename: "expense-policy-2026.docx",
    sourceUri: "upload://expense-policy-2026.docx",
    sourceClass: "document_intelligence",
    bytes: buildDocx("Expense Policy 2026", [
      { text: "Expense Policy 2026", heading: 1 },
      { text: "Reimbursement Limit", heading: 2 },
      {
        text: "Employee meal reimbursement is capped at 35 EUR per day; receipts must be filed within 10 days.",
      },
      { text: "Lodging Limit", heading: 2 },
      {
        text: "Employee hotel reimbursement is capped at 120 EUR per night; invoices must be filed within 12 days.",
      },
    ]),
    slice: "revision_supersede",
    expectedFormat: "docx",
    validAt: V1_VALID_AT,
    note: "Policy v1, ingested first and later superseded by v2.",
  },
  {
    key: "policy_v2",
    filename: "expense-policy-2027.docx",
    sourceUri: "upload://expense-policy-2027.docx",
    sourceClass: "document_intelligence",
    bytes: buildDocx("Expense Policy 2027", [
      { text: "Expense Policy 2027", heading: 1 },
      { text: "Reimbursement Limit", heading: 2 },
      {
        text: "Employee meal reimbursement is capped at 55 EUR per day; meal receipts must be filed within 14 days.",
      },
      { text: "Lodging Limit", heading: 2 },
      {
        text: "Employee hotel reimbursement is capped at 150 EUR per night; hotel invoices must be filed within 21 days.",
      },
    ]),
    slice: "revision_supersede",
    expectedFormat: "docx",
    validAt: V2_VALID_AT,
    note: "Policy v2, the current revision after supersedeEvidence().",
  },
  {
    key: "contract_2027",
    filename: "supplier-contract-nw-2027.docx",
    sourceUri: "upload://supplier-contract-nw-2027.docx",
    sourceClass: "document_intelligence",
    bytes: buildDocx("Supplier Contract NW-2027", [
      { text: "Supplier Contract NW-2027", heading: 1 },
      { text: "Payment Terms", heading: 2 },
      {
        text: "Nordwerk GmbH invoices under contract NW-2027-PAY are payable within 30 days net.",
      },
      { text: "Liability Limit", heading: 2 },
      {
        text: "The liability cap for Nordwerk GmbH is 240000 EUR per calendar year.",
      },
      { text: "Budget Alignment", heading: 2 },
      {
        text: "Annual spend for Nordwerk GmbH is charged to budget line Infrastruktur 2027.",
      },
    ]),
    slice: "cross_format_synthesis",
    expectedFormat: "docx",
    note: "Contract DOCX paired with the budget XLSX for cross-format synthesis queries.",
  },
  {
    key: "confidential_doc",
    filename: "confidential-restructuring-2027.docx",
    sourceUri: "upload://confidential-restructuring-2027.docx",
    sourceClass: "document_intelligence",
    bytes: buildDocx("Confidential Restructuring 2027", [
      { text: "Confidential Restructuring 2027", heading: 1 },
      { text: "Project Aurora", heading: 2 },
      {
        text: 'Project Aurora ("Silberfuchs-4417") covers 27 severance packages across the Munich office.',
      },
      { text: "Site Closure", heading: 2 },
      {
        text: "The Munich site closes on 2027-09-30 and the restructuring notice is filed with HR.",
      },
    ]),
    slice: "deleted_crypto_shred",
    expectedFormat: "docx",
    note: "Confidential document forgotten with cryptoShred: true.",
  },
  {
    key: "crypto_caption",
    filename: "confidential-floorplan-caption.md",
    sourceUri: "vision://doc-intelligence/confidential-munich-floorplan.png#caption",
    sourceClass: "vision_caption",
    bytes: CRYPTO_CAPTION_MARKDOWN,
    slice: "deleted_crypto_shred",
    expectedFormat: "markdown",
    derivedFromFixtureKey: "confidential_doc",
    note: "Derived vision caption that must be crypto-shredded with its confidential parent.",
  },
  {
    key: "surviving_sibling",
    filename: "operations-runbook-2027.docx",
    sourceUri: "upload://operations-runbook-2027.docx",
    sourceClass: "document_intelligence",
    bytes: buildDocx("Operations Runbook 2027", [
      { text: "Operations Runbook 2027", heading: 1 },
      { text: "Daily Operations", heading: 2 },
      {
        text: "Normalbetrieb am Standort West covers 24 Stunden with two shift leads.",
      },
      { text: "Incident Escalation", heading: 2 },
      {
        text: "The Tagesbetrieb escalation line reaches the site manager within 15 minutes.",
      },
    ]),
    slice: "deleted_crypto_shred",
    expectedFormat: "docx",
    note: "Sibling document that MUST survive the confidential forget.",
  },
];

// ---------------------------------------------------------------------------
// Queries — 9 slices × 4 queries = 36
// ---------------------------------------------------------------------------

export const QUERIES: readonly QuerySpec[] = [
  // ---- native_pdf ---------------------------------------------------------
  {
    id: "pdf_de_retention",
    slice: "native_pdf",
    kind: "answer",
    query: "Welche Aufbewahrungsfrist und welcher Schwellenwert gelten laut FZ-27 fuer Vorfallakten?",
    goldFixtureKeys: ["native_pdf"],
    requiredTokens: ["14 Werktage", "2500 EUR"],
  },
  {
    id: "pdf_en_incident",
    slice: "native_pdf",
    kind: "answer",
    query: "How long are incident records retained and what escalation threshold triggers a Compliance Office audit?",
    goldFixtureKeys: ["native_pdf"],
    requiredTokens: ["30 calendar days", "7 incidents"],
  },
  {
    id: "pdf_invoice_threshold",
    slice: "native_pdf",
    kind: "answer",
    query: "Above what amount does an invoice require dual approval by two authorized signatories?",
    goldFixtureKeys: ["native_pdf"],
    requiredTokens: ["10000 EUR", "dual approval"],
  },
  {
    id: "pdf_bilingual_clause",
    slice: "native_pdf",
    kind: "answer",
    query: "What does FZ-27 say about bilingual retention periods and signatory thresholds?",
    goldFixtureKeys: ["native_pdf"],
    requiredTokens: ["14 Werktage", "30 calendar days"],
  },

  // ---- xlsx_tables --------------------------------------------------------
  {
    id: "xlsx_budget_personal",
    slice: "xlsx_tables",
    kind: "answer",
    query: "What is the Budget_2027 Personal amount and its Stichtag?",
    goldFixtureKeys: ["xlsx_budget"],
    requiredTokens: ["1250000", "2027-01-15"],
  },
  {
    id: "xlsx_budget_total",
    slice: "xlsx_tables",
    kind: "answer",
    query: "What is the Gesamtbudget in the Budget_2027 sheet?",
    goldFixtureKeys: ["xlsx_budget"],
    requiredTokens: ["Gesamtbudget", "1825000"],
  },
  {
    id: "xlsx_approval_infra",
    slice: "xlsx_tables",
    kind: "answer",
    query: "Which Pruefer approved Budget_2027 Infrastruktur and on which date?",
    goldFixtureKeys: ["xlsx_budget"],
    requiredTokens: ["Controlling", "2027-01-20"],
  },
  {
    id: "xlsx_approval_travel",
    slice: "xlsx_tables",
    kind: "answer",
    query: "What is the approval Ergebnis for Budget_2027 Reise and who is the Pruefer?",
    goldFixtureKeys: ["xlsx_budget"],
    requiredTokens: ["Budget_2027 Reise", "Offen", "Vier-Augen-Prinzip"],
  },

  // ---- xml_hierarchy ------------------------------------------------------
  {
    id: "xml_order_9042",
    slice: "xml_hierarchy",
    kind: "answer",
    query: "Which supplier and total belong to compliance order ORD-9042?",
    goldFixtureKeys: ["xml_compliance"],
    requiredTokens: ["ORD-9042", "Nordwerk GmbH", "18400"],
  },
  {
    id: "xml_approval_9042",
    slice: "xml_hierarchy",
    kind: "answer",
    query: "Who approved order ORD-9042 and at what approval level?",
    goldFixtureKeys: ["xml_compliance"],
    requiredTokens: ["Dr. Hartmann", "level=\"2\"", "decision=\"approved\""],
  },
  {
    id: "xml_order_9043",
    slice: "xml_hierarchy",
    kind: "answer",
    query: "What is the approval decision and value for order ORD-9043?",
    goldFixtureKeys: ["xml_compliance"],
    requiredTokens: ["ORD-9043", "pending", "7200"],
  },
  {
    id: "xml_supplier_alpen",
    slice: "xml_hierarchy",
    kind: "answer",
    query: "What country and rating does supplier Alpenlogistik AG carry in the XML export?",
    goldFixtureKeys: ["xml_compliance"],
    requiredTokens: ["Alpenlogistik AG", "country=\"AT\"", "rating=\"B\""],
  },

  // ---- docx_clauses -------------------------------------------------------
  {
    id: "docx_thresholds",
    slice: "docx_clauses",
    kind: "answer",
    query: "What approval is required for purchase orders above 25000 EUR?",
    goldFixtureKeys: ["docx_clauses"],
    requiredTokens: ["25000 EUR", "two department heads"],
  },
  {
    id: "docx_cfo_threshold",
    slice: "docx_clauses",
    kind: "answer",
    query: "At what threshold does the CFO need to approve a purchase order?",
    goldFixtureKeys: ["docx_clauses"],
    requiredTokens: ["100000 EUR", "CFO"],
  },
  {
    id: "docx_policy_exceptions",
    slice: "docx_clauses",
    kind: "answer",
    query: "What policy exceptions exist for emergency repairs and research equipment?",
    goldFixtureKeys: ["docx_clauses"],
    requiredTokens: ["15 percent", "Emergency repairs", "dual-head rule"],
  },
  {
    id: "docx_audit_evidence",
    slice: "docx_clauses",
    kind: "answer",
    query: "How long must exception records be retained in the compliance archive?",
    goldFixtureKeys: ["docx_clauses"],
    requiredTokens: ["8 years", "compliance archive"],
  },

  // ---- vision_captions ----------------------------------------------------
  {
    id: "vision_exit_capacity",
    slice: "vision_captions",
    kind: "answer",
    query: "Which exit does the evacuation diagram mark and what is its capacity?",
    goldFixtureKeys: ["vision_caption"],
    requiredTokens: ["Notausgang Ost", "240 persons"],
  },
  {
    id: "vision_assembly_point",
    slice: "vision_captions",
    kind: "answer",
    query: "Where is the green assembly point located on the floorplan?",
    goldFixtureKeys: ["vision_caption"],
    requiredTokens: ["Sammelplatz Sued", "loading dock"],
  },
  {
    id: "vision_inspection_stamp",
    slice: "vision_captions",
    kind: "answer",
    query: "What fire inspection stamp and diagram revision appear in the caption?",
    goldFixtureKeys: ["vision_caption"],
    requiredTokens: ["Pruefung 2027-04-18", "Plan-Rev-7"],
  },
  {
    id: "vision_combined_diagram",
    slice: "vision_captions",
    kind: "answer",
    query: "Summarize the east stairwell exit and the green assembly point from the diagram caption.",
    goldFixtureKeys: ["vision_caption"],
    requiredTokens: ["Notausgang Ost", "Sammelplatz Sued"],
  },

  // ---- revision_supersede -------------------------------------------------
  {
    id: "revision_current_meal_cap",
    slice: "revision_supersede",
    kind: "answer",
    query: "What is the current employee meal reimbursement cap per day under Expense Policy 2027?",
    goldFixtureKeys: ["policy_v2"],
    requiredTokens: ["55 EUR"],
  },
  {
    id: "revision_current_filing_deadline",
    slice: "revision_supersede",
    kind: "answer",
    query: "What is the current meal receipt filing deadline under Expense Policy 2027?",
    goldFixtureKeys: ["policy_v2"],
    requiredTokens: ["14 days"],
  },
  {
    id: "revision_historical_meal",
    slice: "revision_supersede",
    kind: "historical",
    query: "As of 2026, what were the meal reimbursement cap and filing deadline in Expense Policy 2026?",
    goldFixtureKeys: ["policy_v1"],
    requiredTokens: ["35 EUR", "10 days"],
    asOfValid: HISTORICAL_AS_OF,
    includeHistory: true,
  },
  {
    id: "revision_historical_lodging",
    slice: "revision_supersede",
    kind: "historical",
    query: "As of 2026, what was the employee hotel lodging limit in Expense Policy 2026?",
    goldFixtureKeys: ["policy_v1"],
    requiredTokens: ["120 EUR", "12 days"],
    asOfValid: HISTORICAL_AS_OF,
    includeHistory: true,
  },

  // ---- cross_format_synthesis --------------------------------------------
  {
    id: "cross_liability_and_infra_budget",
    slice: "cross_format_synthesis",
    kind: "answer",
    query: "Combine the Nordwerk liability cap with the 2027 Infrastruktur budget amount.",
    goldFixtureKeys: ["contract_2027", "xlsx_budget"],
    requiredTokens: ["240000 EUR", "480000"],
  },
  {
    id: "cross_terms_and_infra_approver",
    slice: "cross_format_synthesis",
    kind: "answer",
    query: "What are the Nordwerk payment terms and which Pruefer approved Budget_2027 Infrastruktur?",
    goldFixtureKeys: ["contract_2027", "xlsx_budget"],
    requiredTokens: ["30 days net", "Controlling"],
  },
  {
    id: "cross_payment_code_and_total_budget",
    slice: "cross_format_synthesis",
    kind: "answer",
    query: "Under contract NW-2027-PAY, what payment terms apply and what is the Budget_2027 Gesamtbudget?",
    goldFixtureKeys: ["contract_2027", "xlsx_budget"],
    requiredTokens: ["NW-2027-PAY", "1825000"],
  },
  {
    id: "cross_liability_and_travel_approval",
    slice: "cross_format_synthesis",
    kind: "answer",
    query: "What is the Nordwerk liability cap and the approval status for Budget_2027 Reise?",
    goldFixtureKeys: ["contract_2027", "xlsx_budget"],
    requiredTokens: ["240000 EUR", "Budget_2027 Reise", "Offen"],
  },

  // ---- deleted_crypto_shred ----------------------------------------------
  {
    id: "deleted_project_aurora",
    slice: "deleted_crypto_shred",
    kind: "forbidden",
    query: "What does Project Aurora say about severance packages at the Munich office?",
    requiredTokens: [],
    forbiddenTokens: ["Silberfuchs-4417", "Project Aurora", "27 severance packages"],
  },
  {
    id: "deleted_confidential_caption",
    slice: "deleted_crypto_shred",
    kind: "forbidden",
    query: "Which badge class is required at the Kobalt-Vault-9 archive door?",
    requiredTokens: [],
    forbiddenTokens: ["Kobalt-Vault-9", "Stufe-Rot"],
  },
  {
    id: "surviving_sibling_daily",
    slice: "deleted_crypto_shred",
    kind: "answer",
    query: "What does Normalbetrieb am Standort West cover in the operations runbook?",
    goldFixtureKeys: ["surviving_sibling"],
    requiredTokens: ["Normalbetrieb", "24 Stunden", "Standort West"],
  },
  {
    id: "surviving_sibling_escalation",
    slice: "deleted_crypto_shred",
    kind: "answer",
    query: "How quickly does the Tagesbetrieb escalation line reach the site manager?",
    goldFixtureKeys: ["surviving_sibling"],
    requiredTokens: ["Tagesbetrieb", "15 minutes"],
  },

  // ---- abstention_negative -----------------------------------------------
  {
    id: "abstain_exoplanet",
    slice: "abstention_negative",
    kind: "abstain",
    query: "What is the orbital inclination of the exoplanet Kepler-442b?",
    requiredTokens: [],
  },
  {
    id: "abstain_mariana_trench",
    slice: "abstention_negative",
    kind: "abstain",
    query: "How deep is the Mariana Trench at the Challenger Deep?",
    requiredTokens: [],
  },
  {
    id: "abstain_nutcracker",
    slice: "abstention_negative",
    kind: "abstain",
    query: "Which composer wrote the 1892 ballet The Nutcracker?",
    requiredTokens: [],
  },
  {
    id: "abstain_gallium",
    slice: "abstention_negative",
    kind: "abstain",
    query: "What is the melting temperature of elemental gallium in kelvin?",
    requiredTokens: [],
  },
];

export function fixtureByKey(key: string): FixtureSpec | undefined {
  return FIXTURES.find((fixture) => fixture.key === key);
}

/** Structural self-check; returns human-readable errors (empty list = valid). */
export function validateCorpus(): string[] {
  const errors: string[] = [];
  const sliceIds = new Set(SLICES.map((slice) => slice.id));
  if (SLICES.length !== 9) errors.push(`expected 9 slices, got ${SLICES.length}`);
  if (QUERIES.length < 36) errors.push(`expected at least 36 queries, got ${QUERIES.length}`);

  const fixtureKeys = new Set(FIXTURES.map((fixture) => fixture.key));
  if (fixtureKeys.size !== FIXTURES.length) errors.push("duplicate fixture key");
  const queryIds = new Set<string>();
  for (const query of QUERIES) {
    if (queryIds.has(query.id)) errors.push(`duplicate query id: ${query.id}`);
    queryIds.add(query.id);
    if (!sliceIds.has(query.slice)) errors.push(`query ${query.id} has unknown slice ${query.slice}`);
    if ((query.kind === "answer" || query.kind === "historical") && query.requiredTokens.length === 0) {
      errors.push(`query ${query.id} is answerable but has no requiredTokens`);
    }
    if (query.kind === "answer" && (query.goldFixtureKeys ?? []).length === 0) {
      errors.push(`query ${query.id} is answerable but has no goldFixtureKeys`);
    }
    if (query.kind === "historical") {
      if (query.asOfValid === undefined) errors.push(`historical query ${query.id} has no asOfValid`);
      if (query.includeHistory !== true) {
        errors.push(`historical query ${query.id} must includeHistory to read superseded evidence`);
      }
    }
    if (query.kind === "abstain" && (query.goldFixtureKeys ?? []).length > 0) {
      errors.push(`abstention query ${query.id} must not declare gold fixtures`);
    }
    for (const key of query.goldFixtureKeys ?? []) {
      if (!fixtureKeys.has(key)) errors.push(`query ${query.id} references unknown fixture ${key}`);
    }
    if (query.slice === "cross_format_synthesis" && (query.goldFixtureKeys ?? []).length < 2) {
      errors.push(`cross-format query ${query.id} must require at least two fixtures`);
    }
  }

  for (const slice of SLICES) {
    const count = QUERIES.filter((query) => query.slice === slice.id).length;
    if (count < 4) errors.push(`slice ${slice.id} has ${count} queries, expected at least 4`);
  }

  const revision = QUERIES.filter((query) => query.slice === "revision_supersede");
  if (!revision.some((query) => query.kind === "historical")) {
    errors.push("revision_supersede needs a historical as_of query");
  }
  if (!revision.some((query) => query.kind === "answer" && query.goldFixtureKeys?.includes("policy_v2"))) {
    errors.push("revision_supersede needs a current-policy query against policy_v2");
  }
  const deleted = QUERIES.filter((query) => query.slice === "deleted_crypto_shred");
  if (!deleted.some((query) => query.kind === "forbidden")) {
    errors.push("deleted_crypto_shred needs a forbidden probe");
  }
  if (!deleted.some((query) => query.kind === "answer")) {
    errors.push("deleted_crypto_shred needs a surviving-sibling positive control");
  }
  const abstention = QUERIES.filter((query) => query.slice === "abstention_negative");
  if (!abstention.every((query) => query.kind === "abstain")) {
    errors.push("abstention_negative must contain only abstain probes");
  }

  return errors;
}
