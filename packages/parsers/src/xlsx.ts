/**
 * XLSX (Office Open XML spreadsheet) → GFM Markdown.
 *
 * Zero dependencies: the sheet list, shared strings, date styles and worksheets
 * are read straight out of the ZIP with `node:zlib`. Images, drawings, themes
 * and pivot caches are never inflated. Sparse cell references (`<c r="D5">`)
 * are decoded to exact grid columns so tables stay aligned, Excel 1900/1904
 * serial dates are formatted as ISO strings, and large sheets are chunked with
 * a repeated header row exactly like `csv.ts`.
 */

import { decodeHtmlEntities } from "./html.ts";
import type { OfficeResult, ZipArchive, ZipLimits } from "./office.ts";
import { normalizeArchivePath, readZipArchive } from "./office.ts";

export interface XlsxOptions extends ZipLimits {
  /** Data rows per emitted table. Defaults to 500. */
  maxRowsPerTable?: number;
  /** Maximum grid cells materialized across all sheets. Defaults to 250_000. */
  maxCells?: number;
}

const DEFAULT_MAX_ROWS_PER_TABLE = 500;
const DEFAULT_MAX_CELLS = 250_000;
/** Excel's hard column limit: the last column is XFD. */
const MAX_COLUMNS = 16_384;
/** Excel's last representable day (9999-12-31). */
const MAX_EXCEL_DAY = 2_958_465;
const SECONDS_PER_DAY = 86_400;

const BUILTIN_DATE_FORMAT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

/** XLSX parts whose text matters; media, drawings and themes are skipped. */
function isXlsxEntry(name: string): boolean {
  return (
    name === "xl/workbook.xml" ||
    name === "xl/_rels/workbook.xml.rels" ||
    name === "xl/sharedStrings.xml" ||
    name === "xl/styles.xml" ||
    name === "docProps/core.xml" ||
    (name.startsWith("xl/worksheets/") && name.endsWith(".xml"))
  );
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

function decodeEntry(archive: ZipArchive, name: string): string | undefined {
  const entry = archive.entries.get(name);
  return entry === undefined ? undefined : decodeUtf8(entry);
}

/** Read a single XML attribute, decoding entities. */
function readAttribute(attributes: string, name: string): string | undefined {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?:^|\\s)${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attributes);
  if (match === null) return undefined;
  return decodeHtmlEntities(match[1] ?? match[2] ?? "");
}

// ---------------------------------------------------------------------------
// Linear tag scanner
//
// Every tag walk below advances a cursor with `indexOf`, so hostile input such
// as `"<row r=\"1\">".repeat(20_000)` or an unclosed `<si` costs O(N) instead
// of backtracking quadratically. No `([^>]*?)\s*` / `[\s\S]*?</...>` regexes.
// ---------------------------------------------------------------------------

function isWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/** Find `<tag` at or after `from`, honoring the tag-name boundary. */
function findOpeningTag(xml: string, tag: string, from: number): number {
  const needle = `<${tag}`;
  let index = xml.indexOf(needle, from);
  while (index >= 0) {
    const code = xml.charCodeAt(index + needle.length);
    if (Number.isNaN(code) || code === 0x3e || code === 0x2f || isWhitespaceCode(code)) return index;
    index = xml.indexOf(needle, index + needle.length);
  }
  return -1;
}

interface ScannedElement {
  /** Offset of the `<` that opens the element. */
  start: number;
  /** Attribute source between the tag name and the closing `>`/`/>`. */
  attributes: string;
  /** Offset just past the opening tag (start of the body). */
  bodyStart: number;
  /** Offset of the closing tag, or `bodyStart` when self-closing. */
  bodyEnd: number;
  /** Offset just past the element. */
  end: number;
  selfClosing: boolean;
}

