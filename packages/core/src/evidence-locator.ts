/**
 * Structured evidence locators.
 *
 * Institutional evidence is not just a document blob: a citation has to say
 * *where* inside the source the claim lives — a PDF page and clause, a
 * spreadsheet sheet and cell, a Markdown section and line range, an XML
 * hierarchy path, or a vision model's derived caption anchored to its parent
 * image. This module is a pure, deterministic, zero-dependency coordinate
 * layer:
 *
 *  - {@link extractEvidenceLocator} derives the best available coordinates
 *    from Cortex's parser/chunker metadata and structured Markdown markers
 *    (`## Page N`, `## <sheet>` + GFM table, `headingPath`/`startLine`/`endLine`,
 *    `vision://` metadata, XML hierarchy headings).
 *  - {@link verifyEvidenceLocator} independently re-checks every claimed
 *    coordinate against the stored evidence record (`content`, `contentHash`,
 *    `sourceUri`, `metadata`) and returns stable machine-readable reason codes
 *    on any mismatch — a fabricated page, section, sheet, line span or image
 *    hash never verifies.
 *  - {@link formatEvidenceLocator} renders a compact, deterministic,
 *    credential-free citation label for operators and agents.
 *
 * Vision evidence is always marked `derivedCaption: true`: a model-generated
 * caption must never be presented as verbatim source text.
 */

/** The exact kind of source coordinate a locator points at. */
export type EvidenceLocatorKind =
  | "page"
  | "section"
  | "lines"
  | "table_cell"
  | "xml_path"
  | "image"
  | "document";

/** Revision-aware verification state for a locator. */
export type EvidenceLocatorRevisionStatus =
  | "verified_same_revision"
  | "reanchored"
  | "value_changed"
  | "moved"
  | "removed"
  | "source_missing";

const EVIDENCE_LOCATOR_REVISION_STATUSES: readonly EvidenceLocatorRevisionStatus[] = [
  "verified_same_revision",
  "reanchored",
  "value_changed",
  "moved",
  "removed",
  "source_missing",
];

/**
 * A verified-where-possible coordinate for one piece of evidence.
 *
 * Every field is optional except `kind`; a locator only claims the
 * coordinates it actually has. `derivedCaption` is explicitly `true` on
 * vision-derived image evidence.
 */
export interface EvidenceLocator {
  kind: EvidenceLocatorKind;
  sourceUri?: string;
  contentHash?: string;
  /** Immutable source revision (content digest or revision hash) of the evidence. */
  revision?: string;
  /** Optional revision-aware verification status. */
  revisionStatus?: EvidenceLocatorRevisionStatus;
  /** 1-based PDF/OCR page number. */
  page?: number;
  /** 1-based last page when a chunk spans multiple pages. */
  pageEnd?: number;
  /** Heading hierarchy from the document root, e.g. `["Security", "Approvals"]`. */
  headingPath?: string[];
  /** Section / clause label, e.g. `"8.2"` or `"Approvals"`. */
  section?: string;
  /** 1-based first line of the evidence span. */
  startLine?: number;
  /** 1-based last line of the evidence span. */
  endLine?: number;
  /** Spreadsheet sheet name, e.g. `"Forecast 2027"`. */
  sheet?: string;
  /** 1-based table row. */
  row?: number;
  /** 1-based numeric table column when the source uses row/col tuples. */
  col?: number;
  /** Column letter (`"D"`) or header name. */
  column?: string;
  /** Cell reference (`"D38"`) or rectangular range (`"B4:D12"`). */
  cellRange?: string;
  /** Column header for the table cell. */
  header?: string;
  /** Header hierarchy for nested/multi-level table headers. */
  headerPath?: string[];
  /** Exact cell text value as extracted from the source. */
  value?: string;
  /** Cell bounding box in source page coordinates. */
  bbox?: EvidenceLocatorBBox;
  /** Zero-based index of the table within the source document. */
  tableIndex?: number;
  /** XML hierarchy path, e.g. `/erp/order[@id='ORD-7781']`. */
  xmlPath?: string;
  /** Parent document URI for a derived multimodal evidence record. */
  parentSourceUri?: string;
  /** Parent evidence record id for a derived multimodal record. */
  parentEvidenceId?: string;
  /** SHA-256 of the source image bytes. */
  imageSha256?: string;
  /** Media file name / part name, e.g. `slide4.png`. */
  mediaName?: string;
  /** True for `vision://` captions generated from an image. */
  derivedCaption?: boolean;
  validAt?: number;
  recordedAt?: number;
}

/** Axis-aligned page coordinate box for a table cell or figure. */
export interface EvidenceLocatorBBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Input accepted by {@link extractEvidenceLocator}. */
export interface EvidenceLocatorInput {
  content: string;
  sourceUri?: string;
  sourceClass?: string;
  contentHash?: string;
  validAt?: number;
  recordedAt?: number;
  metadata?: Record<string, unknown>;
}

/** Evidence fields {@link verifyEvidenceLocator} checks against. */
export interface EvidenceLocatorEvidence {
  content?: string | null;
  contentHash?: string;
  sourceUri?: string;
  metadata?: Record<string, unknown>;
}

/** Result of {@link verifyEvidenceLocator}. */
export interface EvidenceLocatorVerification {
  verified: boolean;
  reasons: string[];
}

// ---------------------------------------------------------------------------
// Small pure readers
// ---------------------------------------------------------------------------

function readString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function readPositiveInt(value: unknown): number | undefined {
  let num: number;
  if (typeof value === "number") {
    num = value;
  } else if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    num = Number.parseInt(value.trim(), 10);
  } else {
    return undefined;
  }
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1) return undefined;
  return num;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function readFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    const text = readString(entry);
    if (text !== undefined) out.push(text);
  }
  return out.length > 0 ? out : undefined;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Remove 7-bit/8-bit ANSI escapes and C0/C1 control characters; collapse whitespace. */
function sanitizeText(value: string): string {
  return value
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, " ")
    .replace(/\u009b[0-9;?]*[ -/]*[@-~]/g, " ")
    .replace(/[\u0000-\u001F\u007F-\u009F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Markdown structure inspection (linear, anchored patterns only)
// ---------------------------------------------------------------------------

interface MarkdownHeading {
  level: number;
  title: string;
}

function parseMarkdownHeading(line: string): MarkdownHeading | undefined {
  const trimmed = line.trimStart();
  let level = 0;
  while (level < trimmed.length && level < 6 && trimmed[level] === "#") level += 1;
  if (level === 0) return undefined;
  const next = trimmed[level];
  if (next !== " " && next !== "\t") return undefined;
  let title = trimmed.slice(level).trim();
  const closing = /\s#+\s*$/.exec(title);
  if (closing !== null) title = title.slice(0, closing.index).trim();
  if (title.length === 0) return undefined;
  return { level, title };
}

const PAGE_TITLE_RE = /^page\s+(\d+)(?:\s+of\s+\d+)?$/i;

function parsePageTitle(title: string): number | undefined {
  const match = PAGE_TITLE_RE.exec(title.trim());
  if (match === null) return undefined;
  return readPositiveInt(match[1]);
}

function isGfmTableSeparator(line: string): boolean {
  let trimmed = line.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  let sawCell = false;
  for (const cell of trimmed.split("|")) {
    const content = cell.trim();
    if (content.length === 0) continue;
    sawCell = true;
    let body = content;
    if (body.startsWith(":")) body = body.slice(1);
    if (body.endsWith(":")) body = body.slice(0, -1);
    if (body.length < 3) return false;
    for (const ch of body) {
      if (ch !== "-") return false;
    }
  }
  return sawCell;
}

interface GfmTableInfo {
  /** Heading (or chunk breadcrumb) the table sits under, if any. */
  heading?: string;
  /** Trimmed header cell texts. */
  header: string[];
  /** All parsed rows in order (header row first, then body rows). */
  rows: string[][];
  /** Number of non-header body rows actually present. */
  dataRowCount: number;
  /** Header row plus body rows (1-based spreadsheet row bound). */
  totalRowCount: number;
  /** Widest row in cells (1-based spreadsheet column bound). */
  columnCount: number;
}

interface ContentInspection {
  headingTitles: string[];
  headingPaths: string[][];
  lastHeadingPath: string[];
  nonPageLastHeadingPath: string[];
  pages: number[];
  hasTable: boolean;
  tableHeading?: string;
  tables: GfmTableInfo[];
  breadcrumbPath?: string[];
}

function splitGfmTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|") && !trimmed.endsWith("\\|")) trimmed = trimmed.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < trimmed.length; index += 1) {
    const ch = trimmed[index] as string;
    if (ch === "\\" && trimmed[index + 1] === "|") {
      current += "\\|";
      index += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  cells.push(current.trim());
  return cells;
}

function detectBreadcrumb(lines: readonly string[]): string[] | undefined {
  const first = lines[0]?.trim() ?? "";
  if (first.length === 0) return undefined;
  if (parseMarkdownHeading(first) !== undefined) return undefined;
  if (!first.includes(" > ")) return undefined;
  if (lines.length > 1 && (lines[1] ?? "").trim().length !== 0) return undefined;
  if (/[.!?]$/.test(first)) return undefined;
  const segments = first.split(" > ").map((part) => part.trim()).filter((part) => part.length > 0);
  if (segments.length < 2) return undefined;
  if (segments.some((segment) => segment.length > 160)) return undefined;
  return segments;
}

function inspectContent(content: string): ContentInspection {
  const normalized = content.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const headingTitles: string[] = [];
  const headingPaths: string[][] = [];
  const pages: number[] = [];
  const tables: GfmTableInfo[] = [];
  const stack: MarkdownHeading[] = [];
  const nonPageStack: MarkdownHeading[] = [];
  const breadcrumbPath = detectBreadcrumb(lines);
  const breadcrumbHeading =
    breadcrumbPath !== undefined && breadcrumbPath.length > 0
      ? (breadcrumbPath[breadcrumbPath.length - 1] as string)
      : undefined;
  let tableHeading: string | undefined;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] as string;
    const heading = parseMarkdownHeading(line);
    if (heading !== undefined) {
      while (stack.length > 0 && (stack[stack.length - 1] as MarkdownHeading).level >= heading.level) {
        stack.pop();
      }
      stack.push(heading);
      headingTitles.push(heading.title);
      headingPaths.push(stack.map((frame) => frame.title));
      const pageNumber = parsePageTitle(heading.title);
      if (pageNumber !== undefined) {
        pages.push(pageNumber);
      } else {
        while (
          nonPageStack.length > 0 &&
          (nonPageStack[nonPageStack.length - 1] as MarkdownHeading).level >= heading.level
        ) {
          nonPageStack.pop();
        }
        nonPageStack.push(heading);
      }
      continue;
    }
    if (!line.trimStart().startsWith("|")) continue;
    const next = lines[index + 1];
    if (next === undefined || !isGfmTableSeparator(next)) continue;
    const header = splitGfmTableRow(line);
    const rows: string[][] = [header.slice()];
    let columnCount = header.length;
    let dataRowCount = 0;
    let cursor = index + 2;
    while (cursor < lines.length) {
      const rowLine = lines[cursor] as string;
      if (!rowLine.trimStart().startsWith("|")) break;
      const cells = splitGfmTableRow(rowLine);
      if (cells.some((cell) => cell.length > 0)) {
        dataRowCount += 1;
        rows.push(cells);
      }
      if (cells.length > columnCount) columnCount = cells.length;
      cursor += 1;
    }
    const top = nonPageStack[nonPageStack.length - 1];
    const headingForTable = top?.title ?? breadcrumbHeading;
    tables.push({
      ...(headingForTable !== undefined ? { heading: headingForTable } : {}),
      header,
      rows,
      dataRowCount,
      totalRowCount: 1 + dataRowCount,
      columnCount,
    });
    if (tableHeading === undefined) tableHeading = headingForTable;
    index = cursor - 1;
  }

  return {
    headingTitles,
    headingPaths,
    lastHeadingPath: stack.map((frame) => frame.title),
    nonPageLastHeadingPath: nonPageStack.map((frame) => frame.title),
    pages,
    hasTable: tables.length > 0,
    tables,
    ...(tableHeading !== undefined ? { tableHeading } : {}),
    ...(breadcrumbPath !== undefined ? { breadcrumbPath } : {}),
  };
}