/** Scan one element of `tag` at or after `from`; linear in the input size. */
function scanElement(xml: string, tag: string, from: number): ScannedElement | undefined {
  const start = findOpeningTag(xml, tag, from);
  if (start < 0) return undefined;
  const openEnd = xml.indexOf(">", start + tag.length + 1);
  if (openEnd < 0) return undefined;
  let cursor = openEnd - 1;
  while (cursor > start && isWhitespaceCode(xml.charCodeAt(cursor))) cursor -= 1;
  if (xml.charCodeAt(cursor) === 0x2f) {
    return {
      start,
      attributes: xml.slice(start + tag.length + 1, cursor),
      bodyStart: openEnd + 1,
      bodyEnd: openEnd + 1,
      end: openEnd + 1,
      selfClosing: true,
    };
  }
  const closeStart = xml.indexOf(`</${tag}`, openEnd + 1);
  if (closeStart < 0) {
    // Unclosed element: consume the remainder so the walk stays linear.
    return {
      start,
      attributes: xml.slice(start + tag.length + 1, openEnd),
      bodyStart: openEnd + 1,
      bodyEnd: xml.length,
      end: xml.length,
      selfClosing: false,
    };
  }
  const closeEnd = xml.indexOf(">", closeStart + tag.length + 2);
  return {
    start,
    attributes: xml.slice(start + tag.length + 1, openEnd),
    bodyStart: openEnd + 1,
    bodyEnd: closeStart,
    end: closeEnd < 0 ? xml.length : closeEnd + 1,
    selfClosing: false,
  };
}

/** Visit every element of `tag` in document order; `false` stops the walk. */
function forEachElement(xml: string, tag: string, visit: (element: ScannedElement) => boolean | void): void {
  let cursor = 0;
  while (cursor < xml.length) {
    const element = scanElement(xml, tag, cursor);
    if (element === undefined) return;
    if (visit(element) === false) return;
    cursor = element.end > cursor ? element.end : cursor + 1;
  }
}

/** Inner XML of the first `tag` element inside `body`, if any. */
function readElementInner(body: string, tag: string): string | undefined {
  const element = scanElement(body, tag, 0);
  if (element === undefined || element.bodyEnd <= element.bodyStart) return undefined;
  return body.slice(element.bodyStart, element.bodyEnd);
}

/** Drop East Asian phonetic hints (`<rPh>` / `<phoneticPr>`) linearly. */
function stripPhoneticRuns(xml: string): string {
  let source = xml;
  for (const tag of ["rPh", "phoneticPr"]) {
    let stripped = "";
    let cursor = 0;
    while (cursor < source.length) {
      const element = scanElement(source, tag, cursor);
      if (element === undefined) {
        stripped += source.slice(cursor);
        break;
      }
      stripped += source.slice(cursor, element.start);
      cursor = element.end;
    }
    source = stripped;
  }
  return source;
}

/** Concatenate every `<t>` run, dropping East Asian phonetic hints. */
function collectTextRuns(xml: string): string {
  const source = stripPhoneticRuns(xml);
  let out = "";
  forEachElement(source, "t", (element) => {
    if (element.bodyEnd > element.bodyStart) {
      out += decodeHtmlEntities(source.slice(element.bodyStart, element.bodyEnd));
    }
  });
  return out;
}

/** Parse `xl/sharedStrings.xml`, including multi-run rich text. */
function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  forEachElement(xml, "si", (element) => {
    strings.push(collectTextRuns(xml.slice(element.bodyStart, element.bodyEnd)));
  });
  return strings;
}

/** True for custom number formats that carry a date component. */
function looksLikeDateFormat(formatCode: string): boolean {
  const withoutLiterals = formatCode
    .replace(/"[^"]*"/g, "")
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\\./g, "");
  return /[ymd]/i.test(withoutLiterals);
}

/** Collect the `cellXfs` indexes that render as dates. */
function parseDateStyles(xml: string): Set<number> {
  const customDateFormats = new Set<number>();
  forEachElement(xml, "numFmt", (element) => {
    const id = Number.parseInt(readAttribute(element.attributes, "numFmtId") ?? "", 10);
    const code = readAttribute(element.attributes, "formatCode") ?? "";
    if (Number.isFinite(id) && id >= 0 && looksLikeDateFormat(code)) customDateFormats.add(id);
  });

  const dates = new Set<number>();
  const cellFormats = scanElement(xml, "cellXfs", 0);
  if (cellFormats === undefined) return dates;
  const block = xml.slice(cellFormats.bodyStart, cellFormats.bodyEnd);
  let index = 0;
  forEachElement(block, "xf", (element) => {
    const id = Number.parseInt(readAttribute(element.attributes, "numFmtId") ?? "0", 10);
    if (BUILTIN_DATE_FORMAT_IDS.has(id) || customDateFormats.has(id)) dates.add(index);
    index += 1;
  });
  return dates;
}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function formatClock(seconds: number): string {
  if (seconds <= 0) return "";
  return `${pad(Math.floor(seconds / 3600), 2)}:${pad(Math.floor((seconds % 3600) / 60), 2)}:${pad(seconds % 60, 2)}`;
}

/**
 * Format an Excel serial number as `YYYY-MM-DD` or `YYYY-MM-DD HH:MM:SS`.
 * Accounts for the 1900 leap-year bug (serial 60 is the phantom 1900-02-29)
 * and for workbooks using the 1904 date system.
 */
function excelSerialToText(serial: number, date1904: boolean): string | undefined {
  if (!Number.isFinite(serial) || serial < 0) return undefined;
  let days = Math.floor(serial);
  let seconds = Math.round((serial - days) * SECONDS_PER_DAY);
  if (seconds >= SECONDS_PER_DAY) {
    days += 1;
    seconds = 0;
  }
  if (days > MAX_EXCEL_DAY) return undefined;
  if (!date1904 && days === 60) {
    const clock = formatClock(seconds);
    return clock.length > 0 ? `1900-02-29 ${clock}` : "1900-02-29";
  }
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, days >= 61 ? 30 : 31);
  const date = new Date(epoch + days * SECONDS_PER_DAY * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  const datePart = `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}`;
  const clock = formatClock(seconds);
  return clock.length > 0 ? `${datePart} ${clock}` : datePart;
}

/** Decode `A`–`XFD` style cell references to 0-based column indexes. */
function columnIndexFromReference(reference: string): number | undefined {
  const letters = /^([A-Za-z]+)/.exec(reference.trim())?.[1];
  if (letters === undefined) return undefined;
  let index = 0;
  for (const letter of letters.toUpperCase()) {
    index = index * 26 + (letter.charCodeAt(0) - 64);
    if (index > MAX_COLUMNS) return undefined;
  }
  return index - 1;
}

interface CellContext {
  sharedStrings: string[];
  dateStyles: Set<number>;
  date1904: boolean;
}

/** Render one `<c>` element's value as display text. */
function cellValue(attributes: string, body: string, context: CellContext): string {
  const type = readAttribute(attributes, "t") ?? "n";
  const rawValue = readElementInner(body, "v");
  const value = rawValue === undefined ? "" : decodeHtmlEntities(rawValue);
  const rawFormula = readElementInner(body, "f");
  const formula =
    rawFormula !== undefined && rawFormula.trim().length > 0 ? `=${decodeHtmlEntities(rawFormula).trim()}` : undefined;
  const fallback = (): string => {
    if (value.trim().length > 0) return value;
    return formula ?? "";
  };

  switch (type) {
    case "s": {
      const index = Number.parseInt(value.trim(), 10);
      if (!Number.isFinite(index) || index < 0) return fallback();
      const shared = context.sharedStrings[index];
      if (shared !== undefined) return shared;
      return formula ?? "";
    }
    case "inlineStr": {
      const inline = readElementInner(body, "is");
      return collectTextRuns(inline ?? body);
    }
    case "str":
      return fallback();
    case "b":
      if (value.length === 0) return formula ?? "";
      return /^(?:1|true)$/i.test(value.trim()) ? "TRUE" : "FALSE";
    case "e":
      return fallback();
    case "d":
      return fallback();
    default: {
      if (value.trim().length === 0) return formula ?? "";
      if (context.dateStyles.size > 0) {
        const styleIndex = Number.parseInt(readAttribute(attributes, "s") ?? "", 10);
        if (Number.isFinite(styleIndex) && context.dateStyles.has(styleIndex)) {
          const serial = Number.parseFloat(value);
          const formatted = excelSerialToText(serial, context.date1904);
          if (formatted !== undefined) return formatted;
        }
      }
      return value;
    }
  }
}