// ---------------------------------------------------------------------------
// Spreadsheet cell coordinates
// ---------------------------------------------------------------------------

const CELL_RE = /^([A-Za-z]{1,3})(\d+)$/;
const CELL_RANGE_RE = /^([A-Za-z]{1,3}\d+):([A-Za-z]{1,3}\d+)$/;

function normalizeCellRange(raw: string): string | undefined {
  const compact = raw.replace(/\s+/g, "");
  const single = CELL_RE.exec(compact);
  if (single !== null) {
    const row = readPositiveInt(single[2]);
    if (row === undefined) return undefined;
    return `${(single[1] as string).toUpperCase()}${row}`;
  }
  const range = CELL_RANGE_RE.exec(compact);
  if (range !== null) {
    const startMatch = CELL_RE.exec(range[1] as string);
    const endMatch = CELL_RE.exec(range[2] as string);
    if (startMatch === null || endMatch === null) return undefined;
    if (readPositiveInt(startMatch[2]) === undefined || readPositiveInt(endMatch[2]) === undefined) {
      return undefined;
    }
    return `${(range[1] as string).toUpperCase()}:${(range[2] as string).toUpperCase()}`;
  }
  return undefined;
}

function normalizeColumn(raw: string): string | undefined {
  const cleaned = collapseWhitespace(raw);
  if (cleaned.length === 0) return undefined;
  if (/^[A-Za-z]{1,3}$/.test(cleaned)) return cleaned.toUpperCase();
  return cleaned;
}

interface CellCoordinates {
  cellRange?: string;
  row?: number;
  col?: number;
  column?: string;
}

interface TableCellMetadata {
  present: boolean;
  row?: number;
  col?: number;
  column?: string;
  cellRange?: string;
  header?: string;
  headerPath?: string[];
  value?: string;
  bbox?: EvidenceLocatorBBox;
  tableIndex?: number;
  page?: number;
  sheet?: string;
  headingPath?: string[];
}