interface WorksheetSheet {
  name: string;
  path: string;
}

interface WorkbookSheet {
  name: string;
  relationshipId: string | undefined;
}

/** Parse `<sheet name="..." r:id="..."/>` entries in workbook order. */
function parseWorkbookSheets(xml: string): WorkbookSheet[] {
  const sheets: WorkbookSheet[] = [];
  forEachElement(xml, "sheet", (element) => {
    sheets.push({
      name: readAttribute(element.attributes, "name") ?? "",
      relationshipId: readAttribute(element.attributes, "r:id") ?? readAttribute(element.attributes, "id"),
    });
  });
  return sheets;
}

/** Map relationship ids to their raw targets from `workbook.xml.rels`. */
function parseRelationships(xml: string): Map<string, string> {
  const relationships = new Map<string, string>();
  forEachElement(xml, "Relationship", (element) => {
    const id = readAttribute(element.attributes, "Id") ?? readAttribute(element.attributes, "id");
    const target = readAttribute(element.attributes, "Target") ?? readAttribute(element.attributes, "target");
    if (id !== undefined && target !== undefined && id.length > 0 && target.length > 0) {
      relationships.set(id, target);
    }
  });
  return relationships;
}

/** Resolve a worksheet relationship target to an archive path. */
function resolveWorksheetPath(target: string): string | null {
  let decoded = target;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    decoded = target;
  }
  const normalized = decoded.replace(/\\/g, "/");
  if (normalized.length === 0) return null;
  const absolute = normalized.startsWith("/")
    ? normalized.slice(1)
    : normalized.startsWith("xl/")
      ? normalized
      : `xl/${normalized}`;
  return normalizeArchivePath(absolute);
}

function worksheetNumber(name: string): number {
  const match = /^xl\/worksheets\/sheet(\d+)\.xml$/.exec(name);
  if (match === null) return Number.MAX_SAFE_INTEGER;
  return Number.parseInt(match[1] as string, 10);
}