function isRecordLike(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (isRecordLike(value)) return value;
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecordLike(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function readCellValueString(value: unknown): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  return undefined;
}

function readLocatorBBoxValue(value: unknown): EvidenceLocatorBBox | undefined {
  const parsed = asRecord(value);
  if (Array.isArray(value)) {
    if (value.length !== 4) return undefined;
    const x0 = readFiniteNumber(value[0]);
    const y0 = readFiniteNumber(value[1]);
    const x1 = readFiniteNumber(value[2]);
    const y1 = readFiniteNumber(value[3]);
    if (x0 === undefined || y0 === undefined || x1 === undefined || y1 === undefined) {
      return undefined;
    }
    const width = Math.abs(x1 - x0);
    const height = Math.abs(y1 - y0);
    if (width <= 0 || height <= 0) return undefined;
    return { x: Math.min(x0, x1), y: Math.min(y0, y1), width, height };
  }
  if (parsed === undefined) return undefined;
  const x = readFiniteNumber(parsed.x);
  const y = readFiniteNumber(parsed.y);
  const width = readFiniteNumber(parsed.width ?? parsed.w);
  const height = readFiniteNumber(parsed.height ?? parsed.h);
  if (x !== undefined && y !== undefined && width !== undefined && height !== undefined) {
    const absWidth = Math.abs(width);
    const absHeight = Math.abs(height);
    if (absWidth <= 0 || absHeight <= 0) return undefined;
    return { x: Math.min(x, x + width), y: Math.min(y, y + height), width: absWidth, height: absHeight };
  }
  const x0 = readFiniteNumber(parsed.x0 ?? parsed.left ?? parsed.l);
  const y0 = readFiniteNumber(parsed.y0 ?? parsed.top ?? parsed.t);
  const x1 = readFiniteNumber(parsed.x1 ?? parsed.right ?? parsed.r);
  const y1 = readFiniteNumber(parsed.y1 ?? parsed.bottom ?? parsed.b);
  if (x0 !== undefined && y0 !== undefined && x1 !== undefined && y1 !== undefined) {
    const absWidth = Math.abs(x1 - x0);
    const absHeight = Math.abs(y1 - y0);
    if (absWidth <= 0 || absHeight <= 0) return undefined;
    return { x: Math.min(x0, x1), y: Math.min(y0, y1), width: absWidth, height: absHeight };
  }
  return undefined;
}

function bboxesEqual(left: EvidenceLocatorBBox, right: EvidenceLocatorBBox): boolean {
  const epsilon = 1e-6;
  return (
    Math.abs(left.x - right.x) <= epsilon &&
    Math.abs(left.y - right.y) <= epsilon &&
    Math.abs(left.width - right.width) <= epsilon &&
    Math.abs(left.height - right.height) <= epsilon
  );
}

function readFirstString(
  sources: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): string | undefined {
  for (const source of sources) {
    if (source === undefined) continue;
    for (const key of keys) {
      const value = readString(source[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function readFirstPositiveInt(
  sources: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): number | undefined {
  for (const source of sources) {
    if (source === undefined) continue;
    for (const key of keys) {
      const value = readPositiveInt(source[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function readFirstNonNegativeInt(
  sources: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): number | undefined {
  for (const source of sources) {
    if (source === undefined) continue;
    for (const key of keys) {
      const raw = source[key];
      let num: number | undefined;
      if (typeof raw === "number") num = raw;
      else if (typeof raw === "string" && /^\d+$/.test(raw.trim())) num = Number.parseInt(raw.trim(), 10);
      if (num !== undefined && Number.isFinite(num) && Number.isInteger(num) && num >= 0) return num;
    }
  }
  return undefined;
}

function readFirstStringArray(
  sources: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): string[] | undefined {
  for (const source of sources) {
    if (source === undefined) continue;
    for (const key of keys) {
      const value = readStringArray(source[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function readFirstCellValue(
  sources: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): string | undefined {
  for (const source of sources) {
    if (source === undefined) continue;
    for (const key of keys) {
      const value = readCellValueString(source[key]);
      if (value !== undefined) return value;
    }
  }
  return undefined;
}

function readFirstBBox(
  sources: readonly (Record<string, unknown> | undefined)[],
  keys: readonly string[],
): EvidenceLocatorBBox | undefined {
  for (const source of sources) {
    if (source === undefined) continue;
    for (const key of keys) {
      const bbox = readLocatorBBoxValue(source[key]);
      if (bbox !== undefined) return bbox;
    }
  }
  return undefined;
}

function findTableCellRecord(metadata: Record<string, unknown>): Record<string, unknown> | undefined {
  for (const key of [
    "table_cell",
    "tableCell",
    "tableCellLocator",
    "table_cell_locator",
    "cellLocator",
  ]) {
    const record = asRecord(metadata[key]);
    if (record !== undefined) return record;
  }
  const tableRecord = asRecord(metadata.table);
  if (tableRecord !== undefined) {
    for (const key of ["table_cell", "tableCell", "cell"]) {
      const record = asRecord(tableRecord[key]);
      if (record !== undefined) return record;
    }
  }
  for (const key of ["structuredLocator", "locator"]) {
    const record = asRecord(metadata[key]);
    if (record !== undefined && readString(record.kind) === "table_cell") return record;
  }
  if (readString(metadata.kind) === "table_cell") return metadata;
  return undefined;
}

const TABLE_CELL_SIGNAL_KEYS = [
  "row",
  "rowIndex",
  "rowNumber",
  "col",
  "colIndex",
  "columnIndex",
  "columnNumber",
  "column",
  "cellRange",
  "cell",
  "range",
  "header",
  "columnHeader",
  "headerLabel",
  "headerPath",
  "header_path",
  "value",
  "rawValue",
  "cellValue",
  "cellText",
  "tableIndex",
  "table_index",
] as const;

const FLAT_TABLE_CELL_SIGNAL_KEYS = [
  "row",
  "rowIndex",
  "rowNumber",
  "col",
  "colIndex",
  "columnIndex",
  "columnNumber",
  "cellRange",
  "cell",
  "header",
  "columnHeader",
  "headerLabel",
  "headerPath",
  "header_path",
  "value",
  "rawValue",
  "cellValue",
  "cellText",
  "tableIndex",
  "table_index",
] as const;

function hasTableCellSignal(record: Record<string, unknown>, includeBBox: boolean): boolean {
  for (const key of TABLE_CELL_SIGNAL_KEYS) {
    if (record[key] !== undefined && record[key] !== null) return true;
  }
  if (includeBBox) {
    for (const key of ["bbox", "cellBBox", "cell_bbox", "bounds", "rect"]) {
      if (record[key] !== undefined && record[key] !== null) return true;
    }
  }
  return false;
}

function hasFlatTableCellSignal(record: Record<string, unknown>): boolean {
  for (const key of FLAT_TABLE_CELL_SIGNAL_KEYS) {
    if (record[key] !== undefined && record[key] !== null) return true;
  }
  return false;
}

function readTableCellMetadata(metadata: Record<string, unknown>): TableCellMetadata {
  const nested = findTableCellRecord(metadata);
  const sources =
    nested !== undefined && nested !== metadata
      ? [nested, metadata]
      : [metadata];
  const row = readFirstPositiveInt(sources, ["row", "rowIndex", "rowNumber"]);
  let col = readFirstPositiveInt(sources, ["col", "colIndex", "columnIndex", "columnNumber"]);
  let column = readFirstString(sources, ["column", "columnLetter", "colLetter"]);
  if (col === undefined && column !== undefined) {
    const numericColumn = readPositiveInt(column);
    if (numericColumn !== undefined) col = numericColumn;
  }
  if (column !== undefined && /^\d+$/.test(column)) column = undefined;
  const rawCellRange = readFirstString(sources, ["cellRange", "cell", "range"]);
  const cellRange = rawCellRange !== undefined ? normalizeCellRange(rawCellRange) : undefined;
  const header = readFirstString(sources, ["header", "columnHeader", "headerLabel"]);
  const headerPath = readFirstStringArray(sources, ["headerPath", "header_path"]);
  const value = readFirstCellValue(sources, [
    "value",
    "rawValue",
    "cellValue",
    "cellText",
    "text",
  ]);
  const bbox = readFirstBBox(sources, ["bbox", "cellBBox", "cell_bbox", "bounds", "rect"]);
  const tableIndex = readFirstNonNegativeInt(sources, ["tableIndex", "table_index"]);
  const page = readFirstPositiveInt(sources, ["pageNumber", "page"]);
  const sheet = readFirstString(sources, ["sheet", "sheetName"]);
  const headingPath = readFirstStringArray(sources, ["headingPath", "heading_path"]);
  const nestedPresent =
    nested !== undefined &&
    (readString(nested.kind) === "table_cell" || hasTableCellSignal(nested, true));
  const flatPresent =
    hasFlatTableCellSignal(metadata) ||
    (nested === metadata && hasTableCellSignal(metadata, true));
  return {
    present: nestedPresent || flatPresent,
    ...(row !== undefined ? { row } : {}),
    ...(col !== undefined ? { col } : {}),
    ...(column !== undefined ? { column } : {}),
    ...(cellRange !== undefined ? { cellRange } : {}),
    ...(header !== undefined ? { header } : {}),
    ...(headerPath !== undefined ? { headerPath } : {}),
    ...(value !== undefined ? { value } : {}),
    ...(bbox !== undefined ? { bbox } : {}),
    ...(tableIndex !== undefined ? { tableIndex } : {}),
    ...(page !== undefined ? { page } : {}),
    ...(sheet !== undefined ? { sheet } : {}),
    ...(headingPath !== undefined ? { headingPath } : {}),
  };
}

function readCellCoordinates(metadata: Record<string, unknown>): CellCoordinates {
  const result: CellCoordinates = {};
  const cell = readTableCellMetadata(metadata);
  let cellRange = cell.cellRange;
  let row = cell.row;
  let column = cell.column;
  if (column !== undefined) column = normalizeColumn(column);
  if (cellRange !== undefined) result.cellRange = cellRange;
  if (result.cellRange !== undefined) {
    const single = CELL_RE.exec(result.cellRange);
    if (single !== null) {
      if (row === undefined) row = readPositiveInt(single[2]);
      if (column === undefined) column = (single[1] as string).toUpperCase();
    }
  }
  if (row !== undefined) result.row = row;
  if (column !== undefined) result.column = column;
  if (row !== undefined && column !== undefined && /^[A-Z]{1,3}$/.test(column)) {
    if (result.cellRange === undefined) result.cellRange = `${column}${row}`;
  }
  if (cell.col !== undefined) result.col = cell.col;
  else if (column !== undefined && /^[A-Z]{1,3}$/.test(column)) {
    const index = columnLettersToIndex(column);
    if (index >= 1) result.col = index;
  }
  return result;
}

// ---------------------------------------------------------------------------
// XML hierarchy coordinates
// ---------------------------------------------------------------------------

function parseAttributes(attributeText: string): Array<[string, string]> {
  const attrs: Array<[string, string]> = [];
  let index = 0;
  while (index < attributeText.length && attrs.length < 16) {
    while (index < attributeText.length) {
      const ch = attributeText[index] as string;
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ",") index += 1;
      else break;
    }
    if (index >= attributeText.length) break;
    const nameStart = index;
    while (index < attributeText.length) {
      const ch = attributeText[index] as string;
      if (ch === "=" || ch === "," || ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === ")") {
        break;
      }
      index += 1;
    }
    const name = attributeText.slice(nameStart, index).trim();
    while (index < attributeText.length && /\s/.test(attributeText[index] as string)) index += 1;
    let value = "";
    if (attributeText[index] === "=") {
      index += 1;
      while (index < attributeText.length && /\s/.test(attributeText[index] as string)) index += 1;
      const quote = attributeText[index];
      if (quote === '"' || quote === "'") {
        const end = attributeText.indexOf(quote, index + 1);
        if (end < 0) {
          value = attributeText.slice(index + 1);
          index = attributeText.length;
        } else {
          value = attributeText.slice(index + 1, end);
          index = end + 1;
        }
      } else {
        const valueStart = index;
        while (index < attributeText.length) {
          const ch = attributeText[index] as string;
          if (ch === "," || /\s/.test(ch)) break;
          index += 1;
        }
        value = attributeText.slice(valueStart, index);
      }
    } else if (index === nameStart) {
      index += 1;
      continue;
    }
    if (name.length > 0 && /^[A-Za-z_][\w:.-]*$/.test(name)) {
      const cleanValue = collapseWhitespace(value).slice(0, 240);
      if (cleanValue.length > 0) attrs.push([name, cleanValue]);
    }
  }
  return attrs;
}

function escapeSingleQuoted(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function formatXmlPathSegment(tag: string, attrs: ReadonlyArray<readonly [string, string]>): string {
  let segment = tag;
  for (const [name, value] of attrs) {
    const cleanName = name.replace(/[^A-Za-z0-9_:.-]/g, "");
    const cleanValue = collapseWhitespace(value);
    if (cleanName.length > 0 && cleanValue.length > 0) {
      segment += `[@${cleanName}='${escapeSingleQuoted(cleanValue)}']`;
    }
  }
  return segment;
}

function parseXmlHeadingSegment(segment: string): { tag: string; attrs: Array<[string, string]> } | undefined {
  const trimmed = collapseWhitespace(segment);
  if (trimmed.length === 0) return undefined;
  let tagPart = trimmed;
  let attrText: string | undefined;
  const open = trimmed.indexOf("(");
  if (open >= 0) {
    const close = trimmed.lastIndexOf(")");
    if (close > open) {
      tagPart = trimmed.slice(0, open).trim();
      attrText = trimmed.slice(open + 1, close);
    }
  }
  if (!/^[A-Za-z_][\w:.-]*$/.test(tagPart)) {
    const dash = tagPart.indexOf(" \u2014 ");
    if (dash > 0) {
      const before = tagPart.slice(0, dash).trim();
      if (/^[A-Za-z_][\w:.-]*$/.test(before)) tagPart = before;
      else return undefined;
    } else {
      return undefined;
    }
  }
  return { tag: tagPart, attrs: attrText !== undefined ? parseAttributes(attrText) : [] };
}

function buildXmlPath(segments: readonly string[]): string | undefined {
  const parts: string[] = [];
  for (const segment of segments) {
    const parsed = parseXmlHeadingSegment(segment);
    if (parsed === undefined) continue;
    parts.push(formatXmlPathSegment(parsed.tag, parsed.attrs));
    if (parts.length >= 16) break;
  }
  return parts.length > 0 ? `/${parts.join("/")}` : undefined;
}

interface ParsedStartTag {
  tag: string;
  attrs: Array<[string, string]>;
  selfClosing: boolean;
  end: number;
}

function parseStartTagAt(source: string, start: number): ParsedStartTag | undefined {
  let index = start;
  while (index < source.length && /[A-Za-z0-9_:.\-]/.test(source[index] as string)) index += 1;
  const tag = source.slice(start, index);
  if (!/^[A-Za-z_][\w:.-]*$/.test(tag)) return undefined;
  let quote: string | undefined;
  const attrStart = index;
  let selfClosing = false;
  while (index < source.length) {
    const ch = source[index] as string;
    if (quote !== undefined) {
      if (ch === quote) quote = undefined;
      index += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      index += 1;
      continue;
    }
    if (ch === ">") {
      const attrEnd = index;
      let trimmedEnd = attrEnd;
      while (trimmedEnd > attrStart && /\s/.test(source[trimmedEnd - 1] as string)) trimmedEnd -= 1;
      if (source[trimmedEnd - 1] === "/") selfClosing = true;
      const attrs = parseAttributes(source.slice(attrStart, trimmedEnd - (selfClosing ? 1 : 0)));
      return { tag, attrs, selfClosing, end: index + 1 };
    }
    index += 1;
  }
  return undefined;
}

function deriveRawXmlPath(content: string): string | undefined {
  const source = content.trimStart();
  if (!source.startsWith("<")) return undefined;
  const parts: string[] = [];
  let cursor = 0;
  let guard = 0;
  while (cursor < source.length && parts.length < 8 && guard < 64) {
    guard += 1;
    const lt = source.indexOf("<", cursor);
    if (lt < 0) break;
    if (source.startsWith("<!--", lt)) {
      const end = source.indexOf("-->", lt + 4);
      if (end < 0) break;
      cursor = end + 3;
      continue;
    }
    if (source.startsWith("<![CDATA[", lt)) {
      const end = source.indexOf("]]>", lt + 9);
      if (end < 0) break;
      cursor = end + 3;
      continue;
    }
    if (source.startsWith("<?", lt)) {
      const end = source.indexOf("?>", lt + 2);
      if (end < 0) break;
      cursor = end + 2;
      continue;
    }
    if (source.startsWith("<!", lt)) {
      const end = source.indexOf(">", lt + 2);
      if (end < 0) break;
      cursor = end + 1;
      continue;
    }
    if (source.startsWith("</", lt)) break;
    const parsed = parseStartTagAt(source, lt + 1);
    if (parsed === undefined) {
      cursor = lt + 1;
      continue;
    }
    parts.push(formatXmlPathSegment(parsed.tag, parsed.attrs));
    if (parsed.attrs.length > 0 || parsed.selfClosing) break;
    cursor = parsed.end;
  }
  return parts.length > 0 ? `/${parts.join("/")}` : undefined;
}

// ---------------------------------------------------------------------------
// Metadata helpers
// ---------------------------------------------------------------------------

function readMetadataSection(metadata: Record<string, unknown>): string | undefined {
  const explicit = readString(metadata.section);
  if (explicit !== undefined) return explicit;
  const heading = readString(metadata.heading);
  if (heading !== undefined && parsePageTitle(heading) === undefined) return heading;
  return undefined;
}

function readParentFromVisionUri(sourceUri: string | undefined): string | undefined {
  if (sourceUri === undefined || !sourceUri.startsWith("vision://")) return undefined;
  let rest = sourceUri.slice("vision://".length);
  const hashIndex = rest.lastIndexOf("#");
  if (hashIndex >= 0) rest = rest.slice(0, hashIndex);
  const trimmed = rest.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isXmlSource(sourceUri: string | undefined, metadata: Record<string, unknown>): boolean {
  for (const candidate of [sourceUri, readString(metadata.filename)]) {
    if (candidate === undefined) continue;
    const path = stripQueryAndFragment(candidate).toLowerCase();
    if (path.endsWith(".xml")) return true;
  }
  const format = readString(metadata.format);
  if (format !== undefined && format.toLowerCase() === "xml") return true;
  return readString(metadata.rootTag) !== undefined;
}

function stripQueryAndFragment(uri: string): string {
  for (let index = 0; index < uri.length; index += 1) {
    const ch = uri[index];
    if (ch === "?" || ch === "#") return uri.slice(0, index);
  }
  return uri;
}

function stripPageHeadings(path: readonly string[]): string[] {
  const out: string[] = [];
  for (const segment of path) {
    if (parsePageTitle(segment) === undefined) out.push(segment);
  }
  return out;
}

/**
 * Extract structured source coordinates from parser/chunker metadata and
 * structured Markdown markers. Pure and deterministic: the same input always
 * produces the same locator, and metadata is never mutated.
 */
export function extractEvidenceLocator(input: EvidenceLocatorInput): EvidenceLocator {
  const metadata = input.metadata ?? {};
  const content = typeof input.content === "string" ? input.content : "";
  const sourceUri = readString(input.sourceUri);
  const contentHash = readString(input.contentHash) ?? readString(metadata.contentHash);
  const info = inspectContent(content);
  const locator: EvidenceLocator = { kind: "document" };
  if (sourceUri !== undefined) locator.sourceUri = sourceUri;
  if (contentHash !== undefined) locator.contentHash = contentHash;
  const revision =
    readString(metadata.revision) ?? readString(metadata.revisionHash);
  if (revision !== undefined) locator.revision = revision;
  const rawRevisionStatus = readString(metadata.revisionStatus);
  if (
    rawRevisionStatus !== undefined &&
    (EVIDENCE_LOCATOR_REVISION_STATUSES as readonly string[]).includes(rawRevisionStatus)
  ) {
    locator.revisionStatus = rawRevisionStatus as EvidenceLocatorRevisionStatus;
  }
  const validAt = readFiniteNumber(input.validAt) ?? readFiniteNumber(metadata.validAt);
  if (validAt !== undefined) locator.validAt = validAt;
  const recordedAt = readFiniteNumber(input.recordedAt) ?? readFiniteNumber(metadata.recordedAt);
  if (recordedAt !== undefined) locator.recordedAt = recordedAt;
  let startLine = readPositiveInt(metadata.startLine);
  let endLine = readPositiveInt(metadata.endLine);
  if (startLine !== undefined && endLine !== undefined && startLine > endLine) {
    const swap = startLine;
    startLine = endLine;
    endLine = swap;
  }
  if (startLine !== undefined) locator.startLine = startLine;
  if (endLine !== undefined) locator.endLine = endLine;

  // 1. Vision-derived captions (`vision://` URI or `imageSha256` metadata).
  const metadataImageSha = readString(metadata.imageSha256);
  if (sourceUri?.startsWith("vision://") === true || metadataImageSha !== undefined) {
    locator.kind = "image";
    locator.derivedCaption = true;
    const parentSourceUri =
      readString(metadata.parentSourceUri) ?? readParentFromVisionUri(sourceUri);
    if (parentSourceUri !== undefined) locator.parentSourceUri = parentSourceUri;
    const parentEvidenceId = readString(metadata.parentEvidenceId);
    if (parentEvidenceId !== undefined) locator.parentEvidenceId = parentEvidenceId;
    const page = readPositiveInt(metadata.pageNumber) ?? readPositiveInt(metadata.page);
    if (page !== undefined) locator.page = page;
    if (metadataImageSha !== undefined) locator.imageSha256 = metadataImageSha;
    const mediaName = readString(metadata.mediaName);
    if (mediaName !== undefined) locator.mediaName = mediaName;
    return locator;
  }

  // 2. PDF / OCR pages: `## Page N` markers, `pageNumber` metadata, or the
  // real chunker metadata `headingPath: ["Page 17", "8.2"]`.
  const pageHeadingPath = readStringArray(metadata.headingPath);
  let metadataPageFromHeading: number | undefined;
  if (pageHeadingPath !== undefined) {
    for (const segment of pageHeadingPath) {
      const parsedPage = parsePageTitle(segment);
      if (parsedPage !== undefined) {
        metadataPageFromHeading = parsedPage;
        break;
      }
    }
  }
  if (metadataPageFromHeading === undefined) {
    const metadataHeadingText = readString(metadata.heading);
    if (metadataHeadingText !== undefined) metadataPageFromHeading = parsePageTitle(metadataHeadingText);
  }
  const tableCellMeta = readTableCellMetadata(metadata);
  const metaPage =
    readPositiveInt(metadata.pageNumber) ??
    readPositiveInt(metadata.page) ??
    metadataPageFromHeading ??
    tableCellMeta.page;
  const metaPageEnd = readPositiveInt(metadata.pageEnd);
  const firstMarkerPage = info.pages[0];
  const page = metaPage ?? firstMarkerPage;
  if (page !== undefined) {
    const lastMarkerPage = info.pages[info.pages.length - 1];
    let pageEndCandidate: number | undefined;
    if (metaPageEnd !== undefined && metaPageEnd > page) pageEndCandidate = metaPageEnd;
    if (lastMarkerPage !== undefined && lastMarkerPage > page) {
      pageEndCandidate =
        pageEndCandidate === undefined ? lastMarkerPage : Math.max(pageEndCandidate, lastMarkerPage);
    }

    const metaPath = readStringArray(metadata.headingPath);
    let headingPath = metaPath !== undefined ? stripPageHeadings(metaPath) : undefined;
    if (
      (headingPath === undefined || headingPath.length === 0) &&
      tableCellMeta.headingPath !== undefined
    ) {
      headingPath = stripPageHeadings(tableCellMeta.headingPath);
    }
    if ((headingPath === undefined || headingPath.length === 0) && info.nonPageLastHeadingPath.length > 0) {
      headingPath = info.nonPageLastHeadingPath.slice();
    }
    if ((headingPath === undefined || headingPath.length === 0) && info.breadcrumbPath !== undefined) {
      headingPath = info.breadcrumbPath.slice();
    }
    const section =
      readMetadataSection(metadata) ??
      (headingPath !== undefined && headingPath.length > 0
        ? headingPath[headingPath.length - 1]
        : undefined);

    if (tableCellMeta.present) {
      locator.kind = "table_cell";
      locator.page = page;
      if (pageEndCandidate !== undefined) locator.pageEnd = pageEndCandidate;
      if (headingPath !== undefined && headingPath.length > 0) locator.headingPath = headingPath;
      if (section !== undefined) locator.section = section;
      const sheetCandidate =
        readString(metadata.sheet) ??
        readString(metadata.sheetName) ??
        tableCellMeta.sheet;
      if (sheetCandidate !== undefined) locator.sheet = sheetCandidate;
      const coords = readCellCoordinates(metadata);
      if (coords.cellRange !== undefined) locator.cellRange = coords.cellRange;
      if (coords.row !== undefined) locator.row = coords.row;
      if (coords.col !== undefined) locator.col = coords.col;
      if (coords.column !== undefined) locator.column = coords.column;
      if (tableCellMeta.header !== undefined) locator.header = tableCellMeta.header;
      if (tableCellMeta.headerPath !== undefined) locator.headerPath = tableCellMeta.headerPath.slice();
      if (tableCellMeta.value !== undefined) locator.value = tableCellMeta.value;
      if (tableCellMeta.bbox !== undefined) locator.bbox = { ...tableCellMeta.bbox };
      if (tableCellMeta.tableIndex !== undefined) locator.tableIndex = tableCellMeta.tableIndex;
      return locator;
    }

    locator.kind = "page";
    locator.page = page;
    if (pageEndCandidate !== undefined) locator.pageEnd = pageEndCandidate;
    if (headingPath !== undefined && headingPath.length > 0) locator.headingPath = headingPath;
    if (section !== undefined) locator.section = section;
    return locator;
  }

  // 3. Spreadsheet tables: `metadata.sheet` or `## <sheet>` + GFM table.
  const metaSheet = readString(metadata.sheet) ?? readString(metadata.sheetName);
  const headingPathMeta = readStringArray(metadata.headingPath);
  const headingPathLast =
    headingPathMeta !== undefined && headingPathMeta.length > 0
      ? (headingPathMeta[headingPathMeta.length - 1] as string)
      : undefined;
  const metadataHeading = readString(metadata.heading);
  const metadataHeadingSafe =
    metadataHeading !== undefined && parsePageTitle(metadataHeading) === undefined
      ? metadataHeading
      : undefined;
  const breadcrumbSheet =
    info.breadcrumbPath !== undefined && info.breadcrumbPath.length > 0
      ? (info.breadcrumbPath[info.breadcrumbPath.length - 1] as string)
      : undefined;
  const contentSheet = info.tableHeading ?? breadcrumbSheet;
  const sheetCandidate =
    metaSheet ??
    (info.hasTable ? (contentSheet ?? headingPathLast ?? metadataHeadingSafe) : undefined);
  if (
    metaSheet !== undefined ||
    (info.hasTable && sheetCandidate !== undefined) ||
    tableCellMeta.present
  ) {
    locator.kind = "table_cell";
    if (sheetCandidate !== undefined) locator.sheet = sheetCandidate;
    const coords = readCellCoordinates(metadata);
    if (coords.cellRange !== undefined) locator.cellRange = coords.cellRange;
    if (coords.row !== undefined) locator.row = coords.row;
    if (coords.col !== undefined) locator.col = coords.col;
    if (coords.column !== undefined) locator.column = coords.column;
    if (tableCellMeta.header !== undefined) locator.header = tableCellMeta.header;
    if (tableCellMeta.headerPath !== undefined) locator.headerPath = tableCellMeta.headerPath.slice();
    if (tableCellMeta.value !== undefined) locator.value = tableCellMeta.value;
    if (tableCellMeta.bbox !== undefined) locator.bbox = { ...tableCellMeta.bbox };
    if (tableCellMeta.tableIndex !== undefined) locator.tableIndex = tableCellMeta.tableIndex;
    return locator;
  }

  // 4. XML hierarchy: `.xml` source or explicit XML path markers.
  const xmlPathMeta = readString(metadata.xmlPath) ?? readString(metadata.xpath);
  if (xmlPathMeta !== undefined || isXmlSource(sourceUri, metadata)) {
    let xmlPath = xmlPathMeta;
    if (xmlPath === undefined) {
      const pathSegments =
        headingPathMeta ??
        (info.lastHeadingPath.length > 0 ? info.lastHeadingPath : undefined) ??
        info.breadcrumbPath;
      if (pathSegments !== undefined) xmlPath = buildXmlPath(pathSegments);
      if (xmlPath === undefined) xmlPath = deriveRawXmlPath(content);
    }
    if (xmlPath !== undefined) {
      locator.kind = "xml_path";
      locator.xmlPath = xmlPath;
    } else {
      locator.kind = "section";
    }
    let headingPath = headingPathMeta;
    if ((headingPath === undefined || headingPath.length === 0) && info.lastHeadingPath.length > 0) {
      headingPath = info.lastHeadingPath.slice();
    }
    if (headingPath !== undefined && headingPath.length > 0) locator.headingPath = headingPath;
    const section =
      readMetadataSection(metadata) ??
      (headingPath !== undefined && headingPath.length > 0
        ? headingPath[headingPath.length - 1]
        : undefined);
    if (section !== undefined) locator.section = section;
    return locator;
  }

  // 5. Structural Markdown chunks: heading path and/or line span.
  let headingPath = headingPathMeta;
  if ((headingPath === undefined || headingPath.length === 0) && info.lastHeadingPath.length > 0) {
    headingPath = info.lastHeadingPath.slice();
  }
  if ((headingPath === undefined || headingPath.length === 0) && info.breadcrumbPath !== undefined) {
    headingPath = info.breadcrumbPath.slice();
  }
  const section =
    readMetadataSection(metadata) ??
    (headingPath !== undefined && headingPath.length > 0
      ? headingPath[headingPath.length - 1]
      : undefined);
  const hasHeading = headingPath !== undefined && headingPath.length > 0;
  const hasLines = startLine !== undefined || endLine !== undefined;
  if (hasHeading) {
    locator.kind = "section";
    locator.headingPath = headingPath as string[];
    if (section !== undefined) locator.section = section;
    return locator;
  }
  if (hasLines) {
    locator.kind = "lines";
    if (section !== undefined) locator.section = section;
    return locator;
  }
  if (section !== undefined) {
    locator.kind = "section";
    locator.section = section;
    return locator;
  }
  return locator;
}

// ---------------------------------------------------------------------------
// Verification helpers
// ---------------------------------------------------------------------------

function normalizeText(value: string): string {
  return collapseWhitespace(value).toLowerCase();
}

function normalizeSectionText(value: string): string {
  let normalized = normalizeText(value);
  if (normalized.startsWith("\u00a7")) normalized = normalized.slice(1).trim();
  if (normalized.endsWith(":")) normalized = normalized.slice(0, -1).trim();
  return normalized;
}

function normalizeHash(value: string): string {
  return value.trim().toLowerCase();
}

function endsWithPath(full: readonly string[], tail: readonly string[]): boolean {
  if (tail.length === 0) return true;
  if (tail.length > full.length) return false;
  const offset = full.length - tail.length;
  for (let index = 0; index < tail.length; index += 1) {
    if (full[offset + index] !== tail[index]) return false;
  }
  return true;
}

function verifyContentHash(locator: EvidenceLocator, evidence: EvidenceLocatorEvidence): boolean {
  if (locator.contentHash === undefined) return true;
  const claimed = normalizeHash(locator.contentHash);
  if (claimed.length === 0) return false;
  const candidates: string[] = [];
  if (typeof evidence.contentHash === "string" && evidence.contentHash.trim().length > 0) {
    candidates.push(normalizeHash(evidence.contentHash));
  }
  const metadataHash = readString(evidence.metadata?.contentHash);
  if (metadataHash !== undefined) candidates.push(normalizeHash(metadataHash));
  return candidates.includes(claimed);
}

function collectPageCandidates(
  evidence: EvidenceLocatorEvidence,
  info: ContentInspection,
): Set<number> {
  const pages = new Set<number>();
  for (const page of info.pages) pages.add(page);
  const metadata = evidence.metadata ?? {};
  const metadataPage =
    readPositiveInt(metadata.pageNumber) ??
    readPositiveInt(metadata.page) ??
    readPositiveInt(metadata.pageStart);
  if (metadataPage !== undefined) pages.add(metadataPage);
  const metadataPageEnd = readPositiveInt(metadata.pageEnd);
  if (metadataPageEnd !== undefined) pages.add(metadataPageEnd);
  const metadataPath = readStringArray(metadata.headingPath);
  if (metadataPath !== undefined) {
    for (const segment of metadataPath) {
      const parsed = parsePageTitle(segment);
      if (parsed !== undefined) pages.add(parsed);
    }
  }
  const metadataHeading = readString(metadata.heading);
  if (metadataHeading !== undefined) {
    const parsed = parsePageTitle(metadataHeading);
    if (parsed !== undefined) pages.add(parsed);
  }
  const tableCellMeta = readTableCellMetadata(metadata);
  if (tableCellMeta.page !== undefined) pages.add(tableCellMeta.page);
  return pages;
}

function verifyPage(
  locator: EvidenceLocator,
  evidence: EvidenceLocatorEvidence,
  info: ContentInspection,
): boolean {
  if (locator.page === undefined && locator.pageEnd === undefined) return true;
  if (locator.page !== undefined && !isPositiveInt(locator.page)) return false;
  if (locator.pageEnd !== undefined && !isPositiveInt(locator.pageEnd)) return false;
  if (
    locator.page !== undefined &&
    locator.pageEnd !== undefined &&
    locator.pageEnd < locator.page
  ) {
    return false;
  }
  const candidates = collectPageCandidates(evidence, info);
  if (locator.page !== undefined && !candidates.has(locator.page)) return false;
  if (locator.pageEnd !== undefined && !candidates.has(locator.pageEnd)) return false;
  return true;
}

function countLines(content: string): number {
  return content.replace(/\r\n?/g, "\n").split("\n").length;
}

function verifyLineRange(locator: EvidenceLocator, evidence: EvidenceLocatorEvidence): boolean {
  const claimedStart = locator.startLine;
  const claimedEnd = locator.endLine;
  if (claimedStart === undefined && claimedEnd === undefined) return true;
  if (claimedStart !== undefined && !isPositiveInt(claimedStart)) return false;
  if (claimedEnd !== undefined && !isPositiveInt(claimedEnd)) return false;
  if (claimedStart !== undefined && claimedEnd !== undefined && claimedStart > claimedEnd) {
    return false;
  }
  const metadata = evidence.metadata ?? {};
  const metadataStart = readPositiveInt(metadata.startLine);
  const metadataEnd = readPositiveInt(metadata.endLine);
  if (metadataStart !== undefined || metadataEnd !== undefined) {
    if (claimedStart !== undefined) {
      if (metadataStart !== undefined && claimedStart !== metadataStart) return false;
      if (metadataEnd !== undefined && claimedStart > metadataEnd) return false;
    }
    if (claimedEnd !== undefined) {
      if (metadataEnd !== undefined && claimedEnd !== metadataEnd) return false;
      if (metadataStart !== undefined && claimedEnd < metadataStart) return false;
    }
    return true;
  }
  if (typeof evidence.content !== "string") return false;
  const lineCount = countLines(evidence.content);
  if (claimedStart !== undefined && claimedStart > lineCount) return false;
  if (claimedEnd !== undefined && claimedEnd > lineCount) return false;
  return true;
}

function isSpreadsheetSource(evidence: EvidenceLocatorEvidence): boolean {
  const metadata = evidence.metadata ?? {};
  for (const candidate of [evidence.sourceUri, readString(metadata.filename)]) {
    if (candidate === undefined) continue;
    const path = stripQueryAndFragment(candidate).toLowerCase();
    if (
      path.endsWith(".xlsx") ||
      path.endsWith(".xls") ||
      path.endsWith(".csv") ||
      path.endsWith(".tsv")
    ) {
      return true;
    }
  }
  const format = readString(metadata.format)?.toLowerCase();
  return format === "xlsx" || format === "csv" || format === "tsv";
}

function verifySheet(
  sheet: string,
  evidence: EvidenceLocatorEvidence,
  info: ContentInspection,
): boolean {
  const claimed = normalizeText(sheet);
  if (claimed.length === 0) return false;
  const metadata = evidence.metadata ?? {};
  let nameFound = false;
  let directSheetMetadata = false;
  let metadataHeadingMatched = false;
  let metadataPathMatched = false;
  for (const key of ["sheet", "sheetName"]) {
    const value = readString(metadata[key]);
    if (value !== undefined && normalizeText(value) === claimed) {
      nameFound = true;
      directSheetMetadata = true;
    }
  }
  const metadataHeading = readString(metadata.heading);
  if (
    metadataHeading !== undefined &&
    parsePageTitle(metadataHeading) === undefined &&
    normalizeText(metadataHeading) === claimed
  ) {
    nameFound = true;
    metadataHeadingMatched = true;
  }
  const metadataPath = readStringArray(metadata.headingPath);
  if (metadataPath !== undefined) {
    for (const segment of metadataPath) {
      if (parsePageTitle(segment) !== undefined) continue;
      if (normalizeText(segment) === claimed) {
        nameFound = true;
        metadataPathMatched = true;
      }
    }
  }
  for (const title of info.headingTitles) {
    if (parsePageTitle(title) !== undefined) continue;
    if (normalizeText(title) === claimed) nameFound = true;
  }
  if (info.breadcrumbPath !== undefined) {
    for (const segment of info.breadcrumbPath) {
      if (normalizeText(segment) === claimed) nameFound = true;
    }
  }
  let tableHeadingMatched = false;
  for (const table of info.tables) {
    if (table.heading !== undefined && normalizeText(table.heading) === claimed) {
      nameFound = true;
      tableHeadingMatched = true;
    }
  }
  if (!nameFound) return false;
  if (directSheetMetadata) return true;
  if (isSpreadsheetSource(evidence)) return true;
  if (tableHeadingMatched) return true;
  // A non-tabular heading (e.g. a DOCX `## Security` section) is never a
  // valid sheet merely because the heading text matches.
  if (info.hasTable && (metadataHeadingMatched || metadataPathMatched)) {
    return info.tables.some(
      (table) => table.heading === undefined || normalizeText(table.heading) === claimed,
    );
  }
  return false;
}

function columnLettersToIndex(letters: string): number {
  let index = 0;
  for (const ch of letters.toUpperCase()) {
    index = index * 26 + (ch.charCodeAt(0) - 64);
  }
  return index;
}

function columnIndexToLetters(index: number): string | undefined {
  if (!isPositiveInt(index)) return undefined;
  let remaining = index;
  let letters = "";
  while (remaining > 0) {
    const remainder = (remaining - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    remaining = Math.floor((remaining - 1) / 26);
  }
  return letters;
}

function parseCellReference(reference: string): { row: number; column: number } | undefined {
  const match = /^([A-Za-z]{1,3})(\d+)$/.exec(reference);
  if (match === null) return undefined;
  const row = readPositiveInt(match[2]);
  if (row === undefined) return undefined;
  const column = columnLettersToIndex(match[1] as string);
  if (column < 1) return undefined;
  return { row, column };
}

function cellRangeWithinTable(range: string, table: GfmTableInfo): boolean {
  const parts = range.split(":");
  if (parts.length > 2) return false;
  const start = parseCellReference(parts[0] as string);
  if (start === undefined) return false;
  const end = parts.length === 2 ? parseCellReference(parts[1] as string) : start;
  if (end === undefined) return false;
  if (start.column > end.column || start.row > end.row) return false;
  if (start.row < 1 || end.row > table.totalRowCount) return false;
  if (start.column < 1 || end.column > table.columnCount) return false;
  return true;
}

function columnWithinTable(column: string, table: GfmTableInfo): boolean {
  if (/^[A-Z]{1,3}$/.test(column)) {
    const index = columnLettersToIndex(column);
    return index >= 1 && index <= table.columnCount;
  }
  const normalized = normalizeText(column);
  for (const header of table.header) {
    if (normalizeText(header) === normalized) return true;
  }
  return false;
}

function selectTableForSheet(info: ContentInspection, sheet: string | undefined): GfmTableInfo | undefined {
  if (info.tables.length === 0) return undefined;
  if (sheet !== undefined) {
    const claimed = normalizeText(sheet);
    const matched = info.tables.find(
      (table) => table.heading !== undefined && normalizeText(table.heading) === claimed,
    );
    if (matched !== undefined) return matched;
  }
  return info.tables[0];
}

function tableCellTextAt(table: GfmTableInfo, row: number, col: number): string | undefined {
  if (!isPositiveInt(row) || !isPositiveInt(col)) return undefined;
  const rowCells = table.rows[row - 1];
  if (rowCells === undefined) return undefined;
  const value = rowCells[col - 1];
  return typeof value === "string" ? value : undefined;
}

function numericColumnIndex(column: string | undefined): number | undefined {
  if (column === undefined) return undefined;
  if (!/^[A-Z]{1,3}$/.test(column)) return undefined;
  const index = columnLettersToIndex(column);
  return index >= 1 ? index : undefined;
}

function readRangeBounds(range: string | undefined): { row?: number; col?: number } {
  if (range === undefined) return {};
  const single = CELL_RE.exec(range);
  if (single === null) return {};
  const row = readPositiveInt(single[2]);
  const col = columnLettersToIndex(single[1] as string);
  return {
    ...(row !== undefined ? { row } : {}),
    ...(col >= 1 ? { col } : {}),
  };
}

function verifyCell(
  locator: EvidenceLocator,
  evidence: EvidenceLocatorEvidence,
  info: ContentInspection,
): boolean {
  const rangeClaimed = locator.cellRange !== undefined;
  const rowClaimed = locator.row !== undefined;
  const colClaimed = locator.col !== undefined;
  const columnClaimed = locator.column !== undefined;
  const headerClaimed = locator.header !== undefined;
  const headerPathClaimed = locator.headerPath !== undefined;
  const valueClaimed = locator.value !== undefined;
  const bboxClaimed = locator.bbox !== undefined;
  const tableIndexClaimed = locator.tableIndex !== undefined;
  if (
    !rangeClaimed &&
    !rowClaimed &&
    !colClaimed &&
    !columnClaimed &&
    !headerClaimed &&
    !headerPathClaimed &&
    !valueClaimed &&
    !bboxClaimed &&
    !tableIndexClaimed
  ) {
    return true;
  }

  const metadata = evidence.metadata ?? {};
  const tableCellMeta = readTableCellMetadata(metadata);
  const metadataCoords = readCellCoordinates(metadata);
  let claimedRange: string | undefined;
  if (rangeClaimed) {
    claimedRange = normalizeCellRange(locator.cellRange as string);
    if (claimedRange === undefined) return false;
    if (metadataCoords.cellRange !== undefined) {
      if (metadataCoords.cellRange.toUpperCase() !== claimedRange) return false;
    }
  }
  let claimedRow: number | undefined;
  if (rowClaimed) {
    if (!isPositiveInt(locator.row)) return false;
    claimedRow = locator.row;
    if (metadataCoords.row !== undefined && metadataCoords.row !== claimedRow) return false;
  }
  let claimedCol: number | undefined;
  if (colClaimed) {
    if (!isPositiveInt(locator.col)) return false;
    claimedCol = locator.col;
    if (metadataCoords.col !== undefined && metadataCoords.col !== claimedCol) return false;
    if (metadataCoords.column !== undefined) {
      const metadataCol = numericColumnIndex(normalizeColumn(metadataCoords.column));
      if (metadataCol !== undefined && metadataCol !== claimedCol) return false;
    }
    if (claimedRow !== undefined && metadataCoords.cellRange !== undefined) {
      const bounds = readRangeBounds(metadataCoords.cellRange);
      if (bounds.row !== undefined && bounds.row !== claimedRow) return false;
      if (bounds.col !== undefined && bounds.col !== claimedCol) return false;
    }
  }
  let claimedColumn: string | undefined;
  if (columnClaimed) {
    const rawColumn = readString(locator.column);
    if (rawColumn === undefined) return false;
    claimedColumn = normalizeColumn(rawColumn);
    if (claimedColumn === undefined) return false;
    if (
      metadataCoords.column !== undefined &&
      normalizeColumn(metadataCoords.column) !== claimedColumn
    ) {
      return false;
    }
    const claimedColumnIndex = numericColumnIndex(claimedColumn);
    if (claimedColumnIndex !== undefined && metadataCoords.col !== undefined) {
      if (claimedColumnIndex !== metadataCoords.col) return false;
    }
    if (
      claimedCol !== undefined &&
      claimedColumnIndex !== undefined &&
      claimedColumnIndex !== claimedCol
    ) {
      return false;
    }
  }
  if (tableIndexClaimed) {
    if (
      typeof locator.tableIndex !== "number" ||
      !Number.isInteger(locator.tableIndex) ||
      locator.tableIndex < 0
    ) {
      return false;
    }
    if (
      tableCellMeta.tableIndex !== undefined &&
      tableCellMeta.tableIndex !== locator.tableIndex
    ) {
      return false;
    }
  }

  const table = selectTableForSheet(info, locator.sheet);
  const rangeBounds = readRangeBounds(claimedRange ?? metadataCoords.cellRange);
  const resolvedRow = claimedRow ?? metadataCoords.row ?? rangeBounds.row;
  let resolvedCol = claimedCol ?? metadataCoords.col ?? rangeBounds.col;
  if (resolvedCol === undefined) {
    resolvedCol = numericColumnIndex(claimedColumn ?? metadataCoords.column);
  }

  if (valueClaimed) {
    if (typeof locator.value !== "string") return false;
    let truthFound = false;
    if (tableCellMeta.value !== undefined) {
      truthFound = true;
      if (locator.value !== tableCellMeta.value) return false;
    }
    if (table !== undefined && resolvedRow !== undefined && resolvedCol !== undefined) {
      const actual = tableCellTextAt(table, resolvedRow, resolvedCol);
      if (actual !== undefined) {
        truthFound = true;
        if (locator.value !== actual) return false;
      }
    }
    if (!truthFound) return false;
  }

  if (headerClaimed) {
    if (typeof locator.header !== "string") return false;
    let truthFound = false;
    if (tableCellMeta.header !== undefined) {
      truthFound = true;
      if (locator.header !== tableCellMeta.header) return false;
    }
    if (table !== undefined && resolvedCol !== undefined) {
      const actualHeader = table.header[resolvedCol - 1];
      if (actualHeader !== undefined) {
        truthFound = true;
        if (locator.header !== actualHeader) return false;
      }
    }
    if (!truthFound) return false;
  }

  if (headerPathClaimed) {
    if (
      !Array.isArray(locator.headerPath) ||
      locator.headerPath.some((segment) => typeof segment !== "string")
    ) {
      return false;
    }
    const claimedHeaderPath = locator.headerPath as string[];
    let truthFound = false;
    if (tableCellMeta.headerPath !== undefined) {
      truthFound = true;
      if (claimedHeaderPath.length !== tableCellMeta.headerPath.length) return false;
      for (let index = 0; index < claimedHeaderPath.length; index += 1) {
        if (claimedHeaderPath[index] !== tableCellMeta.headerPath[index]) return false;
      }
    }
    if (!truthFound && tableCellMeta.header !== undefined) {
      truthFound = true;
      if (claimedHeaderPath[claimedHeaderPath.length - 1] !== tableCellMeta.header) return false;
    }
    if (!truthFound && table !== undefined && resolvedCol !== undefined) {
      const actualHeader = table.header[resolvedCol - 1];
      if (actualHeader !== undefined) {
        truthFound = true;
        if (claimedHeaderPath[claimedHeaderPath.length - 1] !== actualHeader) return false;
      }
    }
    if (!truthFound) return false;
  }

  if (bboxClaimed) {
    const claimedBBox = readLocatorBBoxValue(locator.bbox);
    if (claimedBBox === undefined) return false;
    if (tableCellMeta.bbox === undefined) return false;
    if (!bboxesEqual(claimedBBox, tableCellMeta.bbox)) return false;
  }

  const rangeNeedsTable = rangeClaimed && metadataCoords.cellRange === undefined;
  const rowNeedsTable = rowClaimed && metadataCoords.row === undefined;
  const columnNeedsTable = columnClaimed && metadataCoords.column === undefined;
  const colNeedsTable = colClaimed && metadataCoords.col === undefined;
  if (!rangeNeedsTable && !rowNeedsTable && !columnNeedsTable && !colNeedsTable) return true;
  if (table === undefined) return false;
  if (rangeNeedsTable && claimedRange !== undefined && !cellRangeWithinTable(claimedRange, table)) {
    return false;
  }
  if (rowNeedsTable && claimedRow !== undefined && claimedRow > table.totalRowCount) {
    return false;
  }
  if (columnNeedsTable && claimedColumn !== undefined && !columnWithinTable(claimedColumn, table)) {
    return false;
  }
  if (
    colNeedsTable &&
    claimedCol !== undefined &&
    (claimedCol < 1 || claimedCol > table.columnCount)
  ) {
    return false;
  }
  return true;
}

function verifyHeadingPath(
  claimed: readonly string[],
  evidence: EvidenceLocatorEvidence,
  info: ContentInspection,
): boolean {
  const claimedNorm = claimed.map(normalizeText).filter((segment) => segment.length > 0);
  if (claimedNorm.length === 0) return true;
  const metadata = evidence.metadata ?? {};
  const metadataPath = readStringArray(metadata.headingPath);
  if (metadataPath !== undefined) {
    const filtered = metadataPath
      .filter((segment) => parsePageTitle(segment) === undefined)
      .map(normalizeText);
    if (filtered.length === claimedNorm.length && endsWithPath(filtered, claimedNorm)) return true;
    if (endsWithPath(filtered, claimedNorm)) return true;
  }
  const metadataHeading = readString(metadata.heading);
  if (
    metadataHeading !== undefined &&
    parsePageTitle(metadataHeading) === undefined &&
    claimedNorm.length === 1 &&
    normalizeText(metadataHeading) === claimedNorm[0]
  ) {
    return true;
  }
  for (const path of info.headingPaths) {
    if (endsWithPath(path.map(normalizeText), claimedNorm)) return true;
  }
  if (info.breadcrumbPath !== undefined) {
    if (endsWithPath(info.breadcrumbPath.map(normalizeText), claimedNorm)) return true;
  }
  return false;
}

const NUMERIC_CLAUSE_RE = /^\d+(?:\.\d+)*$/;

function sectionTextMatches(candidate: string, claimed: string): boolean {
  if (candidate.length === 0 || claimed.length === 0) return false;
  if (candidate === claimed) return true;
  // Only an exact numeric clause prefix may match a longer heading
  // (`8.2` vs `8.2 Termination`); arbitrary trailing words never match.
  if (NUMERIC_CLAUSE_RE.test(claimed) && candidate.startsWith(`${claimed} `)) return true;
  if (NUMERIC_CLAUSE_RE.test(candidate) && claimed.startsWith(`${candidate} `)) return true;
  return false;
}

function verifySection(
  section: string,
  evidence: EvidenceLocatorEvidence,
  info: ContentInspection,
): boolean {
  const claimed = normalizeSectionText(section);
  if (claimed.length === 0) return false;
  const metadata = evidence.metadata ?? {};
  const metadataSection = readString(metadata.section);
  if (metadataSection !== undefined && sectionTextMatches(normalizeSectionText(metadataSection), claimed)) {
    return true;
  }
  const metadataHeading = readString(metadata.heading);
  if (
    metadataHeading !== undefined &&
    parsePageTitle(metadataHeading) === undefined &&
    sectionTextMatches(normalizeSectionText(metadataHeading), claimed)
  ) {
    return true;
  }
  const metadataPath = readStringArray(metadata.headingPath);
  if (metadataPath !== undefined) {
    for (const segment of metadataPath) {
      if (parsePageTitle(segment) !== undefined) continue;
      if (sectionTextMatches(normalizeSectionText(segment), claimed)) return true;
    }
  }
  for (const title of info.headingTitles) {
    if (parsePageTitle(title) !== undefined) continue;
    if (sectionTextMatches(normalizeSectionText(title), claimed)) return true;
  }
  if (info.breadcrumbPath !== undefined) {
    for (const segment of info.breadcrumbPath) {
      if (sectionTextMatches(normalizeSectionText(segment), claimed)) return true;
    }
  }
  return false;
}

function verifyImageSha(locator: EvidenceLocator, evidence: EvidenceLocatorEvidence): boolean {
  const claimed = readString(locator.imageSha256);
  const metadataSha = readString(evidence.metadata?.imageSha256);
  if (locator.kind === "image") {
    if (claimed === undefined || metadataSha === undefined) return false;
    return claimed.toLowerCase() === metadataSha.toLowerCase();
  }
  if (locator.imageSha256 !== undefined) {
    if (claimed === undefined || metadataSha === undefined) return false;
    return claimed.toLowerCase() === metadataSha.toLowerCase();
  }
  return true;
}

function isVisionEvidence(locator: EvidenceLocator, evidence: EvidenceLocatorEvidence): boolean {
  if (typeof evidence.sourceUri === "string" && evidence.sourceUri.startsWith("vision://")) {
    return true;
  }
  if (typeof locator.sourceUri === "string" && locator.sourceUri.startsWith("vision://")) {
    return true;
  }
  if (readString(evidence.metadata?.imageSha256) !== undefined) return true;
  if (locator.kind === "image" && locator.derivedCaption === false) return true;
  return false;
}

/**
 * Independently verify every coordinate a locator claims against the stored
 * evidence record. Returns stable reason codes:
 * `content_hash_mismatch`, `page_unverified`, `line_range_unverified`,
 * `sheet_unverified`, `cell_unverified`, `image_sha_mismatch`,
 * `section_unverified`, `derived_caption_disguised`.
 */
export function verifyEvidenceLocator(
  locator: EvidenceLocator,
  evidence: EvidenceLocatorEvidence,
): EvidenceLocatorVerification {
  const content = typeof evidence.content === "string" ? evidence.content : "";
  const info = inspectContent(content);
  const reasons: string[] = [];
  if (!verifyContentHash(locator, evidence)) reasons.push("content_hash_mismatch");
  if (!verifyPage(locator, evidence, info)) reasons.push("page_unverified");
  if (!verifyLineRange(locator, evidence)) reasons.push("line_range_unverified");
  if (locator.sheet !== undefined && !verifySheet(locator.sheet, evidence, info)) {
    reasons.push("sheet_unverified");
  }
  if (!verifyCell(locator, evidence, info)) reasons.push("cell_unverified");
  if (!verifyImageSha(locator, evidence)) reasons.push("image_sha_mismatch");
  const headingPathClaimed =
    Array.isArray(locator.headingPath) &&
    locator.headingPath.some((segment) => typeof segment === "string" && segment.trim().length > 0);
  const sectionClaimed =
    locator.section !== undefined && locator.section.trim().length > 0;
  const headingOk =
    !headingPathClaimed ||
    verifyHeadingPath(
      locator.headingPath?.filter((segment) => typeof segment === "string") ?? [],
      evidence,
      info,
    );
  const sectionOk = !sectionClaimed || verifySection(locator.section as string, evidence, info);
  if (!headingOk || !sectionOk) reasons.push("section_unverified");
  if (isVisionEvidence(locator, evidence) && locator.derivedCaption !== true) {
    reasons.push("derived_caption_disguised");
  }
  return { verified: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Compact citation formatting
// ---------------------------------------------------------------------------

const FIELD_SEPARATOR = " \u00b7 ";
const RANGE_DASH = "\u2013";
const SCHEME_PREFIX_RE = /^[A-Za-z][A-Za-z0-9+.-]*$/;
const USERINFO_CREDENTIAL_RE = /^[^@/\s]+:[^@/\s]*@/;
const MATRIX_SESSION_NAME_RE = /^(?:jsessionid|sessionid|phpsessid|sid)\b/i;

/** Strip RFC 3986 matrix parameters such as `;jsessionid=ABC123`. */
function stripMatrixParameters(segment: string): string {
  for (let index = 0; index < segment.length; index += 1) {
    if (segment[index] !== ";") continue;
    const rest = segment.slice(index + 1);
    if (rest.includes("=") || MATRIX_SESSION_NAME_RE.test(rest)) {
      return segment.slice(0, index);
    }
  }
  return segment;
}

function decodeUriSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Extract a clean display filename from `upload://`, `github://`, `vision://`,
 * `file://`, `http(s)://` and similar URIs. Query strings, fragments, URI
 * matrix parameters (`;jsessionid=…`) and authority credentials are stripped,
 * nested `vision://` wrappers are peeled, and control characters are removed.
 */
function cleanFileNameFromUri(uri: string): string | undefined {
  let current = uri.trim();
  if (current.length === 0) return undefined;
  current = stripQueryAndFragment(current);
  for (let guard = 0; guard < 4; guard += 1) {
    const index = current.indexOf("://");
    if (index < 0) break;
    const scheme = current.slice(0, index);
    if (!SCHEME_PREFIX_RE.test(scheme)) break;
    current = current.slice(index + 3);
  }
  current = current.replace(/\\/g, "/");
  const segments = current.split("/").filter((segment) => segment.length > 0);
  let last = segments.length > 0 ? (segments[segments.length - 1] as string) : current;
  if (last.includes("://")) {
    const nested = cleanFileNameFromUri(last);
    if (nested !== undefined) return nested;
  }
  last = stripMatrixParameters(last);
  last = last.replace(USERINFO_CREDENTIAL_RE, "");
  let cleaned = decodeUriSafe(last);
  cleaned = sanitizeText(cleaned);
  return cleaned.length > 0 ? cleaned : undefined;
}

function formatPageLabel(locator: EvidenceLocator): string | undefined {
  if (!isPositiveInt(locator.page)) return undefined;
  if (isPositiveInt(locator.pageEnd) && locator.pageEnd > locator.page) {
    return `pp. ${locator.page}${RANGE_DASH}${locator.pageEnd}`;
  }
  return `p. ${locator.page}`;
}

function formatLinesLabel(locator: EvidenceLocator): string | undefined {
  const start = isPositiveInt(locator.startLine) ? locator.startLine : undefined;
  const end = isPositiveInt(locator.endLine) ? locator.endLine : undefined;
  if (start === undefined && end === undefined) return undefined;
  if (start !== undefined && end !== undefined) {
    if (start === end) return `L${start}`;
    return `L${start}${RANGE_DASH}L${end}`;
  }
  return `L${(start ?? end) as number}`;
}

function formatHeadingLabel(locator: EvidenceLocator): string | undefined {
  if (Array.isArray(locator.headingPath) && locator.headingPath.length > 0) {
    const segments: string[] = [];
    for (const segment of locator.headingPath) {
      if (typeof segment !== "string") continue;
      const clean = sanitizeText(segment);
      if (clean.length > 0) segments.push(clean);
    }
    if (segments.length > 0) return segments.join(" > ");
  }
  if (typeof locator.section === "string") {
    const clean = sanitizeText(locator.section);
    if (clean.length > 0) return clean;
  }
  return undefined;
}

function formatCellLabel(locator: EvidenceLocator): string | undefined {
  if (typeof locator.cellRange === "string") {
    const clean = sanitizeText(locator.cellRange).toUpperCase();
    if (clean.length > 0) return clean;
  }
  if (isPositiveInt(locator.row) && typeof locator.column === "string") {
    const column = sanitizeText(locator.column);
    if (column.length > 0) {
      if (/^[A-Za-z]{1,3}$/.test(column)) return `${column.toUpperCase()}${locator.row}`;
      return `${column}${locator.row}`;
    }
  }
  if (isPositiveInt(locator.row) && isPositiveInt(locator.col)) {
    const letters = columnIndexToLetters(locator.col);
    if (letters !== undefined) return `${letters}${locator.row}`;
    return `row ${locator.row} col ${locator.col}`;
  }
  if (isPositiveInt(locator.row)) return `row ${locator.row}`;
  if (typeof locator.column === "string") {
    const column = sanitizeText(locator.column);
    if (column.length > 0) return column;
  }
  if (isPositiveInt(locator.col)) {
    return columnIndexToLetters(locator.col) ?? `col ${locator.col}`;
  }
  return undefined;
}

/**
 * Render a compact, deterministic citation label, e.g.
 * `Supplier Agreement.pdf · p. 17 · §8.2`,
 * `Financial Plan.xlsx · Forecast 2027 · D38`,
 * `architecture.pptx · p. 4 · image (derived caption)`,
 * `policy.md · Security > Approvals · L42–L58`.
 *
 * Never emits raw control characters or URI query/fragment credentials.
 */
export function formatEvidenceLocator(locator: EvidenceLocator): string {
  const parts: string[] = [];
  const nameSource =
    locator.kind === "image" && locator.parentSourceUri !== undefined
      ? locator.parentSourceUri
      : (locator.sourceUri ?? locator.parentSourceUri);
  let fileName = nameSource !== undefined ? cleanFileNameFromUri(nameSource) : undefined;
  if (fileName === undefined && locator.sourceUri !== undefined && locator.sourceUri !== nameSource) {
    fileName = cleanFileNameFromUri(locator.sourceUri);
  }
  if (fileName !== undefined) parts.push(fileName);

  if (locator.kind === "image") {
    const pageLabel = formatPageLabel(locator);
    if (pageLabel !== undefined) parts.push(pageLabel);
    parts.push(locator.derivedCaption === true ? "image (derived caption)" : "image");
  } else if (locator.kind === "page") {
    const pageLabel = formatPageLabel(locator);
    if (pageLabel !== undefined) parts.push(pageLabel);
    const sectionSource =
      locator.section ??
      (Array.isArray(locator.headingPath) && locator.headingPath.length > 0
        ? locator.headingPath[locator.headingPath.length - 1]
        : undefined);
    if (typeof sectionSource === "string") {
      const section = sanitizeText(sectionSource);
      if (section.length > 0) {
        parts.push(section.startsWith("\u00a7") ? section : `\u00a7${section}`);
      }
    }
  } else if (locator.kind === "table_cell") {
    const pageLabel = formatPageLabel(locator);
    if (pageLabel !== undefined) parts.push(pageLabel);
    if (typeof locator.sheet === "string") {
      const sheet = sanitizeText(locator.sheet);
      if (sheet.length > 0) parts.push(sheet);
    }
    const cellLabel = formatCellLabel(locator);
    if (cellLabel !== undefined) parts.push(cellLabel);
  } else if (locator.kind === "xml_path") {
    if (typeof locator.xmlPath === "string") {
      const xmlPath = sanitizeText(locator.xmlPath);
      if (xmlPath.length > 0) parts.push(xmlPath);
    } else {
      const headingLabel = formatHeadingLabel(locator);
      if (headingLabel !== undefined) parts.push(headingLabel);
    }
  } else {
    const headingLabel = formatHeadingLabel(locator);
    if (headingLabel !== undefined) parts.push(headingLabel);
    const linesLabel = formatLinesLabel(locator);
    if (linesLabel !== undefined) parts.push(linesLabel);
  }

  if (parts.length === 0) return "document";
  return parts.join(FIELD_SEPARATOR);
}