function listWorksheetEntries(entries: Map<string, Uint8Array>): string[] {
  return [...entries.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((left, right) => worksheetNumber(left) - worksheetNumber(right));
}

/** Resolve the workbook's sheet order, falling back to the worksheet files. */
function resolveSheets(
  entries: Map<string, Uint8Array>,
  workbookXml: string | undefined,
  relationshipsXml: string | undefined,
  warnings: string[],
): WorksheetSheet[] {
  const sheets: WorksheetSheet[] = [];
  const relationships = relationshipsXml !== undefined ? parseRelationships(relationshipsXml) : new Map<string, string>();
  if (workbookXml !== undefined) {
    const declared = parseWorkbookSheets(workbookXml);
    for (const [index, sheet] of declared.entries()) {
      const name = sheet.name.trim().length > 0 ? sheet.name.trim() : `Sheet ${index + 1}`;
      const target = sheet.relationshipId !== undefined ? relationships.get(sheet.relationshipId) : undefined;
      const path = target !== undefined ? resolveWorksheetPath(target) : null;
      if (path !== null && entries.has(path)) {
        sheets.push({ name, path });
      } else {
        warnings.push(`Worksheet for sheet "${name}" is missing`);
      }
    }
  }
  if (sheets.length === 0) {
    const fallback = listWorksheetEntries(entries);
    for (const [index, path] of fallback.entries()) {
      sheets.push({ name: `Sheet ${index + 1}`, path });
    }
  }
  return sheets;
}

interface ParseOptions {
  sharedStrings: string[];
  dateStyles: Set<number>;
  date1904: boolean;
  budget: { remaining: number };
  gridBudget: { remaining: number };
}

interface ParsedWorksheet {
  grid: string[][];
  truncated: "cells" | "columns" | undefined;
}

/**
 * Parse a worksheet into a rectangular grid, keeping only non-empty cells and
 * decoding sparse references. Stops at the shared cell budget.
 */
function parseWorksheet(xml: string, options: ParseOptions): ParsedWorksheet {
  const context: CellContext = {
    sharedStrings: options.sharedStrings,
    dateStyles: options.dateStyles,
    date1904: options.date1904,
  };
  const rows: Array<{ values: Map<number, string> }> = [];
  let truncated: ParsedWorksheet["truncated"];
  forEachElement(xml, "row", (rowElement) => {
    const rowBody = xml.slice(rowElement.bodyStart, rowElement.bodyEnd);
    const values = new Map<number, string>();
    let sequentialColumn = 0;
    let stopped = false;
    forEachElement(rowBody, "c", (cellElement) => {
      const attributes = cellElement.attributes;
      const body = rowBody.slice(cellElement.bodyStart, cellElement.bodyEnd);
      const reference = readAttribute(attributes, "r");
      let column = sequentialColumn;
      if (reference !== undefined) {
        const referenced = columnIndexFromReference(reference);
        if (referenced === undefined) {
          // A reference beyond XFD: an absurdly wide sparse sheet.
          truncated = "columns";
          return true;
        }
        column = referenced;
      }
      sequentialColumn = column + 1;
      if (column < 0 || column >= MAX_COLUMNS) {
        truncated = "columns";
        if (reference === undefined && sequentialColumn > MAX_COLUMNS) {
          // Every further cell would be out of range too.
          stopped = true;
          return false;
        }
        return true;
      }
      if (options.budget.remaining <= 0) {
        truncated = "cells";
        stopped = true;
        return false;
      }
      const text = cellValue(attributes, body, context).trim();
      if (text.length > 0) {
        values.set(column, text);
        options.budget.remaining -= 1;
      }
      return true;
    });
    rows.push({ values });
    return !stopped;
  });

  const firstContent = rows.findIndex((row) => row.values.size > 0);
  if (firstContent < 0) return { grid: [], truncated };
  let lastContent = rows.length - 1;
  while (lastContent > firstContent && (rows[lastContent] as { values: Map<number, string> }).values.size === 0) {
    lastContent -= 1;
  }
  const slice = rows.slice(firstContent, lastContent + 1);
  let width = 0;
  for (const row of slice) {
    for (const column of row.values.keys()) width = Math.max(width, column + 1);
  }
  // A single cell in a far column must not materialize millions of empty cells.
  let materializedRows = slice.length;
  const affordableRows = Math.max(1, Math.floor(options.gridBudget.remaining / width));
  if (materializedRows > affordableRows) {
    materializedRows = affordableRows;
    truncated = "cells";
  }
  options.gridBudget.remaining = Math.max(0, options.gridBudget.remaining - materializedRows * width);
  const grid: string[][] = slice
    .slice(0, materializedRows)
    .map((row) => Array.from({ length: width }, (_, column) => row.values.get(column) ?? ""));
  while (width > 1 && grid.every((row) => (row[width - 1] as string).length === 0)) {
    width -= 1;
    for (const row of grid) row.length = width;
  }
  return { grid, truncated };
}

function escapeCell(value: string): string {
  return value
    .replace(/\r?\n/g, "<br>")
    .replace(/\|/g, "\\|")
    .trim();
}

function emitTable(header: string[], body: string[][]): string {
  const width = Math.max(header.length, ...body.map((row) => row.length), 1);
  const pad = (cells: string[]): string => {
    const copy = cells.map(escapeCell);
    while (copy.length < width) copy.push("");
    return `| ${copy.join(" | ")} |`;
  };
  const lines = [pad(header), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`];
  for (const row of body) lines.push(pad(row));
  return lines.join("\n");
}

function headingSafe(name: string): string {
  const collapsed = name.replace(/\s+/g, " ").trim();
  return collapsed.length > 0 ? collapsed : "Sheet";
}

function collectCoreTitle(xml: string): string {
  const element = scanElement(xml, "dc:title", 0);
  if (element === undefined) return "";
  return decodeHtmlEntities(xml.slice(element.bodyStart, element.bodyEnd)).replace(/\s+/g, " ").trim();
}

/** Convert an XLSX workbook into one Markdown section per sheet. */
export function xlsxToMarkdown(bytes: Uint8Array, options: XlsxOptions = {}): OfficeResult {
  const maxRowsPerTable = Math.max(1, options.maxRowsPerTable ?? DEFAULT_MAX_ROWS_PER_TABLE);
  const maxCells = Math.max(1, options.maxCells ?? DEFAULT_MAX_CELLS);
  const requestedFilter = options.includeEntry;
  const archive = readZipArchive(bytes, {
    maxEntryBytes: options.maxEntryBytes,
    maxTotalBytes: options.maxTotalBytes,
    includeEntry: (name) =>
      isXlsxEntry(name) && (requestedFilter === undefined || requestedFilter(name)),
  });
  const warnings = [...archive.warnings];

  const workbookXml = decodeEntry(archive, "xl/workbook.xml");
  const date1904 = workbookXml !== undefined && /<workbookPr\b[^>]*\bdate1904\s*=\s*"(?:1|true)"/i.test(workbookXml);
  const sharedStringsXml = decodeEntry(archive, "xl/sharedStrings.xml");
  const sharedStrings = sharedStringsXml !== undefined ? parseSharedStrings(sharedStringsXml) : [];
  const stylesXml = decodeEntry(archive, "xl/styles.xml");
  const dateStyles = stylesXml !== undefined ? parseDateStyles(stylesXml) : new Set<number>();
  const coreXml = decodeEntry(archive, "docProps/core.xml");
  const coreTitle = coreXml !== undefined ? collectCoreTitle(coreXml) : "";

  const sheets = resolveSheets(archive.entries, workbookXml, decodeEntry(archive, "xl/_rels/workbook.xml.rels"), warnings);
  const firstSheetName = sheets[0]?.name;
  const title = coreTitle.length > 0 ? coreTitle : (firstSheetName ?? "Untitled XLSX");
  if (sheets.length === 0) {
    warnings.push("Workbook contains no worksheets");
    return { title, markdown: "", warnings, metadata: { sheets: 0, nonEmptySheets: 0, rows: 0, tables: 0 } };
  }

  const budget = { remaining: maxCells };
  const gridBudget = { remaining: maxCells };
  const sections: string[] = [];
  let nonEmptySheets = 0;
  let rows = 0;
  let tables = 0;
  for (const sheet of sheets) {
    const xml = decodeEntry(archive, sheet.path);
    if (xml === undefined) {
      warnings.push(`Worksheet for sheet "${sheet.name}" is missing`);
      continue;
    }
    const parsed = parseWorksheet(xml, { sharedStrings, dateStyles, date1904, budget, gridBudget });
    if (parsed.truncated === "cells") {
      warnings.push(`Stopped reading cells after ${maxCells} cells (sheet "${sheet.name}")`);
    } else if (parsed.truncated === "columns") {
      warnings.push(`Sheet "${sheet.name}" exceeds the ${MAX_COLUMNS}-column limit`);
    }
    const heading = headingSafe(sheet.name);
    if (parsed.grid.length === 0) {
      // A sheet cut off by the cell budget is not genuinely empty.
      if (parsed.truncated !== "cells") warnings.push(`Sheet "${sheet.name}" is empty`);
      sections.push(`## ${heading}\n\n_Empty sheet._`);
    } else {
      nonEmptySheets += 1;
      const header = parsed.grid[0] as string[];
      const body = parsed.grid.slice(1);
      const chunks: string[] = [];
      for (let offset = 0; offset < body.length; offset += maxRowsPerTable) {
        chunks.push(emitTable(header, body.slice(offset, offset + maxRowsPerTable)));
      }
      if (body.length === 0) chunks.push(emitTable(header, []));
      rows += body.length;
      tables += chunks.length;
      sections.push(`## ${heading}\n\n${chunks.join("\n\n")}`);
    }
    if (parsed.truncated === "cells") break;
  }

  return {
    title,
    markdown: sections.join("\n\n").trim(),
    warnings,
    metadata: { sheets: sheets.length, nonEmptySheets, rows, tables },
  };
}
